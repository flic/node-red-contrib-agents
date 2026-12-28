'use strict';
// MCP Client: the tools of one MCP server, offered to the agents that have chosen this node
// (lib/resources.js). Its output tells what happens: the server's state, new tools and the calls
// (0.30.0, lib/client-events.js). The status shows for a moment which agent calls what.
//
// The server is an MCP server config node (0.18.0; required since 0.19.0), which holds the
// connection and the code that keeps it alive:
//   local  — an MCP server in this Node-RED (node-red-contrib-mcp-server's MCP Server or MCP Admin,
//            a hal2 event handler), called in-process without a token;
//   remote — a server over Streamable HTTP, with headers as a credential (${ENV} allowed), OAuth
//            with an agent identity (lib/oauth.js) — the server's own, or the one of the agent that
//            asks (the agent node's Identity), one connection each — or OAuth as one person, who
//            logs in once with a code (lib/user-auth.js).
// The MCP Client holds what an agent gets from it: the approved tools (lib/tool-access.js), the
// prefix, the server's instructions with a text of its own (lib/server-instructions.js), and whether
// the agent gets the server's skills (lib/mcp-skills.js).

const { localSource, withAccess, withClosedWorld } = require('../lib/tool-source');
const { createAccess, statusText } = require('../lib/tool-access');
const { createTokenStore } = require('../lib/token-store');
const { createRemoteConnection, parseHeaders } = require('../lib/remote-connection');
const { agentsUsing } = require('../lib/resources');
const { createUse } = require('../lib/node-use');
const { createEvents, watched } = require('../lib/client-events');
const { modeOf, combine } = require('../lib/server-instructions');

const INSTRUCTIONS_WAIT_MS = 10000;
const SKILLS_WAIT_MS = 10000;

