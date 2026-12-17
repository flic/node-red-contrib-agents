'use strict';
// MCP Client: the tools of one MCP server, offered to the agents wired to it. Messages that reach
// the input are ignored; the wire from an agent is the configuration (lib/wiring.js). Two connections:
//   local  — an MCP server in this Node-RED (node-red-contrib-mcp-server's MCP Server or MCP Admin,
//            a hal2 event handler), called in-process without a token;
//   remote — a server over Streamable HTTP, with headers as a credential (${ENV} allowed), OAuth
//            with the agent's own identity (an Agent identity config node, lib/oauth.js), or OAuth
//            as one person, who logs in once with a code (lib/user-auth.js; the identity is then
//            only the OAuth client).
// Either way only the approved tools reach the agent (lib/tool-access.js).

const { createMcpClient } = require('../lib/mcp-client');
const { localSource, remoteSource, withAccess } = require('../lib/tool-source');
const { createAccess, statusText } = require('../lib/tool-access');
const { createServerAuth } = require('../lib/oauth');
const { createUserAuth, loginSource } = require('../lib/user-auth');
const { createTokenStore } = require('../lib/token-store');
const logins = require('../lib/logins');
const { resolveEnv } = require('../lib/env');
const pkg = require('../package.json');

function parseHeaders(text) {
    if (!text || !String(text).trim()) return {};
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Headers must be a JSON object');
    const out = {};
    for (const [k, v] of Object.entries(parsed)) {
        if (v === null || v === undefined) continue;
        out[k] = String(v);
    }
    return out;
}

// A node in this Node-RED that can list and call MCP tools in-process.
function isProvider(n) {
    return !!n && typeof n.listTools === 'function' && typeof n.callTool === 'function';
}

function providerLabel(cfg) {
    const base = cfg.name || cfg.instanceName || (cfg.path ? '/mcp/' + cfg.path : '') || cfg.id;
    const kind = cfg.type === 'ftb-mcp-admin' ? 'MCP Admin'
        : cfg.type === 'hal2EventHandler' ? 'hal2'
            : cfg.type === 'ftb-mcp-server' ? 'MCP Server' : cfg.type;
    return kind + ': ' + base;
}

