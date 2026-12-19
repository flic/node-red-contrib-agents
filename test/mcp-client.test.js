'use strict';

const assert = require('node:assert');
const { createMcpClient, PROTOCOL_VERSION } = require('../lib/mcp-client');
const { fakeFetch, json, sse } = require('./helpers');

// A server: initialize answers with a session id, notifications get 202, the rest by method.
function server(methods, opts) {
    const o = opts || {};
    return fakeFetch(call => {
        if (call.method === 'DELETE') return new Response(null, { status: 204 });
        const { method, id } = call.body;
        if (method === 'initialize') {
            return json({ jsonrpc: '2.0', id, result: { protocolVersion: o.version || '2025-06-18', serverInfo: { name: 's' } } },
                { headers: { 'mcp-session-id': 'sess-1' } });
        }
        if (method === 'notifications/initialized') return new Response(null, { status: 202 });
        return methods[method](call);
    });
}

describe('lib/mcp-client', function () {
    it('answers the instructions of the initialize answer, initializing once, and an empty string without them', async function () {
        const fetch = fakeFetch(call => {
            const { method, id } = call.body;
            if (method === 'initialize') return json({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 's' }, instructions: 'Use a first.' } });
            if (method === 'notifications/initialized') return new Response(null, { status: 202 });
            return json({ jsonrpc: '2.0', id, result: { tools: [{ name: 'a' }] } });
        });
        const client = createMcpClient({ url: 'http://s/mcp', fetch });
        assert.strictEqual(await client.instructions(), 'Use a first.');
        await client.listTools();
        assert.strictEqual(fetch.calls.filter(c => c.body && c.body.method === 'initialize').length, 1);
        const bare = createMcpClient({ url: 'http://s/mcp', fetch: server({}) });
        assert.strictEqual(await bare.instructions(), '');
    });

    it('initializes once, then sends the session and protocol version on every request', async function () {
        const fetch = server({
            'tools/list': c => json({ jsonrpc: '2.0', id: c.body.id, result: { tools: [{ name: 'a' }] } }),
            'tools/call': c => json({ jsonrpc: '2.0', id: c.body.id, result: { content: [{ type: 'text', text: 'ok' }] } })
        }, { version: '2024-11-05' });
        const client = createMcpClient({ url: 'http://s/mcp', headers: { 'x-key': 'k' }, fetch });
        assert.deepStrictEqual(await client.listTools(), [{ name: 'a' }]);
        const r = await client.callTool('a', { q: 1 });
        assert.strictEqual(r.content[0].text, 'ok');

        const methods = fetch.calls.map(c => c.body && c.body.method);
        assert.deepStrictEqual(methods, ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
        assert.strictEqual(fetch.calls[0].body.params.protocolVersion, PROTOCOL_VERSION);
        assert.strictEqual(fetch.calls[0].headers['Mcp-Session-Id'], undefined);
        assert.strictEqual(fetch.calls[3].headers['Mcp-Session-Id'], 'sess-1');
        // The version the server answered, not the one asked for.
        assert.strictEqual(fetch.calls[3].headers['MCP-Protocol-Version'], '2024-11-05');
        assert.strictEqual(fetch.calls[3].headers['x-key'], 'k');
        assert.match(fetch.calls[3].headers.Accept, /text\/event-stream/);
        assert.deepStrictEqual(fetch.calls[3].body.params, { name: 'a', arguments: { q: 1 } });
    });

    it('reads the answer out of an SSE stream, past notifications before it', async function () {
        const fetch = server({
            'tools/call': c => sse([
                { jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } },
                { jsonrpc: '2.0', id: c.body.id, result: { content: [{ type: 'text', text: 'streamed' }] } }
            ], { chunks: undefined })
        });
        const client = createMcpClient({ url: 'http://s/mcp', fetch });
        const r = await client.callTool('a', {});
        assert.strictEqual(r.content[0].text, 'streamed');
    });

    it('pages through tools/list and caches the list for its TTL', async function () {
        let t = 0;
        const fetch = server({
            'tools/list': c => json({ jsonrpc: '2.0', id: c.body.id, result: c.body.params.cursor
                ? { tools: [{ name: 'b' }] } : { tools: [{ name: 'a' }], nextCursor: 'p2' } })
        });
        const client = createMcpClient({ url: 'http://s/mcp', fetch, toolsTtlMs: 1000, now: () => t });
        assert.deepStrictEqual((await client.listTools()).map(x => x.name), ['a', 'b']);
        await client.listTools();
        assert.strictEqual(fetch.calls.filter(c => c.body && c.body.method === 'tools/list').length, 2);
        t = 2000;
        await client.listTools();
        assert.strictEqual(fetch.calls.filter(c => c.body && c.body.method === 'tools/list').length, 4);
    });

    it('starts a new session once when the server has forgotten the old one', async function () {
        let first = true;
        const fetch = server({
            'tools/call': c => {
                if (first) { first = false; return new Response('gone', { status: 404 }); }
                return json({ jsonrpc: '2.0', id: c.body.id, result: { content: [] } });
            }
        });
        const client = createMcpClient({ url: 'http://s/mcp', fetch });
        await client.callTool('a', {});
        const inits = fetch.calls.filter(c => c.body && c.body.method === 'initialize').length;
        assert.strictEqual(inits, 2);
    });

    it('turns JSON-RPC errors and HTTP refusals into errors with a code', async function () {
        const fetch = server({
            'tools/call': c => json({ jsonrpc: '2.0', id: c.body.id, error: { code: -32602, message: 'bad args' } }),
            'tools/list': () => new Response('no', { status: 401 })
        });
        const client = createMcpClient({ url: 'http://s/mcp', fetch });
        await assert.rejects(client.callTool('a', {}), e => e.code === -32602 && e.message === 'bad args');
        await assert.rejects(client.listTools(), e => e.code === 'unauthorized');
    });

    it('says why a server could not be reached', async function () {
        const cause = Object.assign(new Error('connect ECONNREFUSED 10.0.0.9:8790'), { code: 'ECONNREFUSED' });
        const fetch = fakeFetch(() => { throw new TypeError('fetch failed', { cause }); });
        const client = createMcpClient({ url: 'http://s:8790/mcp', fetch });
        await assert.rejects(client.listTools(), { message: 'fetch failed (ECONNREFUSED s)', code: 'ECONNREFUSED' });
    });

    it('times out a request that does not answer', async function () {
        const fetch = fakeFetch((call) => {
            if (call.body.method === 'initialize') {
                return json({ jsonrpc: '2.0', id: call.body.id, result: {} });
            }
            if (call.body.method === 'notifications/initialized') return new Response(null, { status: 202 });
            return new Promise(() => {});
        });
        // A fetch that never settles still sees the abort through its signal.
        const hanging = async (url, init) => {
            const p = fetch(url, init);
            return Promise.race([p, new Promise((_, reject) =>
                init.signal.addEventListener('abort', () => reject(new Error('aborted'))))]);
        };
        const client = createMcpClient({ url: 'http://s/mcp', fetch: hanging, timeoutMs: 50 });
        await assert.rejects(client.callTool('a', {}), e => e.code === 'timeout');
    });

    it('ends the session with DELETE on close', async function () {
        const fetch = server({ 'tools/list': c => json({ jsonrpc: '2.0', id: c.body.id, result: { tools: [] } }) });
        const client = createMcpClient({ url: 'http://s/mcp', fetch });
        await client.listTools();
        await client.close();
        const del = fetch.calls.find(c => c.method === 'DELETE');
        assert.strictEqual(del.headers['Mcp-Session-Id'], 'sess-1');
    });
});