// The server's skills for the editor's list, never a reason for it to fail.
async function skillsForEditor(served) {
    if (!served || !served.skills) return {};
    try {
        const r = await served.skills.list(undefined, { refresh: true });
        if (!r) return {};
        return { skills: r.skills.map(e => ({ name: e.frontmatter.name, description: e.frontmatter.description, uri: e.uri,
            files: e.resources.length })), skillProblems: r.problems };
    } catch (e) {
        return { skillProblems: ['The skills could not be listed: ' + e.message] };
    }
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

    // The people's logins, one file for all MCP servers, opened with the first that needs it.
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

    // MCP server (config): one server — in this Node-RED, or remote with its URL, credential and
    // timeout — shared by MCP Client nodes that each choose their own tools from it. The connections
    // live here: one per identity when the server uses the identity of the agent that asks, one
    // otherwise. Headers and a person's login belong to the server; an agent identity is either the
    // server's or the asking agent's.
    function AgentMcpServer(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        // A config node saved by 0.18.0 has no connection: it was always remote.
        const local = config.connection === 'local';
        const label = config.name || (local
            ? (() => { const c = config.provider && configOf(config.provider); return c ? providerLabel(c) : 'local MCP'; })()
            : config.url) || 'MCP server';
        node.label = label;
        node.needsAgentIdentity = !local && config.auth === 'oauth' && config.identitySource === 'agent';
        const conns = new Map();
        const loginListeners = new Set();
        // MCP Clients using this server hear about its person's login, to show it in their status.
        node.onLogin = (h) => { loginListeners.add(h); return () => loginListeners.delete(h); };

        // 0.19.0's move: the MCP Client this server was taken out of (movedFrom) still holds the
        // headers credential and, for a person's login, the key it is kept under. Both are taken
        // over once, so nothing has to be typed or logged in again. The headers are added to this
        // node's credentials, which Node-RED writes at the next deploy.
        const from = !local && String(config.movedFrom || '').trim();
        if (from && config.auth === 'headers' && !(node.credentials && node.credentials.headers)) {
            const old = typeof RED.nodes.getCredentials === 'function' ? RED.nodes.getCredentials(from) : null;
            if (old && old.headers) {
                node.credentials = Object.assign({}, node.credentials, { headers: old.headers });
                if (typeof RED.nodes.addCredentials === 'function') {
                    Promise.resolve(RED.nodes.addCredentials(node.id, node.credentials)).catch(e => node.warn('Could not keep the headers: ' + e.message));
                }
                node.log('Took over the headers of ' + from);
            }
        }
        if (from && config.auth === 'user') {
            try {
                const store = tokens();
                const old = store.get(from);
                if (old && !store.get(node.id)) {
                    store.set(node.id, old);
                    store.delete(from);
                    node.log('Took over the login kept for ' + from);
                }
            } catch (e) {
                node.warn('Could not take over the login of ' + from + ': ' + e.message);
            }
        }

        // Unmarked tools as the node says: the open world (MCP's default) or systems of our own.
        const world = s => (config.unsaidWorld === 'closed' ? withClosedWorld(s) : s);

        // The connection for an agent with identity `agentIdentity` (an Agent identity node's id).
        // Throws when there is none to be had; the MCP Client shows the reason.
        node.connectionFor = (agentIdentity) => {
            if (local) {
                if (!config.provider) throw new Error('No MCP server chosen in ' + label);
                if (!conns.has('')) {
                    const s = localSource(() => RED.nodes.getNode(config.provider), label);
                    conns.set('', { source: world(s), served: s });
                }
                return conns.get('');
            }
            let key = '';
            let identity = config.identity;
            if (node.needsAgentIdentity) {
                if (!agentIdentity) throw new Error(label + ' uses the identity of the agent, and this agent has none');
                key = identity = agentIdentity;
            }
            if (conns.has(key)) return conns.get(key);
            const c = createRemoteConnection({
                RED, owner: node, config, label, identity, tokens, key: node.id,
                onLogin: s => { for (const h of [...loginListeners]) h(s); }
            });
            c.source = world(c.source);
            conns.set(key, c);
            return c;
        };
        if (!local && config.auth === 'user') {
            node.userLogin = {
                status: () => node.connectionFor('').login.status(),
                start: () => node.connectionFor('').login.start(),
                logout: () => {
                    const c = node.connectionFor('');
                    c.login.logout();
                    c.client.close().catch(() => {});
                }
            };
        }
        node.on('close', function (done) {
            Promise.all([...conns.values()].map(c => (typeof c.close === 'function' ? c.close() : null)))
                .then(() => done(), () => done());
        });
    }

    function AgentMcp(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const access = createAccess(config.access);
        const use = createUse(node);
        const events = createEvents(m => node.send(m), node.id);
        // Before 0.19.0 an MCP Client could hold a connection of its own; such a node now says so.
        const error = config.server ? null
            : new Error(config.connection === 'local' || config.connection === 'remote' || config.url || config.provider
                ? 'Choose an MCP server node: the connection moved there in 0.19.0' : 'No MCP server node chosen');
        if (error) {
            node.error('MCP Client "' + (config.name || node.id) + '": ' + error.message);
            use.show({ fill: 'red', shape: 'ring', text: 'no MCP server node' });
        }

        const serverNode = () => {
            const s = RED.nodes.getNode(config.server);
            if (!s || typeof s.connectionFor !== 'function') throw new Error('The MCP server node is not deployed');
            return s;
        };
        const label = () => { try { return config.name || serverNode().label; } catch { return config.name || node.id; } };
        // The connection for the agent that asks: agentCtx = { identity, agent } from the agent node.
        const conn = (agentCtx) => {
            if (error) throw error;
            return serverNode().connectionFor(agentCtx && agentCtx.identity);
        };
        const unavailable = (e) => ({
            label: label(),
            list: async () => { throw e; },
            call: async () => ({ isError: true, content: [{ type: 'text', text: e.message }] })
        });

        // The prefix is the agent's business, not the server's: names are matched against the
        // approved list and sent to the server without it.
        const prefix = String(config.toolPrefix || '').trim();
        node.agentToolSource = (agentCtx) => {
            let offered;
            try { offered = withAccess(watched(conn(agentCtx).source, observer(agentCtx)), access); } catch (e) { offered = unavailable(e); }
            return Object.assign({}, offered, prefix ? { prefix } : {});
        };

        // The server's instructions and the node's own text, in the prompt or as a skill
        // (lib/server-instructions.js). A server that cannot be reached, or waits for a login, adds
        // nothing of its own here — the tool list already says what is wrong — and the own text
        // still goes.
        const instructionsMode = modeOf(config.serverInstructions);
        const withServer = config.includeServerInstructions !== false;
        const ownText = String(config.ownInstructions || '').trim();
        const instructionsDescription = String(config.instructionsDescription || '').trim();
        if (instructionsMode !== 'off') {
            node.agentServerInstructions = async (signal, agentCtx) => {
                // A skill has the name the model loads it by; in the prompt the node's name heads it.
                const name = (instructionsMode === 'skill' && String(config.instructionsName || '').trim()) || label();
                const out = { mode: instructionsMode, name, description: instructionsDescription, text: ownText };
                if (!withServer) return out;
                let served;
                try { served = conn(agentCtx).served; } catch { return out; }
                if (!served || typeof served.instructions !== 'function') return out;
                // At most INSTRUCTIONS_WAIT_MS: the run waits for this before it lists the tools, and a
                // server that hangs would otherwise cost the run its timeout twice.
                let timer;
                try {
                    const text = await Promise.race([
                        served.instructions(signal),
                        new Promise(resolve => { timer = setTimeout(() => resolve(''), INSTRUCTIONS_WAIT_MS); })
                    ]);
                    out.text = combine(text, ownText);
                } catch {
                    // Nothing from the server: the same failure shows on the tool list and the status.
                } finally {
                    clearTimeout(timer);
                }
                return out;
            };
        }

        // The skills the server offers (0.29.0), for a node that does not say no. Only the list: a
        // skill is fetched when the model loads it. A server that cannot be reached, waits for a login
        // or has no skills adds nothing, and the run waits at most SKILLS_WAIT_MS.
        if (config.serverSkills !== false) {
            node.agentServerSkills = async (signal, agentCtx) => {
                let served;
                try { served = conn(agentCtx).served; } catch { return null; }
                if (!served || !served.skills) return null;
                const offer = { server: { id: config.server, label: serverNode().label }, reader: served.skills };
                let timer;
                try {
                    const r = await Promise.race([
                        served.skills.list(signal),
                        new Promise(resolve => { timer = setTimeout(() => resolve(null), SKILLS_WAIT_MS); })
                    ]);
                    return r ? Object.assign(offer, r) : null;
                } catch (e) {
                    // The tool list says it too when the server is gone or needs a login.
                    if ((signal && signal.aborted) || e.code === 'login_required' || e.code === 'unauthorized' || !e.skillsDeclared) return null;
                    return Object.assign(offer, { skills: null, problems: ['The skills could not be listed: ' + e.message] });
                } finally {
                    clearTimeout(timer);
                }
            };
        }

        // For the status and the editor: the agents that have chosen this node, and the identity to list
        // the tools as when the server uses the agent's (the first of them that has one).
        const usedBy = () => {
            const agents = agentsUsing(RED, node);
            const withId = agents.find(a => a.identity);
            return { agents, identity: withId ? withId.identity : '', agent: withId ? (withId.name || withId.id) : '' };
        };
        const editorConn = () => conn(usedBy());
        node.agentIdentity = () => usedBy().identity;

        // The instructions as the server gives them, for the editor.
        node.serverInstructionsText = async () => {
            const c = editorConn();
            return c.served && typeof c.served.instructions === 'function' ? c.served.instructions() : '';
        };
        node.serverSkillsInfo = async () => skillsForEditor(editorConn().served);
        // Every tool with whether it is approved, for the editor's list.
        node.listAllTools = async (opts) => {
            const tools = await editorConn().source.list(undefined, opts);
            return tools.map(t => Object.assign({}, t, { approved: access.allows(t.name) }));
        };
        // Who the last OAuth token was for, its scope and expiry; never the token.
        node.authInfo = () => {
            let c;
            try { c = editorConn(); } catch { return null; }
            return c.auth ? c.auth.describe() : null;
        };

        // What the lists and calls of an agent (or the node's own list) say: to the status and the output.
        const serverOf = () => { try { return serverNode(); } catch { return {}; } };
        const identityOf = agentCtx => (serverOf().needsAgentIdentity && agentCtx && agentCtx.identity) || '';
        const about = agentCtx => ({ client: label(), server: serverOf().label || '', ...(agentCtx && agentCtx.agent ? { agent: agentCtx.agent } : {}) });
        const listed = (tools, agentCtx) => {
            const s = access.summarize(tools);
            use.show({ fill: s.unreviewed.length ? 'yellow' : 'green', shape: 'dot', text: statusText(s) });
            events.server(identityOf(agentCtx), 'ok', about(agentCtx));
            events.tools(identityOf(agentCtx), s.unreviewed, about());
        };
        const failed = (e, agentCtx) => {
            if (e && e.code === 'login_required') {
                let c = null;
                try { c = conn(agentCtx); } catch { /* the state is told without the person */ }
                return showLogin(c && c.login ? c.login.status() : { state: 'login' }, (c && c.person) || '', agentCtx);
            }
            const reason = String((e && e.message) || e);
            use.show({ fill: 'red', shape: 'ring', text: reason.slice(0, 40) });
            events.server(identityOf(agentCtx), 'error', { ...about(agentCtx), reason });
        };
        const observer = agentCtx => ({
            listed: tools => listed(tools, agentCtx),
            failed: e => failed(e, agentCtx),
            begin: tool => use.begin(((agentCtx && agentCtx.agent) || 'agent') + ': ' + tool),
            called: (c, ctx) => events.call({ ...about(agentCtx), ...(ctx && ctx.caller ? { caller: ctx.caller } : {}), ...c }, ctx && ctx.correlationId)
        });

        // The server's person's login, waiting or missing; once made, the tools are listed again.
        function showLogin(s, person, agentCtx) {
            if (s.state === 'pending' || s.state === 'login') {
                events.server(identityOf(agentCtx), 'login', { ...about(agentCtx), ...(person ? { person } : {}), ...(s.error ? { reason: s.error } : {}) });
            }
            if (s.state === 'pending') use.show({ fill: 'yellow', shape: 'ring', text: 'waiting for ' + person + ' to log in' });
            else if (s.state === 'login') use.show({ fill: 'red', shape: 'ring', text: 'login needed: ' + person });
            else refreshStatus();
            if (s.state === 'login' && s.error) node.warn('Login for ' + person + ': ' + s.error);
        }
        let offLogin = null;
        if (!error) {
            try {
                const s = serverNode();
                if (s.userLogin) offLogin = s.onLogin(st => showLogin(st, String(s.connectionFor('').person || '')));
            } catch { /* shown by the status */ }
        }

        // The status says how many tools the agent gets and whether new ones wait for approval.
        // Asked once the flows have started: providers in this Node-RED register their tools as
        // their own nodes start, which may be after this one. On a server that uses the agent's
        // identity, the tools are listed as the first agent that uses it, and an agent without an identity
        // is named.
        const refreshStatus = async () => {
            if (error) return;
            let u;
            try {
                u = usedBy();
                if (serverNode().needsAgentIdentity) {
                    const missing = u.agents.filter(a => !a.identity).map(a => a.name || a.id);
                    if (missing.length) return use.show({ fill: 'red', shape: 'ring', text: 'no identity: ' + missing.join(', ') });
                    if (!u.identity) return use.show({ fill: 'grey', shape: 'ring', text: 'used by no agent' });
                }
                listed(await conn(u).source.list(undefined, { refresh: true }), { identity: u.identity });
            } catch (e) {
                failed(e, { identity: u ? u.identity : '' });
            }
        };
        const onStarted = () => { refreshStatus(); };
        onFlowsStarted(onStarted);

        node.on('close', function (done) {
            offFlowsStarted(onStarted);
            if (offLogin) offLogin();
            use.close();
            done();
        });
    }

    RED.nodes.registerType('ftb-agent-mcp', AgentMcp, {
        // No longer used by the node (0.19.0): kept so Node-RED keeps an old node's headers until the
        // MCP server it moved to has taken them over (movedFrom).
        credentials: { headers: { type: 'text' } }
    });
    RED.nodes.registerType('ftb-agent-mcp-server', AgentMcpServer, {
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
            const local = localSource(() => n, '');
            const tools = await local.list();
            let instructions = '';
            try { instructions = await local.instructions(); } catch { /* shown as none */ }
            res.json(Object.assign({ tools, instructions }, await skillsForEditor(local)));
        } catch (e) {
            res.status(502).json({ error: e.message });
        }
    });

    // A deployed MCP Client's tools, through its server as the client's agents reach it.
    RED.httpAdmin.get('/ftb-agent-mcp/:id/tools', RED.auth.needsPermission('flows.read'), async function (req, res) {
        const n = RED.nodes.getNode(req.params.id);
        if (!n || typeof n.listAllTools !== 'function') {
            return res.status(404).json({ error: 'Deploy the MCP Client first: the list uses the deployed connection.' });
        }
        try {
            const tools = await n.listAllTools({ refresh: true });
            let instructions = '';
            try { instructions = typeof n.serverInstructionsText === 'function' ? await n.serverInstructionsText() : ''; } catch { /* shown as none */ }
            const skills = typeof n.serverSkillsInfo === 'function' ? await n.serverSkillsInfo() : {};
            res.json(Object.assign({ tools, instructions, auth: typeof n.authInfo === 'function' ? n.authInfo() : null }, skills));
        } catch (e) {
            res.status(502).json({ error: e.message });
        }
    });

    // A deployed MCP server's tools, for the MCP Client's editor before (or after) the client is
    // deployed. On a server that uses the identity of the agent that asks, the identity is the one of
    // the first agent that uses the deployed client (?client=id).
    RED.httpAdmin.get('/ftb-agent-mcp-server/:id/tools', RED.auth.needsPermission('flows.read'), async function (req, res) {
        const s = RED.nodes.getNode(req.params.id);
        if (!s || typeof s.connectionFor !== 'function') {
            return res.status(404).json({ error: 'Deploy the MCP server node first: the list uses its deployed connection.' });
        }
        let identity = '';
        if (s.needsAgentIdentity) {
            const client = req.query.client ? RED.nodes.getNode(String(req.query.client)) : null;
            identity = client && typeof client.agentIdentity === 'function' ? client.agentIdentity() : '';
            if (!identity) {
                return res.status(409).json({ error: s.label + ' uses the identity of the agent that asks: choose this MCP Client '
                    + 'in an agent with an Identity and deploy, then fetch again.' });
            }
        }
        try {
            const c = s.connectionFor(identity);
            const tools = await c.source.list(undefined, { refresh: true });
            let instructions = '';
            try { instructions = c.served && typeof c.served.instructions === 'function' ? await c.served.instructions() : ''; } catch { /* shown as none */ }
            const skills = await skillsForEditor(c.served);
            res.json(Object.assign({ tools, instructions, auth: c.auth && typeof c.auth.describe === 'function' ? c.auth.describe() : null }, skills));
        } catch (e) {
            res.status(502).json({ error: e.message });
        }
    });

    // A person's login (OAuth as a user): its state, a code to log in with, and logging out.
    function loginOf(req, res) {
        const n = RED.nodes.getNode(req.params.id);
        if (!n || !n.userLogin) {
            res.status(404).json({ error: 'Deploy the MCP server node with OAuth (a person\'s login) first.' });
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
