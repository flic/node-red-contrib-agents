'use strict';
// lib/user-auth.js, lib/logins.js and lib/token-store.js against a fake Pocket ID and MCP server,
// shaped as Pocket ID 2.19 answered on 2026-12-13: device code, client_id in the form beside Basic,
// a refresh token that rotates, one resource per login.

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createClientCredentials } = require('../lib/oauth');
const { createUserAuth, loginSource, isPerson, loginScope, DEVICE_GRANT } = require('../lib/user-auth');
const { createMcpClient } = require('../lib/mcp-client');
const { remoteSource } = require('../lib/tool-source');
const { createTokenStore, memoryStore } = require('../lib/token-store');
const logins = require('../lib/logins');
const { fakeFetch, json } = require('./helpers');

const ISSUER = 'https://id.example';
const MCP = 'https://inbox.example/mcp';
const PEGGY = 'sub-peggy';

const jwt = claims => 'h.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.s';

// o: { approvedAs: sub once the person approved, pendingPolls, slowDown, refreshError, device: false }
function world(opts) {
    const o = Object.assign({ approvedAs: PEGGY, pendingPolls: 1, device: true }, opts);
    const state = { polls: 0, refreshes: 0, issued: 0, refreshTokens: new Set(), forms: [] };
    const issue = (form) => {
        state.issued++;
        const rt = 'rt' + state.issued;
        state.refreshTokens.add(rt);
        return json({ access_token: jwt({ sub: o.approvedAs, aud: [form.get('resource'), ISSUER], n: state.issued }),
            token_type: 'Bearer', expires_in: 3600, scope: form.get('scope') || 'openid offline_access mcp:inbox', refresh_token: rt });
    };
    const fetch = fakeFetch(call => {
        if (call.url === 'https://inbox.example/.well-known/oauth-protected-resource/mcp') {
            return json({ resource: MCP, authorization_servers: [ISSUER] });
        }
        if (call.url === ISSUER + '/.well-known/oauth-authorization-server') return new Response('no', { status: 404 });
        if (call.url === ISSUER + '/.well-known/openid-configuration') {
            return json(Object.assign({ issuer: ISSUER, token_endpoint: ISSUER + '/token',
                token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'] },
            o.device ? { device_authorization_endpoint: ISSUER + '/device/authorize' } : {}));
        }
        const form = new URLSearchParams(call.raw || '');
        if (call.url.startsWith(ISSUER + '/')) {
            state.forms.push(Object.fromEntries(form));
            if (call.headers.Authorization !== 'Basic ' + Buffer.from('nr:hemligt').toString('base64')) {
                return json({ error: 'invalid_client' }, { status: 401 });
            }
            if (form.get('client_id') !== 'nr') return json({ error: 'invalid_client', error_description: 'client_id mismatch' }, { status: 400 });
        }
        if (call.url === ISSUER + '/device/authorize') {
            return json({ device_code: 'dc1', user_code: 'ABCD-1234', verification_uri: ISSUER + '/device',
                verification_uri_complete: ISSUER + '/device?code=ABCD-1234', expires_in: 900, interval: 5 });
        }
        if (call.url === ISSUER + '/token' && form.get('grant_type') === DEVICE_GRANT) {
            state.polls++;
            if (o.slowDown && state.polls === 1) return json({ error: 'slow_down' }, { status: 400 });
            if (state.polls <= o.pendingPolls) return json({ error: 'authorization_pending' }, { status: 400 });
            if (o.denied) return json({ error: 'access_denied' }, { status: 400 });
            return issue(form);
        }
        if (call.url === ISSUER + '/token' && form.get('grant_type') === 'refresh_token') {
            state.refreshes++;
            if (o.refreshError) return json({ error: o.refreshError }, { status: 400 });
            if (!state.refreshTokens.has(form.get('refresh_token'))) return json({ error: 'invalid_grant' }, { status: 400 });
            state.refreshTokens.delete(form.get('refresh_token'));   // rotates
            return issue(form);
        }
        if (call.url === MCP) {
            const auth = call.headers.Authorization || '';
            if (!auth) {
                return new Response('no', { status: 401, headers: { 'www-authenticate': 'Bearer resource_metadata="https://inbox.example/.well-known/oauth-protected-resource/mcp"' } });
            }
            const claims = JSON.parse(Buffer.from(auth.split('.')[1], 'base64url'));
            if (claims.sub !== PEGGY || claims.aud[0] !== MCP) return new Response('no', { status: 403 });
            const { method, id } = call.body;
            if (method === 'initialize') return json({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18' } });
            if (method === 'notifications/initialized') return new Response(null, { status: 202 });
            if (method === 'tools/list') return json({ jsonrpc: '2.0', id, result: { tools: [{ name: 'list_mail' }] } });
            return json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'two mails' }] } });
        }
        return new Response('unexpected ' + call.url, { status: 500 });
    });
    return { fetch, state };
}

