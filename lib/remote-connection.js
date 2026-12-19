'use strict';
// One connection to a remote MCP server: the MCP client (lib/mcp-client.js) with its credential —
// headers, OAuth as an agent identity (lib/oauth.js) or a person's login (lib/user-auth.js) — and the
// tool source the agent gets. Made by an MCP Client node for its own server, and by an MCP server
// config node once per identity (0.18.0), so the code that keeps a token or a login alive runs where
// the connection is owned.

const { createMcpClient } = require('./mcp-client');
const { remoteSource } = require('./tool-source');
const { createServerAuth } = require('./oauth');
const { createUserAuth, loginSource } = require('./user-auth');
const logins = require('./logins');
const { resolveEnv } = require('./env');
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

// The identity node as an OAuth client, asked for on every use so a redeployed identity is picked up.
function identityClient(RED, id) {
    return () => {
        const n = id ? RED.nodes.getNode(id) : null;
        if (!n || typeof n.oauthClient !== 'function') throw new Error('The agent identity is not deployed');
        return n.oauthClient();
    };
}

// o: { RED, owner: the node holding the credentials (headers) and resolving ${ENV},
//      config: { url, auth, scope, person, personSub, timeout, cacheSeconds },
//      identity: the identity node's id (oauth, user), label, tokens: () → token store,
//      key: where a person's login is kept, onLogin(status)? }
// Throws when the settings cannot make a connection.
function createRemoteConnection(o) {
    const { RED, owner, config } = o;
    const label = o.label || config.url;
    const headers = config.auth === 'headers' ? parseHeaders(owner.credentials && owner.credentials.headers) : {};
    for (const k of Object.keys(headers)) headers[k] = resolveEnv(RED, owner, headers[k]);
    const scope = String(config.scope || '').trim();
    const person = String(config.person || '').trim();
    const sub = resolveEnv(RED, owner, config.personSub || '').trim();
    let auth = null;
    let login = null;
    if (config.auth === 'oauth') {
        if (!o.identity) throw new Error('No agent identity chosen');
        auth = createServerAuth({ url: config.url, scope, identity: identityClient(RED, o.identity) });
    } else if (config.auth === 'user') {
        if (!o.identity) throw new Error('No OAuth client (agent identity) chosen');
        if (!person) throw new Error('No person named for the login');
        login = createUserAuth({
            url: config.url, scope, identity: identityClient(RED, o.identity), store: o.tokens(), key: o.key,
            person, sub, onChange: s => { if (o.onLogin) o.onLogin(s); }
        });
        auth = login;
    }
    const client = createMcpClient({
        url: config.url,
        headers,
        auth,
        timeoutMs: (Number(config.timeout) || 60) * 1000,
        toolsTtlMs: (config.cacheSeconds === '' || config.cacheSeconds === undefined ? 300 : Number(config.cacheSeconds)) * 1000,
        clientInfo: { name: 'node-red-contrib-agents', version: pkg.version }
    });
    // served: the server as it is, for its instructions; source: what the agent gets, which offers
    // the person a login link when one is needed.
    const served = remoteSource(client, label);
    const source = login ? loginSource(served, { login, person, sub, label, key: o.key, register: logins.register }) : served;
    return {
        source, served, client, auth, login, person,
        close: async () => {
            if (login) login.close();
            try { await client.close(); } catch { /* best effort */ }
        }
    };
}

module.exports = { createRemoteConnection, parseHeaders, identityClient };