module.exports = function (RED) {
    // One flows:started listener for all MCP Client nodes, not one each: Node-RED warns
    // (MaxListenersExceededWarning) from the eleventh listener on, and haven has more MCP Clients
    // than that. Added with the first node that waits for it, removed with the last.
    const startedHandlers = new Set();
    const fireStarted = () => { for (const h of [...startedHandlers]) h(); };
    const events = RED.events && typeof RED.events.on === 'function' ? RED.events : null;
    function onFlowsStarted(handler) {
        if (!events) return;
        if (!startedHandlers.size) events.on('flows:started', fireStarted);
        startedHandlers.add(handler);
    }
    function offFlowsStarted(handler) {
        if (!events || !startedHandlers.delete(handler) || startedHandlers.size) return;
        if (typeof events.removeListener === 'function') events.removeListener('flows:started', fireStarted);
    }

    // The people's logins, one file for all MCP Clients, opened with the first that needs it.
    let tokenStore = null;
    function tokens() {
        if (tokenStore) return tokenStore;
        const dir = RED.settings && RED.settings.userDir;
        if (!dir) throw new Error('Node-RED has no userDir to keep the login in');
        tokenStore = createTokenStore({ dir, secret: RED.settings.credentialSecret, log: { warn: t => RED.log.warn(t) } });
        return tokenStore;
    }

    function configOf(id) {
        let found = null;
        RED.nodes.eachNode(c => { if (c.id === id) found = c; });
        return found;
    }

    function AgentMcp(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const access = createAccess(config.access);
        const connection = config.connection === 'remote' ? 'remote' : 'local';
        let source = null;
        let client = null;
        let auth = null;
        let login = null;
        let error = null;
        const person = String(config.person || '').trim();

        if (connection === 'local') {
            const providerId = config.provider;
            const label = config.name || (() => { const c = configOf(providerId); return c ? providerLabel(c) : 'local MCP'; })();
            if (!providerId) error = new Error('No MCP server chosen');
            else source = localSource(() => RED.nodes.getNode(providerId), label);
        } else {
            try {
                const headers = config.auth === 'headers' ? parseHeaders(node.credentials && node.credentials.headers) : {};
                for (const k of Object.keys(headers)) headers[k] = resolveEnv(RED, node, headers[k]);
                // Asked for on every use, so a redeployed identity is picked up.
                const identity = () => {
                    const id = RED.nodes.getNode(config.identity);
                    if (!id || typeof id.oauthClient !== 'function') throw new Error('The agent identity is not deployed');
                    return id.oauthClient();
                };
                if (config.auth === 'oauth') {
                    if (!config.identity) throw new Error('No agent identity chosen');
                    auth = createServerAuth({ url: config.url, scope: String(config.scope || '').trim(), identity });
                } else if (config.auth === 'user') {
                    if (!config.identity) throw new Error('No OAuth client (agent identity) chosen');
                    if (!person) throw new Error('No person named for the login');
                    login = createUserAuth({
                        url: config.url,
                        scope: String(config.scope || '').trim(),
                        identity,
                        store: tokens(),
                        key: node.id,
                        person,
                        sub: resolveEnv(RED, node, config.personSub || '').trim(),
                        onChange: s => showLogin(s)
                    });
                    auth = login;
                }
                client = createMcpClient({
                    url: config.url,
                    headers,
                    auth,
                    timeoutMs: (Number(config.timeout) || 60) * 1000,
                    toolsTtlMs: (config.cacheSeconds === '' || config.cacheSeconds === undefined
                        ? 300 : Number(config.cacheSeconds)) * 1000,
                    clientInfo: { name: 'node-red-contrib-agents', version: pkg.version }
                });
                source = remoteSource(client, config.name || config.url);
                if (login) {
                    source = loginSource(source, { login, person, sub: resolveEnv(RED, node, config.personSub || '').trim(),
                        label: config.name || config.url, key: node.id, register: logins.register });
                }
            } catch (e) {
                error = e;
            }
        }
        if (error) {
            node.error('MCP Client "' + (config.name || config.url || config.provider || node.id) + '": ' + error.message);
            node.status({ fill: 'red', shape: 'ring', text: error.message.slice(0, 40) });
        }

        const unavailable = () => ({
            label: config.name || node.id,
            list: async () => { throw error; },
            call: async () => ({ isError: true, content: [{ type: 'text', text: error.message }] })
        });
        const offered = source ? withAccess(source, access) : null;

        // The prefix is the agent's business, not the server's: names are matched against the
        // approved list and sent to the server without it.
        const prefix = String(config.toolPrefix || '').trim();
        node.agentToolSource = () => Object.assign({}, offered || unavailable(), prefix ? { prefix } : {});
        // Every tool with whether it is approved, for the editor's list.
        node.listAllTools = async (opts) => {
            if (!source) throw error;
            const tools = await source.list(undefined, opts);
            return tools.map(t => Object.assign({}, t, { approved: access.allows(t.name) }));
        };
        // Who the last OAuth token was for, its scope and expiry; never the token.
        node.authInfo = () => (auth ? auth.describe() : null);
        // The person's login, for the editor's buttons.
        if (login) {
            node.userLogin = {
                status: () => login.status(),
                start: () => login.start(),
                logout: () => {
                    login.logout();
                    if (client) client.close().catch(() => {});
                }
            };
        }

        // A login waiting for the person, or missing; once made, the tools are listed again.
        function showLogin(s) {
            if (s.state === 'pending') node.status({ fill: 'yellow', shape: 'ring', text: 'waiting for ' + person + ' to log in' });
            else if (s.state === 'login') node.status({ fill: 'red', shape: 'ring', text: 'login needed: ' + person });
            else refreshStatus();
            if (s.state === 'login' && s.error) node.warn('Login for ' + person + ': ' + s.error);
        }

        // The status says how many tools the agent gets and whether new ones wait for approval.
        // Asked once the flows have started: providers in this Node-RED register their tools as
        // their own nodes start, which may be after this one.
        const refreshStatus = async () => {
            if (!source) return;
            try {
                const tools = await source.list(undefined, { refresh: true });
                const s = access.summarize(tools);
                node.status({ fill: s.unreviewed.length ? 'yellow' : 'green', shape: 'dot', text: statusText(s) });
            } catch (e) {
                if (e && e.code === 'login_required') return showLogin(login ? login.status() : { state: 'login' });
                node.status({ fill: 'red', shape: 'ring', text: String(e.message).slice(0, 40) });
            }
        };
        const onStarted = () => { refreshStatus(); };
        onFlowsStarted(onStarted);

        node.on('input', (msg, send, done) => done());

        node.on('close', function (done) {
            offFlowsStarted(onStarted);
            if (login) login.close();
            if (!client) return done();
            client.close().then(() => done(), () => done());
        });
    }

    RED.nodes.registerType('ftb-agent-mcp', AgentMcp, {
        // Text since 0.15.0, so the editor's list can show the rows (see agent-mcp.html).
        credentials: { headers: { type: 'text' } }
    });

    // The editor's list of MCP servers in this Node-RED: deployed nodes that can list and call
    // tools in-process. Admin API, so behind the editor's login, and flows.read is enough.
    RED.httpAdmin.get('/ftb-agents/providers', RED.auth.needsPermission('flows.read'), function (req, res) {
        const out = [];
        RED.nodes.eachNode(c => {
            if (!c || !c.id || c.type === 'tab' || c.type === 'subflow') return;
            const n = RED.nodes.getNode(c.id);
            if (isProvider(n)) out.push({ id: c.id, type: c.type, label: providerLabel(c) });
        });
        res.json({ providers: out });
    });

    // A provider's tools, before the MCP Client using it is deployed.
    RED.httpAdmin.get('/ftb-agents/providers/:id/tools', RED.auth.needsPermission('flows.read'), async function (req, res) {
        const n = RED.nodes.getNode(req.params.id);
        if (!isProvider(n)) return res.status(404).json({ error: 'That MCP server is not deployed.' });
        try {
            const tools = await localSource(() => n, '').list();
            res.json({ tools });
        } catch (e) {
            res.status(502).json({ error: e.message });
        }
    });

    // A deployed MCP Client's tools, with the saved connection (a remote server's headers are a
    // credential the editor does not have).
    RED.httpAdmin.get('/ftb-agent-mcp/:id/tools', RED.auth.needsPermission('flows.read'), async function (req, res) {
        const n = RED.nodes.getNode(req.params.id);
        if (!n || typeof n.listAllTools !== 'function') {
            return res.status(404).json({ error: 'Deploy the MCP Client first: the list uses the deployed connection.' });
        }
        try {
            const tools = await n.listAllTools({ refresh: true });
            res.json({ tools, auth: typeof n.authInfo === 'function' ? n.authInfo() : null });
        } catch (e) {
            res.status(502).json({ error: e.message });
        }
    });

    // A person's login (OAuth as a user): its state, a code to log in with, and logging out.
    function loginOf(req, res) {
        const n = RED.nodes.getNode(req.params.id);
        if (!n || !n.userLogin) {
            res.status(404).json({ error: 'Deploy the MCP Client with OAuth (user) first.' });
            return null;
        }
        return n.userLogin;
    }
    RED.httpAdmin.get('/ftb-agent-mcp/:id/login', RED.auth.needsPermission('flows.read'), function (req, res) {
        const l = loginOf(req, res);
        if (l) res.json(l.status());
    });
    RED.httpAdmin.post('/ftb-agent-mcp/:id/login', RED.auth.needsPermission('flows.write'), async function (req, res) {
        const l = loginOf(req, res);
        if (!l) return;
        try {
            await l.start();
            res.json(l.status());
        } catch (e) {
            res.status(502).json({ error: e.message });
        }
    });
    RED.httpAdmin.delete('/ftb-agent-mcp/:id/login', RED.auth.needsPermission('flows.write'), function (req, res) {
        const l = loginOf(req, res);
        if (!l) return;
        l.logout();
        res.json(l.status());
    });
};

module.exports.parseHeaders = parseHeaders;
module.exports.providerLabel = providerLabel;