// Timers by hand: poll() runs when the test says so.
function clockwork() {
    let t = 1000000;
    const timers = [];
    return {
        now: () => t,
        advance: ms => { t += ms; },
        setTimeout: (fn, ms) => { const h = { fn, ms }; timers.push(h); return h; },
        clearTimeout: h => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); },
        // Runs the waiting timer and lets its promise settle.
        async tick() {
            const h = timers.shift();
            if (!h) return null;
            t += h.ms;
            await h.fn();
            await new Promise(r => setImmediate(r));
            return h.ms;
        },
        get waiting() { return timers.length; }
    };
}

function setup(w, extra) {
    const c = clockwork();
    const store = (extra && extra.store) || memoryStore();
    const id = createClientCredentials({ issuer: ISSUER, clientId: 'nr', clientSecret: 'hemligt', fetch: w.fetch, now: c.now });
    const changes = [];
    const login = createUserAuth(Object.assign({ url: MCP, scope: 'mcp:inbox', identity: () => id, store, key: 'node1',
        person: 'peggy', sub: PEGGY, fetch: w.fetch, now: c.now, setTimeout: c.setTimeout, clearTimeout: c.clearTimeout,
        onChange: s => changes.push(s.state) }, extra && extra.auth));
    const client = createMcpClient({ url: MCP, auth: login, fetch: w.fetch });
    return { c, store, id, login, client, changes };
}

