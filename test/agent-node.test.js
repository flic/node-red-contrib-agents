'use strict';
// nodes/agent.js against a stub RED: what is tested is the wiring — input and session properties,
// memory per caller, local tools with the caller's claims, the recursion guard and errors on the
// output — which no unit test of the lib modules can see.

const assert = require('node:assert');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const AGENT = path.join(__dirname, '..', 'nodes', 'agent.js');

function getPath(obj, p) {
    return p.split('.').reduce((o, k) => (o === undefined || o === null ? undefined : o[k]), obj);
}

function makeRED(nodes) {
    const types = {};
    const contexts = new Map();
    return {
        types,
        nodes: {
            createNode(node, cfg) {
                node.id = cfg.id;
                node.status = s => { node._status = s; };
                node.warn = m => { (node._warnings = node._warnings || []).push(m); };
                node.error = () => {}; node.log = () => {}; node.debug = () => {};
                node.context = () => {
                    if (!contexts.has(node.id)) contexts.set(node.id, new Map());
                    const data = contexts.get(node.id);
                    return {
                        get: (k, store, cb) => setImmediate(() => cb(null, data.get(k))),
                        set: (k, v, store, cb) => { if (v === undefined) data.delete(k); else data.set(k, v); setImmediate(() => cb(null)); },
                        keys: (store, cb) => setImmediate(() => cb(null, [...data.keys()]))
                    };
                };
            },
            registerType: (name, fn) => { types[name] = fn; },
            getNode: id => nodes[id]
        },
        util: {
            evaluateNodeProperty: (value, type, node, msg) => {
                if (type === 'msg') return getPath(msg, value);
                if (type === 'str') return value;
                return undefined;
            }
        },
        contexts
    };
}

function createAgent(RED, config) {
    delete require.cache[require.resolve(AGENT)];
    require(AGENT)(RED);
    const node = new EventEmitter();
    RED.types['ftb-agent'].call(node, Object.assign({ id: 'agent1', name: 'test', model: 'model1' }, config));
    RED.nodes.getNode = (orig => id => id === node.id ? node : orig(id))(RED.nodes.getNode);
    return node;
}

// Sends msg to the node and resolves with what it sends on each output.
function run(node, msg) {
    return new Promise((resolve, reject) => {
        const progress = [];
        node.emit('input', msg, out => {
            if (out[1]) progress.push(out[1]);
            if (out[0]) resolve({ msg: out[0], progress });
        }, err => { if (err) reject(err); });
    });
}

function model(script) {
    const seen = [];
    return {
        model: 'm',
        seen,
        chat: async req => {
            seen.push(JSON.parse(JSON.stringify(req)));
            const step = typeof script === 'function' ? script(req, seen.length) : script[seen.length - 1];
            return { message: step, usage: { total_tokens: 1 } };
        }
    };
}

