'use strict';

const assert = require('node:assert');
const { createClientCredentials, createServerAuth, parseChallenge, protectedResourceUrls, authorizationServerUrls }
    = require('../lib/oauth');
const { createMcpClient } = require('../lib/mcp-client');
const { fakeFetch, json } = require('./helpers');

const ISSUER = 'https://id.example';
const MCP = 'https://arcane.example/mcp';
const PRM = 'https://arcane.example/.well-known/oauth-protected-resource/mcp';

// A JWT-shaped token, unsigned: the client only peeks at the claims for its status.
const jwt = claims => 'h.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.s';

// Pocket ID and an MCP server behind it. opts.prm: whether the well-known URL answers.
function world(opts) {
    const o = Object.assign({ prm: true, servers: [ISSUER], expiresIn: 3600 }, opts);
    let issued = 0;
    const fetch = fakeFetch(call => {
        if (call.url === PRM) {
            return o.prm ? json({ resource: MCP, authorization_servers: o.servers, scopes_supported: ['mcp:read', 'mcp:write'] })
                : new Response('no', { status: 404 });
        }
        if (call.url === 'https://arcane.example/.well-known/oauth-protected-resource/metadata') {
            return json({ resource: o.audience || MCP, authorization_servers: o.servers });
        }
        if (call.url === ISSUER + '/.well-known/oauth-authorization-server') return new Response('no', { status: 404 });
        if (call.url === ISSUER + '/.well-known/openid-configuration') {
            return json({ issuer: ISSUER, token_endpoint: ISSUER + '/token',
                token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'] });
        }
        if (call.url === ISSUER + '/token') {
            const form = new URLSearchParams(call.raw);
            if (call.headers.Authorization !== 'Basic ' + Buffer.from('agent:s%C3%A4kert').toString('base64')) {
                return json({ error: 'invalid_client' }, { status: 401 });
            }
            if (form.get('scope') === 'mcp:write') {
                return json({ error: 'invalid_scope', error_description: 'not allowed to request scope mcp:write' }, { status: 400 });
            }
            issued++;
            return json({ access_token: jwt({ sub: 'client-agent', aud: [form.get('resource')], n: issued }),
                token_type: 'bearer', expires_in: o.expiresIn, scope: 'mcp:read' });
        }
        if (call.url === MCP) {
            const auth = call.headers.Authorization || '';
            const claims = auth && JSON.parse(Buffer.from(auth.split('.')[1], 'base64url'));
            if (!auth || (o.revoked && o.revoked.includes(claims.n)) || claims.aud[0] !== (o.audience || MCP)) {
                return new Response('unauthorized', { status: 401, headers: {
                    'www-authenticate': 'Bearer scope="openid mcp:read mcp:write", resource_metadata="' + (o.challengeUrl || PRM) + '"' } });
            }
            const { method, id } = call.body;
            if (method === 'initialize') return json({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18' } });
            if (method === 'notifications/initialized') return new Response(null, { status: 202 });
            return json({ jsonrpc: '2.0', id, result: { tools: [{ name: 'list_containers' }] } });
        }
        return new Response('unexpected ' + call.url, { status: 500 });
    });
    return { fetch, issued: () => issued };
}

function setup(w, extra) {
    const id = createClientCredentials({ issuer: ISSUER + '/', clientId: 'agent', clientSecret: 'säkert', fetch: w.fetch, now: extra && extra.now });
    const auth = createServerAuth({ url: MCP, scope: extra && extra.scope, fetch: w.fetch, identity: () => id });
    const client = createMcpClient({ url: MCP, auth, fetch: w.fetch });
    return { id, auth, client };
}

describe('lib/oauth', function () {
    it('parses a challenge and builds the well-known URLs', function () {
        assert.deepStrictEqual(parseChallenge('Bearer scope="a b", resource_metadata="https://x/y", error=insufficient_scope'),
            { scope: 'a b', resource_metadata: 'https://x/y', error: 'insufficient_scope' });
        assert.deepStrictEqual(protectedResourceUrls('https://h/mcp/agenter/'),
            ['https://h/.well-known/oauth-protected-resource/mcp/agenter', 'https://h/.well-known/oauth-protected-resource']);
        assert.deepStrictEqual(authorizationServerUrls('https://h'),
            ['https://h/.well-known/oauth-authorization-server', 'https://h/.well-known/openid-configuration']);
    });

    it('finds the server through its metadata, asks for a token for it with resource and no scope, and reuses it', async function () {
        const w = world();
        const { client, auth } = setup(w);
        assert.deepStrictEqual(await client.listTools(), [{ name: 'list_containers' }]);
        await client.callTool('list_containers', {});
        const tokenCalls = w.fetch.calls.filter(c => c.url === ISSUER + '/token');
        assert.strictEqual(tokenCalls.length, 1);
        const form = new URLSearchParams(tokenCalls[0].raw);
        assert.strictEqual(form.get('grant_type'), 'client_credentials');
        assert.strictEqual(form.get('resource'), MCP);
        assert.strictEqual(form.has('scope'), false);
        assert.strictEqual(auth.describe().sub, 'client-agent');
        assert.strictEqual(auth.describe().scope, 'mcp:read');
        assert.ok(!JSON.stringify(auth.describe()).includes('h.'));
    });

    it('reads the metadata from the 401 challenge when the well-known URL has none', async function () {
        // The server's resource is not its URL, so the first token (for the URL) is refused.
        const w = world({ prm: false, audience: 'https://arcane.example',
            challengeUrl: 'https://arcane.example/.well-known/oauth-protected-resource/metadata' });
        const { client } = setup(w);
        assert.deepStrictEqual(await client.listTools(), [{ name: 'list_containers' }]);
        const resources = w.fetch.calls.filter(c => c.url === ISSUER + '/token').map(c => new URLSearchParams(c.raw).get('resource'));
        assert.deepStrictEqual(resources, [MCP, 'https://arcane.example']);
    });

    it('asks again before expiry, and once more after a 401, with one request for parallel calls', async function () {
        let t = 0;
        const w = world({ expiresIn: 120 });
        const { client, id } = setup(w, { now: () => t });
        await client.listTools();
        assert.strictEqual(w.issued(), 1);
        t = 61000;                                  // inside the 60 s margin
        await client.callTool('x', {});
        assert.strictEqual(w.issued(), 2);
        await Promise.all([id.token(MCP, ''), id.token(MCP, ''), id.token(MCP, '')]);
        assert.strictEqual(w.issued(), 2);
        // The server stops accepting token 2: the call gets a 401, a new token and goes through.
        const w2 = world({ revoked: [1] });
        const s2 = setup(w2);
        await s2.auth.headers();
        assert.strictEqual((await s2.client.listTools())[0].name, 'list_containers');
        assert.strictEqual(w2.issued(), 2);
    });

    it('never sends the secret to an authorization server other than the identity\'s', async function () {
        const w = world({ servers: ['https://evil.example'] });
        const { client } = setup(w);
        await assert.rejects(client.listTools(), /uses https:\/\/evil\.example, and the identity is for https:\/\/id\.example/);
        assert.ok(!w.fetch.calls.some(c => c.url.startsWith('https://evil.example')));
        assert.ok(!w.fetch.calls.some(c => c.url === ISSUER + '/token'));
    });

    it('says what is wrong with the client or the scope', async function () {
        const w = world();
        const bad = createClientCredentials({ issuer: ISSUER, clientId: 'agent', clientSecret: 'fel', fetch: w.fetch });
        await assert.rejects(bad.token(MCP, ''), /does not accept the client id and secret/);
        const { client } = setup(w, { scope: 'mcp:write' });
        await assert.rejects(client.listTools(), /may not ask for that scope: not allowed to request scope mcp:write/);
    });

    it('says why the token endpoint could not be reached', async function () {
        const w = world();
        const cause = Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' });
        const fetch = (url, init) => url === ISSUER + '/token'
            ? Promise.reject(new TypeError('fetch failed', { cause })) : w.fetch(url, init);
        const id = createClientCredentials({ issuer: ISSUER, clientId: 'agent', clientSecret: 'säkert', fetch });
        await assert.rejects(id.token(MCP, ''), { message: 'fetch failed (CERT_HAS_EXPIRED id.example)' });
    });
});