describe('lib/user-auth', function () {
    it('asks for openid and offline_access besides the server\'s scope', function () {
        assert.strictEqual(loginScope('mcp:inbox'), 'openid offline_access mcp:inbox');
        assert.strictEqual(loginScope('offline_access  mcp:tid'), 'openid offline_access mcp:tid');
    });

    it('needs a login first, then logs the person in with a device code and reaches the server as them', async function () {
        const w = world();
        const { c, store, login, client, changes } = setup(w);
        await assert.rejects(client.listTools(), e => e.code === 'login_required');
        assert.strictEqual(login.status().state, 'login');

        const offer = await login.start();
        assert.deepStrictEqual([offer.url, offer.code], [ISSUER + '/device?code=ABCD-1234', 'ABCD-1234']);
        assert.strictEqual(offer.expiresAt, c.now() + 900000);
        const device = w.state.forms[0];
        assert.deepStrictEqual([device.scope, device.resource, device.client_id], ['openid offline_access mcp:inbox', MCP, 'nr']);
        // A second ask while the code is good gives the same code.
        assert.strictEqual((await login.start()).code, 'ABCD-1234');
        assert.strictEqual(w.state.forms.length, 1);

        assert.strictEqual(await c.tick(), 5000);      // authorization_pending
        assert.strictEqual(login.status().state, 'pending');
        await c.tick();                                // approved
        const s = login.status();
        assert.deepStrictEqual([s.state, s.sub], ['ok', PEGGY]);
        assert.deepStrictEqual(changes, ['pending', 'ok']);
        assert.strictEqual(store.get('node1').refreshToken, 'rt1');
        assert.strictEqual(c.waiting, 0);

        assert.deepStrictEqual((await client.listTools()).map(t => t.name), ['list_mail']);
        // Nothing of the token in the status.
        assert.ok(!JSON.stringify(login.status()).includes('h.'));
    });

    it('slows down when asked, and stops on a declined login', async function () {
        const w = world({ slowDown: true, pendingPolls: 2, denied: true });
        const { c, login } = setup(w);
        await login.start();
        assert.strictEqual(await c.tick(), 5000);     // slow_down
        assert.strictEqual(await c.tick(), 10000);    // pending, at the slower pace
        await c.tick();                               // declined
        const s = login.status();
        assert.deepStrictEqual([s.state, s.error], ['login', 'The login was declined']);
        assert.strictEqual(c.waiting, 0);
    });

    it('throws away a login made with another account', async function () {
        const w = world({ approvedAs: 'sub-fredrik' });
        const { c, store, login, client } = setup(w);
        await login.start();
        await c.tick();
        await c.tick();
        const s = login.status();
        assert.strictEqual(s.state, 'login');
        assert.match(s.error, /made as sub-fredrik, not as peggy \(sub-peggy\)/);
        assert.strictEqual(store.get('node1'), null);
        await assert.rejects(client.listTools(), e => e.code === 'login_required');
    });

    it('refreshes before expiry with one request for parallel calls, and keeps the rotated token at once', async function () {
        const w = world();
        const { c, store, login } = setup(w);
        await login.start();
        await c.tick();
        await c.tick();
        c.advance(3600000);
        const [a, b] = await Promise.all([login.headers(), login.headers()]);
        assert.strictEqual(a.Authorization, b.Authorization);
        assert.strictEqual(w.state.refreshes, 1);
        assert.strictEqual(store.get('node1').refreshToken, 'rt2');
        const refresh = w.state.forms.find(f => f.grant_type === 'refresh_token');
        assert.deepStrictEqual([refresh.refresh_token, refresh.resource, refresh.client_id], ['rt1', MCP, 'nr']);
    });

    it('goes on after a restart from the saved refresh token, and asks for a login again when it has run out', async function () {
        const w = world();
        const first = setup(w);
        await first.login.start();
        await first.c.tick();
        await first.c.tick();
        // A new node over the same store: no access token in memory.
        const again = setup(w, { store: first.store });
        assert.strictEqual(again.login.status().state, 'ok');
        assert.deepStrictEqual((await again.client.listTools()).map(t => t.name), ['list_mail']);
        assert.strictEqual(w.state.refreshes, 1);

        const gone = setup(world({ refreshError: 'invalid_grant' }), { store: first.store });
        await assert.rejects(gone.client.listTools(), e => e.code === 'login_required');
        assert.strictEqual(first.store.get('node1'), null);
        assert.deepStrictEqual([gone.login.status().state, gone.changes], ['login', ['login']]);
    });

    it('logs out: the saved token is gone', async function () {
        const w = world();
        const { c, store, login } = setup(w);
        await login.start();
        await c.tick();
        await c.tick();
        login.logout();
        assert.strictEqual(store.get('node1'), null);
        assert.strictEqual(login.status().state, 'login');
    });

    it('says so when the authorization server has no device flow', async function () {
        const { login } = setup(world({ device: false }));
        await assert.rejects(login.start(), e => e.code === 'no_device_flow');
    });

    it('refuses to be made without the person\'s sub', function () {
        const w = world();
        assert.throws(() => setup(w, { auth: { sub: '' } }), e => e.code === 'config');
    });
});