describe('ftb-agent node', function () {
    it('answers on output 1 with msg passed through, and the caller as user', async function () {
        const m = model([{ role: 'assistant', content: 'hello' }]);
        const RED = makeRED({ model1: m });
        const node = createAgent(RED, { instructions: 'Be brief, {{user}}.', prefixTime: false });
        const { msg } = await run(node, { payload: { question: 'hi?' }, _mcpCallId: 'c1', jwtClaims: { sub: 'u1' }, _msgid: 'm1' });
        assert.strictEqual(msg.payload, 'hello');
        assert.strictEqual(msg._mcpCallId, 'c1');
        assert.strictEqual(msg.correlationId, 'm1');
        assert.strictEqual(msg.agent.modelCalls, 1);
        assert.strictEqual(m.seen[0].user, 'u1');
        assert.deepStrictEqual(m.seen[0].messages[0], { role: 'system', content: 'Be brief, u1.' });
        assert.strictEqual(m.seen[0].messages[1].content, 'hi?');
        assert.strictEqual(m.seen[0].metadata.correlation_id, 'm1');
    });

    it('remembers a session per caller, not per session id alone', async function () {
        const m = model(req => ({ role: 'assistant', content: 'answer ' + req.messages.length }));
        const RED = makeRED({ model1: m });
        const node = createAgent(RED, { prefixTime: false, instructions: 'x' });
        await run(node, { payload: 'first', sessionId: 's', jwtClaims: { sub: 'alice' } });
        await run(node, { payload: 'second', sessionId: 's', jwtClaims: { sub: 'alice' } });
        await run(node, { payload: 'intruder', sessionId: 's', jwtClaims: { sub: 'mallory' } });
        assert.deepStrictEqual(m.seen[1].messages.map(x => x.content), ['x', 'first', 'answer 2', 'second']);
        assert.deepStrictEqual(m.seen[2].messages.map(x => x.content), ['x', 'intruder']);
    });

    it('calls local tools with the caller\'s claims and reports progress without arguments', async function () {
        const calls = [];
        const server = {
            listTools: () => [{ name: 'sl_departures', description: 'd', inputSchema: { type: 'object', properties: {} } }, { name: 'secret' }],
            callTool: async (name, args, claims) => { calls.push({ name, args, claims }); return { ok: true, text: '{"next":"5 min"}' }; }
        };
        const m = model([
            { role: 'assistant', tool_calls: [{ id: 't1', type: 'function', function: { name: 'sl_departures', arguments: '{"stop":"Odenplan"}' } }] },
            { role: 'assistant', content: 'In 5 minutes.' }
        ]);
        const RED = makeRED({ model1: m, srv: server });
        const node = createAgent(RED, { localServer: 'srv', localFilter: '!secret' });
        const { msg, progress } = await run(node, { payload: 'next train?', jwtClaims: { sub: 'u1' } });
        assert.strictEqual(msg.payload, 'In 5 minutes.');
        assert.deepStrictEqual(m.seen[0].tools.map(t => t.function.name), ['sl_departures']);
        assert.deepStrictEqual(calls, [{ name: 'sl_departures', args: { stop: 'Odenplan' }, claims: { sub: 'u1' } }]);
        assert.strictEqual(progress.length, 1);
        assert.strictEqual(progress[0].payload.label, 'Calling sl_departures');
        assert.ok(!JSON.stringify(progress[0]).includes('Odenplan'));
    });

    it('takes remote tools from the MCP client property, filtered', async function () {
        const client = {
            label: () => 'gw',
            listTools: async () => [{ name: 'mcp_tool_search', inputSchema: { type: 'object', properties: {} } },
                { name: 'agent_search', inputSchema: { type: 'object', properties: {} } }],
            callTool: async () => ({ content: [{ type: 'text', text: 'found' }] })
        };
        const m = model([
            { role: 'assistant', tool_calls: [{ id: 't1', type: 'function', function: { name: 'mcp_tool_search', arguments: '{}' } }] },
            { role: 'assistant', content: 'ok' }
        ]);
        const node = createAgent(makeRED({ model1: m, gw: client }), { mcpClient: 'gw', mcpFilter: 'mcp_tool_*' });
        const { msg } = await run(node, { payload: 'q' });
        assert.strictEqual(msg.payload, 'ok');
        assert.deepStrictEqual(m.seen[0].tools.map(t => t.function.name), ['mcp_tool_search']);
        assert.strictEqual(m.seen[1].messages.find(x => x.role === 'tool').content, 'found');
    });

    it('refuses an agent that would call itself through a local tool', async function () {
        let node;
        // The local tool feeds the question back into the same agent, as MCP In wired to it would.
        const server = {
            listTools: () => [{ name: 'ask_self', inputSchema: { type: 'object', properties: {} } }],
            callTool: async () => {
                const { msg } = await run(node, { payload: 'again' });
                return { ok: true, text: msg.payload };
            }
        };
        const m = model(req => req.messages.some(x => x.role === 'tool')
            ? { role: 'assistant', content: 'done: ' + req.messages.find(x => x.role === 'tool').content }
            : { role: 'assistant', tool_calls: [{ id: 't', type: 'function', function: { name: 'ask_self', arguments: '{}' } }] });
        const RED = makeRED({ model1: m, srv: server });
        node = createAgent(RED, { localServer: 'srv' });
        const { msg } = await run(node, { payload: 'start' });
        assert.match(msg.payload, /^done: Refused: agent "test" is already part of this call chain/);
        assert.strictEqual(m.seen.length, 2);
    });

    it('answers with the reason on output 1 when the model fails, or raises it to Catch', async function () {
        const failing = { model: 'm', chat: async () => { throw new Error('HTTP 401'); } };
        const RED = makeRED({ model1: failing });
        const node = createAgent(RED, {});
        const { msg } = await run(node, { payload: 'q', _mcpCallId: 'c' });
        assert.strictEqual(msg.payload, 'The agent could not answer: HTTP 401');
        assert.strictEqual(msg.agent.error, 'HTTP 401');

        const catching = createAgent(makeRED({ model1: failing }), { onError: 'catch' });
        await assert.rejects(run(catching, { payload: 'q' }), /HTTP 401/);
    });

    it('times out a run that takes too long', async function () {
        const slow = { model: 'm', chat: ({ signal }) => new Promise((_, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason))) };
        const RED = makeRED({ model1: slow });
        const node = createAgent(RED, { timeout: '1' });
        const { msg } = await run(node, { payload: 'q' });
        assert.match(msg.payload, /timed out after 1 s/);
    });
});