describe('lib/user-auth loginSource and lib/logins', function () {
    it('knows the person by name, by sub as the caller, or by the caller\'s token', function () {
        assert.ok(isPerson({ caller: 'Peggy' }, 'peggy', PEGGY));
        assert.ok(isPerson({ caller: PEGGY }, 'peggy', PEGGY));
        assert.ok(isPerson({ claims: { sub: PEGGY } }, 'peggy', PEGGY));
        assert.ok(!isPerson({ caller: 'fredrik', claims: { sub: 'sub-fredrik' } }, 'peggy', PEGGY));
        assert.ok(!isPerson(undefined, 'peggy', PEGGY));
    });

    it('offers the person a link, tells anyone else the person has to log in, and asks nobody without a run', async function () {
        const w = world();
        const { login, client } = setup(w);
        const source = loginSource(remoteSource(client, 'Inbox'), { login, person: 'peggy', sub: PEGGY, label: 'Inbox',
            key: 'node1', register: logins.register });

        // The node's own status: no caller, no code asked for.
        await assert.rejects(source.list(undefined, {}), e => e.code === 'login_required');
        assert.strictEqual(w.state.forms.length, 0);

        // Fredrik asks: no link, no code.
        await assert.rejects(source.list(undefined, { ctx: { caller: 'fredrik', correlationId: 'c1' } }),
            e => e.code === 'login_required' && /only peggy can/.test(e.message));
        assert.strictEqual(w.state.forms.length, 0);
        assert.deepStrictEqual(logins.lines(logins.take('c1'), 'sv'), ['Peggy behöver logga in för Inbox innan den kan användas.']);

        // Peggy asks: a link, for the agent to add; the model is told not to write one.
        const r = await source.call('list_mail', {}, { caller: 'peggy', correlationId: 'c2' });
        assert.ok(r.isError);
        assert.match(r.content[0].text, /added at the end of your answer automatically/);
        const items = logins.take('c2');
        assert.match(logins.lines(items, 'sv', 'Europe/Stockholm')[0],
            /^Logga in för Inbox: https:\/\/id\.example\/device\?code=ABCD-1234 \(kod ABCD-1234, gäller till \d\d:\d\d\)$/);
        assert.match(logins.lines(items, 'en')[0], /^Log in for Inbox: .* \(code ABCD-1234, valid until \d\d:\d\d\)$/);
        assert.deepStrictEqual(logins.summary(items).map(i => [i.server, i.person, i.offered]), [['Inbox', 'peggy', true]]);
        assert.deepStrictEqual(logins.take('c2'), []);
    });

    it('keeps one line per server, the link winning', function () {
        logins.register('c3', { key: 'n', label: 'Inbox', person: 'peggy' });
        logins.register('c3', { key: 'n', label: 'Inbox', person: 'peggy', url: 'u', code: 'k', expiresAt: 0 });
        logins.register('c3', { key: 'n', label: 'Inbox', person: 'peggy' });
        assert.deepStrictEqual(logins.take('c3').map(i => i.url), ['u']);
    });
});

describe('lib/token-store', function () {
    let dir;
    beforeEach(function () { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ftb-tokens-')); });
    afterEach(function () { fs.rmSync(dir, { recursive: true, force: true }); });

    it('keeps the logins encrypted, readable by Node-RED only, and reads them back after a restart', function () {
        const a = createTokenStore({ dir, secret: 'cs' });
        a.set('node1', { refreshToken: 'rt-secret', sub: PEGGY });
        const file = path.join(dir, '.ftb-agents-tokens.json');
        assert.ok(!fs.readFileSync(file, 'utf8').includes('rt-secret'));
        assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
        assert.strictEqual(createTokenStore({ dir, secret: 'cs' }).get('node1').refreshToken, 'rt-secret');
        a.delete('node1');
        assert.strictEqual(createTokenStore({ dir, secret: 'cs' }).get('node1'), null);
    });

    it('makes a key file of its own without a credential secret, and starts empty when the key has changed', function () {
        const a = createTokenStore({ dir });
        a.set('node1', { refreshToken: 'x' });
        assert.strictEqual(fs.statSync(path.join(dir, '.ftb-agents-tokens.key')).mode & 0o777, 0o600);
        assert.strictEqual(createTokenStore({ dir }).get('node1').refreshToken, 'x');
        const warned = [];
        const b = createTokenStore({ dir, secret: 'other', log: { warn: t => warned.push(t) } });
        assert.strictEqual(b.get('node1'), null);
        assert.strictEqual(warned.length, 1);
    });
});
