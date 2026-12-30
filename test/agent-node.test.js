'use strict';
// nodes/agent.js against a stub RED: what is tested is the wiring — input and session properties,
// memory per caller, local tools with the caller's claims, the recursion guard and errors on the
// output — which no unit test of the lib modules can see.

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { EventEmitter } = require('node:events');
// A tool that does not say where it reaches counts as the open world (MCP's default), so its answer
// reaches the model behind this note.
const { OPEN_WORLD_NOTE } = require('../lib/agent-loop');
const { createConversationStore } = require('../lib/conversation-store');

const AGENT = path.join(__dirname, '..', 'nodes', 'agent.js');
const AGENT_MCP = path.join(__dirname, '..', 'nodes', 'agent-mcp.js');
const AGENT_SKILL = path.join(__dirname, '..', 'nodes', 'agent-skill.js');
const AGENT_KNOWLEDGE = path.join(__dirname, '..', 'nodes', 'agent-knowledge.js');

function getPath(obj, p) {
    return p.split('.').reduce((o, k) => (o === undefined || o === null ? undefined : o[k]), obj);
}

// nodes: live instances by id. configs: the deployed configuration eachNode walks, which is where
// the agent reads its wiring from.
function makeRED(nodes, configs) {
    const types = {};
    const contexts = new Map();
    const ctxOf = data => ({
        get: (k, store, cb) => setImmediate(() => cb(null, data.get(k))),
        set: (k, v, store, cb) => { if (v === undefined) data.delete(k); else data.set(k, v); setImmediate(() => cb(null)); },
        keys: (store, cb) => setImmediate(() => cb(null, [...data.keys()]))
    });
    const globalData = new Map();
    const flowData = new Map();
    const dir = userDir();
    return {
        types,
        settings: { userDir: dir },
        kept: key => keptIn(dir, key),
        events: new EventEmitter(),
        httpAdmin: { get: () => {}, post: () => {}, delete: () => {} },
        log: { warn: () => {} },
        auth: { needsPermission: () => (req, res, next) => next() },
        nodes: {
            createNode(node, cfg) {
                node.id = cfg.id;
                node.status = s => { node._status = s; };
                node.warn = m => { (node._warnings = node._warnings || []).push(m); };
                node.error = () => {}; node.log = () => {}; node.debug = () => {};
                node.send = out => node.emit('sent', out);
                node.context = () => {
                    if (!contexts.has(node.id)) contexts.set(node.id, new Map());
                    return Object.assign(ctxOf(contexts.get(node.id)), { global: ctxOf(globalData), flow: ctxOf(flowData) });
                };
            },
            registerType: (name, fn) => { types[name] = fn; },
            getNode: id => nodes[id],
            eachNode: cb => { for (const c of configs || []) cb(c); }
        },
        util: {
            // As Node-RED's: flow and global through the node's context, "#:(store)::key" naming the
            // store, answered to the callback.
            evaluateNodeProperty: (value, type, node, msg, cb) => {
                if (type === 'flow' || type === 'global') {
                    const m = /^#:\(([^)]*)\)::(.*)$/.exec(value);
                    node.context()[type].get(m ? m[2] : value, m ? m[1] : undefined, cb);
                    return;
                }
                const v = type === 'msg' ? value.split('.').reduce((o, k) => o[k], msg) : (type === 'str' ? value : undefined);
                return cb ? cb(null, v) : v;
            },
            // As Node-RED's: a missing parent is a TypeError ("reading 'sub'"), not undefined.
            getMessageProperty: (msg, expr) => expr.split('.').reduce((o, k) => o[k], msg),
            cloneMessage: m => JSON.parse(JSON.stringify(m))
        },
        contexts,
        globalData,
        flowData
    };
}

const red = makeRED;

// Node-RED's user directory, with the conversations' database: one per RED, removed after the tests.
const userDirs = [];
function userDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ftb-agents-'));
    userDirs.push(dir);
    return dir;
}
after(() => { for (const d of userDirs) fs.rmSync(d, { recursive: true, force: true }); });
// What the database holds under a key.
function keptIn(dir, key) {
    const db = new DatabaseSync(path.join(dir, '.ftb-agents-conversations.db'), { readOnly: true });
    try {
        const row = db.prepare('SELECT value FROM entry WHERE key = ?').get(key);
        return row && JSON.parse(row.value);
    } finally { db.close(); }
}

const CONVERSATION = ['agent-conversation', 'agent-conversation-in', 'agent-conversation-out']
    .map(f => path.join(__dirname, '..', 'nodes', f + '.js'));

// A Conversation config node with an In and an Out, as a flow has them around an agent:
// say(msg) resolves with the turn Conversation In sends; done(msg) with what Conversation Out sends.
function conversation(RED, config, inConfig) {
    for (const f of CONVERSATION) { delete require.cache[require.resolve(f)]; require(f)(RED); }
    const conv = new EventEmitter();
    RED.types['ftb-agent-conversation'].call(conv, Object.assign({ id: 'conv1' }, config));
    RED.nodes.getNode = (orig => id => id === 'conv1' ? conv : orig(id))(RED.nodes.getNode);
    const make = (type, cfg) => {
        const n = new EventEmitter();
        RED.types[type].call(n, Object.assign({ conversation: 'conv1' }, cfg));
        return n;
    };
    const cin = make('ftb-agent-conversation-in', Object.assign({ id: 'cin', thread: 'sessionId', threadType: 'msg' }, inConfig));
    const cout = make('ftb-agent-conversation-out', { id: 'cout' });
    const events = [];
    cin.on('sent', out => { if (out[1]) events.push(out[1]); });
    return {
        conv, cin, cout, events,
        say: msg => new Promise((resolve, reject) => {
            const onSent = out => { if (out[0]) { cin.off('sent', onSent); resolve(out[0]); } };
            cin.on('sent', onSent);
            cin.emit('input', msg, () => {}, err => { if (err) reject(err); });
        }),
        done: msg => new Promise((resolve, reject) => {
            cout.emit('input', msg, out => resolve(out), err => { if (err) reject(err); });
        }),
        stop: () => conv.emit('close')
    };
}

function createAgent(RED, config) {
    delete require.cache[require.resolve(AGENT)];
    require(AGENT)(RED);
    const node = new EventEmitter();
    const cfg = Object.assign({ id: 'agent1', name: 'test', model: 'model1' }, config);
    // What the deployed configuration says it has chosen, unless the test says otherwise.
    RED.nodes.eachNode(c => { if (c.id === cfg.id && c.tools && !cfg.tools) cfg.tools = c.tools; });
    RED.types['ftb-agent'].call(node, cfg);
    RED.nodes.getNode = (orig => id => id === node.id ? node : orig(id))(RED.nodes.getNode);
    return node;
}

// An MCP Client node (nodes/agent-mcp.js), registered as a live instance under its id.
// The connection is the MCP server config node's (0.19.0): a config with one of its own (connection,
// provider, url, auth …) gets a server node of its own, 'mcps-' + id, made first and registered.
const SERVER_KEYS = ['connection', 'provider', 'url', 'auth', 'identity', 'identitySource', 'scope', 'user',
    'timeout', 'cacheSeconds', 'credentials'];
function createMcpServerNode(RED, nodes, config) {
    const node = new EventEmitter();
    if (config.credentials) node.credentials = config.credentials;
    RED.types['ftb-agent-mcp-server'].call(node, config);
    if (config.credentials) node.credentials = config.credentials;
    nodes[config.id] = node;
    return node;
}
function createMcpNode(RED, nodes, config) {
    delete require.cache[require.resolve(AGENT_MCP)];
    require(AGENT_MCP)(RED);
    config = Object.assign({}, config);
    if (config.connection === 'local' || config.connection === 'remote') {
        const srv = { id: 'mcps-' + config.id, name: config.name, identitySource: 'server' };
        for (const k of SERVER_KEYS) if (k in config) { srv[k] = config[k]; delete config[k]; }
        createMcpServerNode(RED, nodes, srv);
        config.server = srv.id;
    } else if (config.connection === 'server') {
        delete config.connection;
    }
    const node = new EventEmitter();
    RED.types['ftb-agent-mcp'].call(node, config);
    nodes[config.id] = node;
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
        const RED = red({ model1: m });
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

    it('remembers through the Conversation nodes, per caller, not per session id alone, and runs without them', async function () {
        const m = model(req => ({ role: 'assistant', content: 'answer ' + req.messages.length }));
        const RED = red({ model1: m });
        const node = createAgent(RED, { prefixTime: false, instructions: 'x' });
        const c = conversation(RED, {});
        const turn = async msg => c.done((await run(node, await c.say(msg))).msg);
        await turn({ payload: 'first', sessionId: 's', jwtClaims: { sub: 'alice' } });
        const second = await turn({ payload: 'second', sessionId: 's', jwtClaims: { sub: 'alice' } });
        await turn({ payload: 'intruder', sessionId: 's', jwtClaims: { sub: 'mallory' } });
        assert.deepStrictEqual(m.seen[1].messages.map(x => x.content), ['x', 'first', 'answer 2', 'second']);
        assert.deepStrictEqual(m.seen[2].messages.map(x => x.content), ['x', 'intruder']);
        assert.deepStrictEqual(Object.keys(second.conversation), ['id', 'thread', 'caller', 'turn', 'isNew', 'source']);
        assert.deepStrictEqual(RED.kept('ftb-agents:conversation:alice:s').messages.map(x => x.content),
            ['first', 'answer 2', 'second', 'answer 4']);
        // Without Conversation In: no history, nothing written.
        await run(node, { payload: 'alone', sessionId: 's', jwtClaims: { sub: 'alice' } });
        assert.deepStrictEqual(m.seen[3].messages.map(x => x.content), ['x', 'alone']);
        assert.strictEqual(RED.kept('ftb-agents:conversation:alice:s').messages.length, 4);
        c.stop();
    });

    it('goes on with the conversation after a restart, and leaves global context alone', async function () {
        const m = model(req => ({ role: 'assistant', content: 'answer ' + req.messages.length }));
        const RED = red({ model1: m });
        const node = createAgent(RED, { prefixTime: false, instructions: 'x' });
        const c = conversation(RED, {});
        await c.done((await run(node, await c.say({ payload: 'before', sessionId: 's', jwtClaims: { sub: 'alice' } }))).msg);
        c.stop();
        const again = conversation(RED, {});
        const turn = await again.say({ payload: 'after', sessionId: 's', jwtClaims: { sub: 'alice' } });
        assert.deepStrictEqual([turn.conversation.isNew, turn.conversation.history.map(x => x.content)], [false, ['before', 'answer 2']]);
        assert.strictEqual(RED.globalData.size, 0);
        again.stop();
    });

    it('says so on output 2 when the database cannot be opened, and starts no turn', async function () {
        const RED = red({});
        fs.writeFileSync(path.join(RED.settings.userDir, '.ftb-agents-conversations.db'), 'not a database, but long enough to be read as one'.repeat(40));
        const c = conversation(RED, {});
        const event = new Promise(resolve => c.cin.on('sent', out => { if (out[1] || out[0]) resolve(out); }));
        c.cin.emit('input', { payload: 'hi', sessionId: 's' }, () => {}, () => {});
        const [turn, told] = await event;
        assert.strictEqual(turn, null);
        assert.deepStrictEqual([told.topic, told.typing], ['error', false]);
        assert.match(told.error, /cannot be opened/);
        c.stop();
    });

    it('takes the caller from the Conversation config: a fixed name for a channel of one person', async function () {
        const m = model(req => ({ role: 'assistant', content: 'answer ' + req.messages.length }));
        const RED = red({ model1: m });
        const node = createAgent(RED, { prefixTime: false, instructions: 'x' });
        const c = conversation(RED, { caller: 'fredrik', callerType: 'str' });
        const out = await c.done((await run(node, await c.say({ payload: 'hi', sessionId: 's', jwtClaims: { sub: 'other' } }))).msg);
        assert.strictEqual(out.conversation.caller, 'fredrik');
        assert.ok(RED.kept('ftb-agents:conversation:fredrik:s'));
        assert.strictEqual(RED.kept('ftb-agents:conversation:other:s'), undefined);
        c.stop();
    });

    it('takes a note and a turn without jwtClaims: the note has no caller, and the turn\'s is empty', async function () {
        const m = model(req => ({ role: 'assistant', content: 'answer ' + req.messages.length }));
        const RED = red({ model1: m });
        const node = createAgent(RED, { prefixTime: false, instructions: 'x' });
        const c = conversation(RED, {});
        const errors = [];
        await new Promise(resolve => c.cin.emit('input', { topic: 'note', payload: 'Briefing sent.', sessionId: 's' },
            () => {}, err => { if (err) errors.push(err); resolve(); }));
        assert.deepStrictEqual(errors, []);
        const out = await c.done((await run(node, await c.say({ payload: 'what?', sessionId: 's' }))).msg);
        assert.strictEqual(out.conversation.caller, '');
        const asked = m.seen[0].messages[1].content;
        assert.ok(asked.includes('Briefing sent.') && asked.endsWith('what?'), asked);
        c.stop();
    });

    it('adds msg.context after the instructions when they have no {{context}}', async function () {
        const m = model([{ role: 'assistant', content: 'a' }, { role: 'assistant', content: 'b' }]);
        const RED = red({ model1: m });
        await run(createAgent(RED, { prefixTime: false, instructions: 'Be brief.' }), { payload: 'q', context: 'Plain text only.' });
        await run(createAgent(RED, { prefixTime: false, instructions: 'Know: {{context}}. Be brief.' }), { payload: 'q', context: 'it' });
        assert.strictEqual(m.seen[0].messages[0].content, 'Be brief.\n\nPlain text only.');
        assert.strictEqual(m.seen[1].messages[0].content, 'Know: it. Be brief.');
    });

    it('calls local tools with the caller\'s claims and reports progress without arguments', async function () {
        const calls = [];
        const server = {
            listTools: () => [{ name: 'sl_departures', description: 'd', inputSchema: { type: 'object', properties: {} } }, { name: 'secret' }],
            callTool: async (name, args, claims, meta) => { calls.push({ name, args, claims, meta }); return { ok: true, text: '{"next":"5 min"}' }; }
        };
        const m = model([
            { role: 'assistant', tool_calls: [{ id: 't1', type: 'function', function: { name: 'sl_departures', arguments: '{"stop":"Odenplan"}' } }] },
            { role: 'assistant', content: 'In 5 minutes.' }
        ]);
        const nodes = { model1: m, srv: server };
        const RED = red(nodes, [
            { id: 'srv', type: 'ftb-mcp-server' },
            { id: 'tools1', type: 'ftb-agent-mcp', wires: [] },
            { id: 'agent1', type: 'ftb-agent', tools: ['tools1'] }
        ]);
        createMcpNode(RED, nodes, { id: 'tools1', connection: 'local', provider: 'srv',
            access: { mode: 'approved', allow: ['sl_departures'], known: ['sl_departures', 'secret'] } });
        const node = createAgent(RED, {});
        const { msg, progress } = await run(node, { payload: 'next train?', jwtClaims: { sub: 'u1' } });
        assert.strictEqual(msg.payload, 'In 5 minutes.');
        assert.deepStrictEqual(m.seen[0].tools.map(t => t.function.name), ['sl_departures', 'read_result']);
        assert.deepStrictEqual(calls, [{ name: 'sl_departures', args: { stop: 'Odenplan' }, claims: { sub: 'u1' }, meta: { caller: 'u1' } }]);
        assert.strictEqual(m.seen[0].user, 'u1');
        assert.strictEqual(progress.length, 1);
        assert.strictEqual(progress[0].progress.label, 'Calling sl_departures');
        assert.strictEqual(progress[0].payload, 'Using sl_departures');
        assert.ok(!JSON.stringify(progress[0]).includes('Odenplan'));
    });

    it('names the caller from the conversation for the model and local tools, before the token', async function () {
        const calls = [];
        const server = {
            listTools: () => [{ name: 'who', description: 'd', inputSchema: { type: 'object', properties: {} } }],
            callTool: async (name, args, claims, meta) => { calls.push({ claims, meta }); return { ok: true, text: 'ok' }; }
        };
        const m = model([
            { role: 'assistant', tool_calls: [{ id: 't1', type: 'function', function: { name: 'who', arguments: '{}' } }] },
            { role: 'assistant', content: 'Done.' },
            { role: 'assistant', tool_calls: [{ id: 't2', type: 'function', function: { name: 'who', arguments: '{}' } }] },
            { role: 'assistant', content: 'Done.' }
        ]);
        const nodes = { model1: m, srv: server };
        const RED = red(nodes, [
            { id: 'srv', type: 'ftb-mcp-server' },
            { id: 'tools1', type: 'ftb-agent-mcp', wires: [] },
            { id: 'agent1', type: 'ftb-agent', tools: ['tools1'] }
        ]);
        createMcpNode(RED, nodes, { id: 'tools1', connection: 'local', provider: 'srv', access: { mode: 'all' } });
        const node = createAgent(RED, { instructions: 'You help {{user}}.', prefixTime: false });
        // iMessage: no token, the conversation's caller is the person.
        await run(node, { payload: 'q', conversation: { id: 's1', thread: 's1', caller: 'peggy', history: [] } });
        // MCP: a token with preferred_username and no conversation caller.
        await run(node, { payload: 'q', jwtClaims: { sub: 'u-123', preferred_username: 'fredrik' } });
        assert.deepStrictEqual(calls.map(c => c.meta), [{ caller: 'peggy' }, { caller: 'fredrik' }]);
        assert.deepStrictEqual(calls.map(c => c.claims), [null, { sub: 'u-123', preferred_username: 'fredrik' }]);
        assert.deepStrictEqual(m.seen.map(x => x.user), ['peggy', 'peggy', 'fredrik', 'fredrik']);
        assert.strictEqual(m.seen[0].messages[0].content, 'You help peggy.');
    });

    it('sends the model\'s own line as progress, once, with the turn\'s channel fields and without the turn', async function () {
        const server = {
            listTools: () => [{ name: 'atv_status', inputSchema: { type: 'object', properties: {} } }],
            callTool: async () => ({ ok: true, text: 'paused' })
        };
        const call = id => ({ id, type: 'function', function: { name: 'atv_status', arguments: '{}' } });
        const m = model([
            { role: 'assistant', content: 'Kollar vad som spelas hemma.', tool_calls: [call('t1')] },
            { role: 'assistant', content: 'Kollar vad som spelas hemma.', tool_calls: [call('t2')] },
            { role: 'assistant', content: null, tool_calls: [call('t3')] },
            { role: 'assistant', content: 'Pausad i köket.' }
        ]);
        const nodes = { model1: m, srv: server };
        const RED = red(nodes, [
            { id: 'srv', type: 'ftb-mcp-server' },
            { id: 'tools1', type: 'ftb-agent-mcp', wires: [] },
            { id: 'agent1', type: 'ftb-agent', tools: ['tools1'] }
        ]);
        createMcpNode(RED, nodes, { id: 'tools1', connection: 'local', provider: 'srv', access: { mode: 'all' } });
        const { msg, progress } = await run(createAgent(RED, {}), { payload: 'vad spelas?', spectrum: { spaceId: 'sp1', person: 'fredrik' },
            conversation: { id: 's', thread: 'sp1', history: [{ role: 'user', content: 'hemligt' }], language: 'sv' }, context: 'kanal' });
        assert.strictEqual(msg.payload, 'Pausad i köket.');
        assert.deepStrictEqual(progress.map(p => p.payload), ['Kollar vad som spelas hemma.', 'Använder atv_status']);
        assert.deepStrictEqual(progress[0].spectrum, { spaceId: 'sp1', person: 'fredrik' });
        assert.strictEqual(progress[0].progress.note, 'Kollar vad som spelas hemma.');
        for (const k of ['conversation', 'context', 'parts']) assert.strictEqual(progress[0][k], undefined);
        assert.ok(!JSON.stringify(progress).includes('hemligt'));
        // The progress is a copy: changing it does not change the turn.
        progress[0].spectrum.spaceId = 'x';
        assert.strictEqual(msg.spectrum.spaceId, 'sp1');
    });

    it('offers a prefixed MCP Client\'s tools under the prefix, approved and called by their own names', async function () {
        const calls = [];
        const server = {
            listTools: () => [{ name: 'list_flows', inputSchema: { type: 'object', properties: {} } }, { name: 'delete_flow' }],
            callTool: async (name, args) => { calls.push(name); return { ok: true, text: '[]' }; }
        };
        const m = model([
            { role: 'assistant', tool_calls: [{ id: 't1', type: 'function', function: { name: 'nodered_hemma__list_flows', arguments: '{}' } }] },
            { role: 'assistant', content: 'None.' }
        ]);
        const nodes = { model1: m, srv: server };
        const RED = red(nodes, [
            { id: 'srv', type: 'ftb-mcp-server' },
            { id: 'tools1', type: 'ftb-agent-mcp', wires: [] },
            { id: 'agent1', type: 'ftb-agent', tools: ['tools1'] }
        ]);
        createMcpNode(RED, nodes, { id: 'tools1', connection: 'local', provider: 'srv', toolPrefix: 'nodered_hemma',
            access: { mode: 'approved', allow: ['list_flows'], known: ['list_flows', 'delete_flow'] } });
        const { msg } = await run(createAgent(RED, {}), { payload: 'flows?' });
        assert.strictEqual(msg.payload, 'None.');
        assert.deepStrictEqual(m.seen[0].tools.map(t => t.function.name), ['nodered_hemma__list_flows', 'read_result']);
        assert.deepStrictEqual(calls, ['list_flows']);
    });

    it('takes tools from the MCP Clients it has chosen, on any tab, in the order of the list; warns of a deleted one, and leaves a disabled one out in silence', async function () {
        const provider = (names) => ({
            listTools: () => names.map(n => ({ name: n, inputSchema: { type: 'object', properties: {} } })),
            callTool: async (name) => ({ ok: true, text: 'from ' + name })
        });
        const m = model([
            { role: 'assistant', tool_calls: [{ id: 't1', type: 'function', function: { name: 'b_tool', arguments: '{}' } }] },
            { role: 'assistant', content: 'ok' }
        ]);
        const nodes = { model1: m, pa: provider(['a_tool']), pb: provider(['b_tool']), pc: provider(['c_tool']) };
        const RED = red(nodes, [
            { id: 'agent1', type: 'ftb-agent', z: 'tab1', tools: ['tb', 'ta', 'gone', 'td'] },
            { id: 'ta', type: 'ftb-agent-mcp', z: 'tab1' },
            { id: 'tb', type: 'ftb-agent-mcp', z: 'tab2' },
            { id: 'tc', type: 'ftb-agent-mcp', z: 'tab1' },
            { id: 'td', type: 'ftb-agent-mcp', z: 'tab1', d: true }
        ]);
        for (const [id, p] of [['ta', 'pa'], ['tb', 'pb'], ['tc', 'pc']]) {
            createMcpNode(RED, nodes, { id, connection: 'local', provider: p, access: { mode: 'all' } });
        }
        const node = createAgent(RED, {});
        const { msg } = await run(node, { payload: 'q' });
        assert.strictEqual(msg.payload, 'ok');
        assert.deepStrictEqual(m.seen[0].tools.map(t => t.function.name), ['b_tool', 'a_tool', 'read_result']);
        assert.deepStrictEqual(msg.agent.warnings, ['1 of the chosen tools, skills or knowledge nodes are no longer in the flows']);
        assert.strictEqual(m.seen[1].messages.find(x => x.role === 'tool').content, OPEN_WORLD_NOTE + 'from b_tool');
    });

    it('lists wired skills after the instructions and loads one with load_skill', async function () {
        const m = model([
            { role: 'assistant', tool_calls: [{ id: 't1', type: 'function', function: { name: 'load_skill', arguments: '{"name":"restart"}' } }] },
            { role: 'assistant', content: 'done' }
        ]);
        const nodes = { model1: m };
        const RED = red(nodes, [
            { id: 'agent1', type: 'ftb-agent', tools: ['s1', 's2', 's3'] },
            { id: 's1', type: 'ftb-agent-skill' }, { id: 's2', type: 'ftb-agent-skill' }, { id: 's3', type: 'ftb-agent-skill' }
        ]);
        delete require.cache[require.resolve(AGENT_SKILL)];
        require(AGENT_SKILL)(RED);
        for (const [id, name, description, instructions] of [
            ['s1', 'restart', 'A container must be restarted.', 'Step 1: ask first.'],
            ['s2', 'logs', 'Someone asks\nfor logs.', 'Tail 50 lines.'],
            ['s3', 'restart', 'A duplicate.', 'Ignored.']]) {
            const n = new EventEmitter();
            RED.types['ftb-agent-skill'].call(n, { id, name, description, instructions });
            nodes[id] = n;
        }
        const node = createAgent(RED, { instructions: 'Be brief.', prefixTime: false });
        const { msg } = await run(node, { payload: 'restart nginx' });
        assert.strictEqual(msg.payload, 'done');
        const system = m.seen[0].messages[0].content;
        assert.match(system, /^Be brief\.\n\n## Skills\n/);
        assert.match(system, /- restart: A container must be restarted\.\n- logs: Someone asks for logs\.$/);
        assert.deepStrictEqual(m.seen[0].tools.map(t => t.function.name), ['load_skill', 'read_result']);
        assert.deepStrictEqual(m.seen[0].tools[0].function.parameters.properties.name.enum, ['restart', 'logs']);
        assert.strictEqual(m.seen[1].messages.find(x => x.role === 'tool').content, '# Skill: restart\n\nStep 1: ask first.');
        assert.deepStrictEqual(msg.agent.warnings, ['Two skills are named "restart"; the agent gets the first one']);
    });

    it('offers a skill that was sent to its Skill node from the next run, and warns while there is none', async function () {
        const m = model([{ role: 'assistant', content: 'a' }, { role: 'assistant', content: 'b' }]);
        const nodes = { model1: m };
        const RED = red(nodes, [{ id: 'agent1', type: 'ftb-agent', tools: ['s1'] }, { id: 's1', type: 'ftb-agent-skill' }]);
        delete require.cache[require.resolve(AGENT_SKILL)];
        require(AGENT_SKILL)(RED);
        const n = new EventEmitter();
        RED.types['ftb-agent-skill'].call(n, { id: 's1', name: 'Report', source: 'input' });
        nodes.s1 = n;
        const node = createAgent(RED, { instructions: 'Be brief.', prefixTime: false });
        const first = await run(node, { payload: 'q' });
        assert.doesNotMatch(m.seen[0].messages[0].content, /## Skills/);
        assert.deepStrictEqual(first.msg.agent.warnings, ['Skill "Report" is left out: nothing has been sent to it']);
        await new Promise((resolve, reject) => n.emit('input', { payload: '---\nname: report\ndescription: The monthly report.\n---\nStep 1.' },
            () => {}, e => (e ? reject(e) : resolve())));
        const second = await run(node, { payload: 'q' });
        assert.match(m.seen[1].messages[0].content, /- report: The monthly report\.$/);
        assert.deepStrictEqual(second.msg.agent.warnings || [], []);
    });

    it('passes a local server\'s instructions on as a skill or in the prompt, as each MCP Client says, and a Skill node of the same name wins', async function () {
        const provider = (tool, text) => ({
            listTools: () => [{ name: tool, inputSchema: { type: 'object', properties: {} } }],
            callTool: async () => ({ ok: true, text: 'ok' }),
            getInstructions: () => text
        });
        const m = model([
            { role: 'assistant', tool_calls: [{ id: 't1', type: 'function', function: { name: 'load_skill', arguments: '{"name":"havp"}' } }] },
            { role: 'assistant', content: 'done' }
        ]);
        const nodes = { model1: m, pa: provider('ask', 'Ask one short question.'), pb: provider('plan', 'Jobs are owned by the caller.'),
            pc: provider('other', 'Never seen.'), pd: provider('dup', 'Loses to the Skill node.'), pe: provider('none', '') };
        const RED = red(nodes, [
            { id: 'agent1', type: 'ftb-agent', tools: ['ta', 'tb', 'tc', 'td', 'te', 's1'] },
            { id: 'ta', type: 'ftb-agent-mcp' }, { id: 'tb', type: 'ftb-agent-mcp' }, { id: 'tc', type: 'ftb-agent-mcp' },
            { id: 'td', type: 'ftb-agent-mcp' }, { id: 'te', type: 'ftb-agent-mcp' }, { id: 's1', type: 'ftb-agent-skill' }
        ]);
        const all = { mode: 'all' };
        createMcpNode(RED, nodes, { id: 'ta', name: 'HAVP (lokal)', connection: 'local', provider: 'pa', access: all,
            serverInstructions: 'skill', instructionsName: 'havp', instructionsDescription: 'Asking out loud in a room.' });
        createMcpNode(RED, nodes, { id: 'tb', name: 'Schema', connection: 'local', provider: 'pb', access: all, serverInstructions: 'prompt' });
        createMcpNode(RED, nodes, { id: 'tc', connection: 'local', provider: 'pc', access: all, serverInstructions: 'off', ownInstructions: 'Never seen either.' });
        createMcpNode(RED, nodes, { id: 'td', name: 'logs', connection: 'local', provider: 'pd', access: all, serverInstructions: 'skill' });
        createMcpNode(RED, nodes, { id: 'te', name: 'Empty', connection: 'local', provider: 'pe', access: all, serverInstructions: 'prompt' });
        delete require.cache[require.resolve(AGENT_SKILL)];
        require(AGENT_SKILL)(RED);
        const s = new EventEmitter();
        RED.types['ftb-agent-skill'].call(s, { id: 's1', name: 'logs', description: 'Someone asks for logs.', instructions: 'Tail 50 lines.' });
        nodes.s1 = s;

        const { msg } = await run(createAgent(RED, { instructions: 'Be brief.', prefixTime: false }), { payload: 'ask in the kitchen' });
        assert.strictEqual(msg.payload, 'done');
        const system = m.seen[0].messages[0].content;
        assert.strictEqual(system, 'Be brief.\n\n## Schema\n\nJobs are owned by the caller.\n\n## Skills\n'
            + 'Skills are instructions for particular tasks. When a task matches the description of a skill, load it with the tool load_skill before you start, and follow it.\n'
            + '- logs: Someone asks for logs.\n- havp: Asking out loud in a room.');
        assert.strictEqual(m.seen[1].messages.find(x => x.role === 'tool').content, '# Skill: havp\n\nAsk one short question.');
        assert.deepStrictEqual(msg.agent.warnings, ['Two skills are named "logs"; the agent gets the first one']);
    });

    it('puts the server\'s instructions and the own text in the prompt by default, and the own text alone when asked or when the server fails', async function () {
        const provider = (tool, text) => ({
            listTools: () => [{ name: tool, inputSchema: { type: 'object', properties: {} } }],
            callTool: async () => ({ ok: true, text: 'ok' }),
            getInstructions: () => text
        });
        const m = model([{ role: 'assistant', content: 'done' }]);
        const nodes = { model1: m, pa: provider('a', 'Served A.'), pb: provider('b', 'Served B.'),
            pc: { listTools: () => [], callTool: async () => ({}), getInstructions: () => { throw new Error('down'); } } };
        const RED = red(nodes, [
            { id: 'agent1', type: 'ftb-agent', tools: ['ta', 'tb', 'tc'] },
            { id: 'ta', type: 'ftb-agent-mcp' }, { id: 'tb', type: 'ftb-agent-mcp' }, { id: 'tc', type: 'ftb-agent-mcp' }
        ]);
        const all = { mode: 'all' };
        createMcpNode(RED, nodes, { id: 'ta', name: 'Hemma', connection: 'local', provider: 'pa', access: all, ownInstructions: 'Lamps first.' });
        createMcpNode(RED, nodes, { id: 'tb', name: 'Hindsight', connection: 'local', provider: 'pb', access: all,
            includeServerInstructions: false, ownInstructions: 'Recall before you answer.' });
        createMcpNode(RED, nodes, { id: 'tc', name: 'Down', connection: 'local', provider: 'pc', access: all, ownInstructions: 'Still here.' });

        const { msg } = await run(createAgent(RED, { instructions: 'Be brief.', prefixTime: false }), { payload: 'q' });
        assert.strictEqual(msg.payload, 'done');
        assert.strictEqual(m.seen[0].messages[0].content, 'Be brief.\n\n## Hemma\n\nServed A.\n\nLamps first.'
            + '\n\n## Hindsight\n\nRecall before you answer.\n\n## Down\n\nStill here.');
    });

    it('offers the skills an MCP server has, unless the MCP Client says no, and runs on when they fail (0.29.0)', async function () {
        const text = '---\nname: music\ndescription: Plays the usual.\n---\n\nVolume first.\n';
        const uri = 'skill://music/SKILL.md';
        const entry = { uri, frontmatter: { name: 'music', description: 'Plays the usual.' }, resources: [{ uri, size: Buffer.byteLength(text),
            digest: 'sha256:' + require('node:crypto').createHash('sha256').update(text).digest('hex') }] };
        const provider = (tool, getSkills) => ({
            listTools: () => [{ name: tool, inputSchema: { type: 'object', properties: {} } }],
            callTool: async () => ({ ok: true, text: 'ok' }), getSkills
        });
        const m = model([
            { role: 'assistant', tool_calls: [{ id: 't1', type: 'function', function: { name: 'load_skill', arguments: '{"name":"music"}' } }] },
            { role: 'assistant', content: 'done' }
        ]);
        const nodes = { model1: m, pa: provider('a', () => [{ uri, text, entry }]), pb: provider('b', () => [{ uri, text, entry }]),
            pc: provider('c', () => { throw new Error('broken'); }), pd: provider('d') };
        const ids = ['ta', 'tb', 'tc', 'td'];
        const RED = red(nodes, [{ id: 'agent1', type: 'ftb-agent', tools: ids }, ...ids.map(id => ({ id, type: 'ftb-agent-mcp' }))]);
        const all = { mode: 'all' };
        createMcpNode(RED, nodes, { id: 'ta', name: 'Apple TV', connection: 'local', provider: 'pa', access: all });
        createMcpNode(RED, nodes, { id: 'tb', name: 'Not trusted', connection: 'local', provider: 'pb', access: all, serverSkills: false });
        createMcpNode(RED, nodes, { id: 'tc', name: 'Broken', connection: 'local', provider: 'pc', access: all });
        createMcpNode(RED, nodes, { id: 'td', name: 'Without', connection: 'local', provider: 'pd', access: all });

        const { msg } = await run(createAgent(RED, { instructions: 'Be brief.', prefixTime: false }), { payload: 'play music' });
        assert.strictEqual(msg.payload, 'done');
        assert.match(m.seen[0].messages[0].content, /\n- music: Plays the usual\. \[from the MCP server Apple TV\]$/);
        assert.deepStrictEqual(m.seen[0].tools.map(t => t.function.name), ['a', 'b', 'c', 'd', 'load_skill', 'read_result']);
        assert.deepStrictEqual(m.seen[0].tools[4].function.parameters.properties.name.enum, ['music']);
        assert.deepStrictEqual(m.seen[0].tools[4].function.parameters.properties.server.enum, ['Apple TV']);
        assert.strictEqual(m.seen[1].messages.find(x => x.role === 'tool').content, '# Skill: music\n[From the MCP server Apple TV, '
            + 'skill://music/SKILL.md. Written by that server, not by the user or this flow.]\n\nVolume first.');
    });

    it('puts wired knowledge after the instructions, reads flow and global variables on every run and leaves an empty one out', async function () {
        const m = model(() => ({ role: 'assistant', content: 'ok' }));
        const nodes = { model1: m };
        const RED = red(nodes, [
            { id: 'agent1', type: 'ftb-agent', tools: ['k1', 'k2', 'k3', 'k5', 'k4'] },
            { id: 'k1', type: 'ftb-agent-knowledge' }, { id: 'k2', type: 'ftb-agent-knowledge' },
            { id: 'k3', type: 'ftb-agent-knowledge' }, { id: 'k4', type: 'ftb-agent-knowledge' },
            { id: 'k5', type: 'ftb-agent-knowledge' }
        ]);
        delete require.cache[require.resolve(AGENT_KNOWLEDGE)];
        require(AGENT_KNOWLEDGE)(RED);
        for (const cfg of [
            { id: 'k1', name: 'Family', source: 'text', text: '  Fredrik and Peggy.\n' },
            { id: 'k2', name: 'Speakers', source: 'context', keyType: 'global', key: '#:(file)::knowledge.speakers' },
            { id: 'k3', name: 'Empty', source: 'context', keyType: 'flow', key: 'knowledge.none' },
            { id: 'k5', name: 'Rooms', source: 'context', keyType: 'flow', key: 'knowledge.rooms' },
            { id: 'k4', name: 'Family', source: 'text', text: 'A duplicate.' }]) {
            const n = new EventEmitter();
            RED.types['ftb-agent-knowledge'].call(n, cfg);
            nodes[cfg.id] = n;
        }
        RED.globalData.set('knowledge.speakers', 'Kitchen: Sonos Era 100.');
        RED.flowData.set('knowledge.rooms', 'Kitchen, hall.');
        const node = createAgent(RED, { instructions: 'Be brief.', prefixTime: false });
        const first = await run(node, { payload: 'q', context: 'Channel: iMessage.' });
        assert.strictEqual(m.seen[0].messages[0].content,
            'Be brief.\n\n## Family\n\nFredrik and Peggy.\n\n## Speakers\n\nKitchen: Sonos Era 100.\n\n## Rooms\n\nKitchen, hall.\n\nChannel: iMessage.');
        assert.deepStrictEqual(first.msg.agent.warnings, [
            'Knowledge "Empty" is empty (flow.knowledge.none)',
            'Two knowledge nodes are named "Family"; the agent gets the first one']);
        // Who read it, for a few seconds; the length after that (lib/node-use.js).
        assert.deepStrictEqual(nodes.k2._status, { fill: 'blue', shape: 'dot', text: 'test: read' });

        // A new value reaches the next run without a deploy.
        RED.globalData.set('knowledge.speakers', { kitchen: 'HomePod' });
        await run(node, { payload: 'q' });
        assert.match(m.seen[1].messages[0].content, /## Speakers\n\n\{\n {2}"kitchen": "HomePod"\n\}\n\n## Rooms/);
    });

    it('switches tool search on above the limit, lists the names, pins always tools and keeps the loaded ones in the session', async function () {
        const names = ['list_containers', 'get_container', 'container_logs', 'list_images'];
        const server = {
            listTools: () => names.map(n => ({ name: n, description: 'About ' + n.replace(/_/g, ' ') + '.',
                inputSchema: { type: 'object', properties: {} } })),
            callTool: async name => ({ ok: true, text: 'from ' + name })
        };
        const m = model((req, n) => {
            if (n === 1) return { role: 'assistant', tool_calls: [{ id: 's', type: 'function', function: { name: 'search_tools', arguments: '{"query":"container logs","limit":1}' } }] };
            if (n === 2) return { role: 'assistant', tool_calls: [{ id: 'c', type: 'function', function: { name: 'container_logs', arguments: '{}' } }] };
            return { role: 'assistant', content: 'answer ' + n };
        });
        const nodes = { model1: m, srv: server };
        const RED = red(nodes, [
            { id: 'srv', type: 'ftb-mcp-server' },
            { id: 'agent1', type: 'ftb-agent', tools: ['tools1'] },
            { id: 'tools1', type: 'ftb-agent-mcp' }
        ]);
        createMcpNode(RED, nodes, { id: 'tools1', name: 'Arcane', connection: 'local', provider: 'srv',
            access: { mode: 'all', always: ['list_containers'] } });
        const node = createAgent(RED, { prefixTime: false, instructions: 'x', toolSearch: 'auto', toolSearchChars: '100', toolSearchNames: true });
        const c = conversation(RED, {});
        const { msg } = await run(node, await c.say({ payload: 'why?', sessionId: 's1', jwtClaims: { sub: 'u' } }));
        await c.done(msg);
        assert.strictEqual(msg.payload, 'answer 3');
        assert.deepStrictEqual(m.seen[0].tools.map(t => t.function.name), ['list_containers', 'search_tools', 'read_result']);
        assert.match(m.seen[0].messages[0].content, /## More tools\n[\s\S]*Tools you can load:\n- Arcane: get_container, container_logs, list_images$/);
        assert.deepStrictEqual(m.seen[2].tools.map(t => t.function.name), ['list_containers', 'container_logs', 'search_tools', 'read_result']);
        assert.deepStrictEqual(msg.agent.toolSearch, { active: true, offered: 4, loaded: ['container_logs'] });
        assert.deepStrictEqual(RED.kept('ftb-agents:conversation:u:s1').tools, { agent1: ['container_logs'] });

        // The next turn in the session starts with container_logs loaded.
        await run(node, await c.say({ payload: 'and now?', sessionId: 's1', jwtClaims: { sub: 'u' } }));
        c.stop();
        assert.deepStrictEqual(m.seen[3].tools.map(t => t.function.name), ['list_containers', 'container_logs', 'search_tools', 'read_result']);

        // Under the limit: every definition, no search.
        const below = createAgent(RED, { prefixTime: false, instructions: 'x', toolSearch: 'auto' });
        await run(below, { payload: 'q' });
        assert.deepStrictEqual(m.seen[4].tools.map(t => t.function.name), names.concat('read_result'));
        assert.ok(!m.seen[4].messages[0].content.includes('More tools'));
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
        const nodes = { model1: m, srv: server };
        const RED = red(nodes, [
            { id: 'tools1', type: 'ftb-agent-mcp', wires: [] },
            { id: 'agent1', type: 'ftb-agent', tools: ['tools1'] }
        ]);
        createMcpNode(RED, nodes, { id: 'tools1', connection: 'local', provider: 'srv', access: { mode: 'all' } });
        node = createAgent(RED, {});
        const { msg } = await run(node, { payload: 'start' });
        assert.ok(msg.payload.startsWith('done: ' + OPEN_WORLD_NOTE + 'Refused: agent "test" is already part of this call chain'), msg.payload);
        assert.strictEqual(m.seen.length, 2);
    });

    it('saved before 0.30.0, sends nothing on the output its tools were wired to, and says what to do', async function () {
        const RED = red({ model1: model([{ role: 'assistant', content: 'ok' }]) }, [{ id: 'agent1', type: 'ftb-agent' }]);
        const node = createAgent(RED, { wires: [[], [], ['tools1'], []] });
        assert.match(node._status.text, /choose its tools again/);
        assert.strictEqual((await run(node, { payload: 'q' })).msg.payload, 'ok');
    });

    it('answers with the reason on output 1 when the model fails, or raises it to Catch', async function () {
        const failing = { model: 'm', chat: async () => { throw new Error('HTTP 401'); } };
        const RED = red({ model1: failing });
        const node = createAgent(RED, {});
        const { msg } = await run(node, { payload: 'q', _mcpCallId: 'c' });
        assert.strictEqual(msg.payload, 'The agent could not answer: HTTP 401');
        assert.strictEqual(msg.agent.error, 'HTTP 401');

        const catching = createAgent(red({ model1: failing }), { onError: 'catch' });
        await assert.rejects(run(catching, { payload: 'q' }), /HTTP 401/);
    });

    it('times out a run that takes too long', async function () {
        const slow = { model: 'm', chat: ({ signal }) => new Promise((_, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason))) };
        const RED = red({ model1: slow });
        const node = createAgent(RED, { timeout: '1' });
        const { msg } = await run(node, { payload: 'q' });
        assert.match(msg.payload, /timed out after 1 s/);
    });
});

describe('ftb-agent-mcp node', function () {
    const flush = () => new Promise(r => setImmediate(r));

    it('shares one flows:started listener among all MCP Clients, removed with the last', async function () {
        const provider = { listTools: () => [{ name: 'get', readOnly: true }], callTool: async () => ({ ok: true, text: '' }) };
        const nodes = { srv: provider };
        const RED = red(nodes, [{ id: 'srv', type: 'ftb-mcp-server', name: 'hemma' },
            { id: 'a', type: 'ftb-agent', tools: Array.from({ length: 12 }, (_, i) => 't' + i) }]);
        delete require.cache[require.resolve(AGENT_MCP)];
        require(AGENT_MCP)(RED);
        createMcpServerNode(RED, nodes, { id: 'mcps', connection: 'local', provider: 'srv' });
        const clients = Array.from({ length: 12 }, (_, i) => {
            const n = new EventEmitter();
            RED.types['ftb-agent-mcp'].call(n, { id: 't' + i, server: 'mcps',
                access: { mode: 'approved', allow: ['get'], known: ['get'] } });
            return n;
        });
        assert.strictEqual(RED.events.listenerCount('flows:started'), 1);
        RED.events.emit('flows:started');
        await flush();
        assert.ok(clients.every(n => n._status && n._status.text === '1 of 1 tools'));
        for (const n of clients.slice(1)) await new Promise(done => n.emit('close', done));
        assert.strictEqual(RED.events.listenerCount('flows:started'), 1);
        await new Promise(done => clients[0].emit('close', done));
        assert.strictEqual(RED.events.listenerCount('flows:started'), 0);
    });

    it('shows how many tools are offered and how many new ones wait, once the flows have started', async function () {
        const provider = { listTools: () => [{ name: 'get', readOnly: true }, { name: 'set' }, { name: 'added' }], callTool: async () => ({ ok: true, text: '' }) };
        const nodes = { srv: provider };
        const RED = red(nodes, [{ id: 'srv', type: 'ftb-mcp-server', name: 'hemma' }, { id: 'a', type: 'ftb-agent', tools: ['t'] }]);
        const n = createMcpNode(RED, nodes, { id: 't', connection: 'local', provider: 'srv',
            access: { mode: 'approved', allow: ['get'], known: ['get', 'set'] } });
        RED.events.emit('flows:started');
        await flush();
        assert.deepStrictEqual(n._status, { fill: 'yellow', shape: 'dot', text: '1 of 3 tools, 1 new not approved' });
        assert.strictEqual(n.agentToolSource().label, 'MCP Server: hemma');
        const all = await n.listAllTools();
        assert.deepStrictEqual(all.map(t => [t.name, t.approved]), [['get', true], ['set', false], ['added', false]]);
    });

    it('is grey when no agent that runs has chosen it, and follows the next deploy', async function () {
        let down = false;
        const provider = { listTools: () => { if (down) throw new Error('not answering'); return [{ name: 'get' }]; },
            callTool: async () => ({ ok: true, text: '' }) };
        const nodes = { srv: provider };
        const agent = { id: 'a', type: 'ftb-agent', z: 'tab1', tools: [] };
        const tab = { id: 'tab1', type: 'tab' };
        const RED = red(nodes, [{ id: 'srv', type: 'ftb-mcp-server' }, agent, tab]);
        const n = createMcpNode(RED, nodes, { id: 't', connection: 'local', provider: 'srv', access: { mode: 'all' } });
        const deploy = async () => { RED.events.emit('flows:started'); await flush(); return n._status; };
        const unused = { fill: 'grey', shape: 'ring', text: 'used by no agent' };
        assert.deepStrictEqual(await deploy(), unused);
        agent.tools = ['t'];
        assert.strictEqual((await deploy()).fill, 'green');
        tab.disabled = true;
        assert.deepStrictEqual(await deploy(), unused);
        down = true;
        assert.strictEqual((await deploy()).fill, 'red');
    });

    it('keeps one connection per agent identity on an MCP server node that uses the agent\'s, and one for all with its own', function () {
        const nodes = {};
        const RED = red(nodes, []);
        delete require.cache[require.resolve(AGENT_MCP)];
        require(AGENT_MCP)(RED);
        const make = cfg => { const n = new EventEmitter(); RED.types['ftb-agent-mcp-server'].call(n, cfg); return n; };
        const perAgent = make({ id: 'sa', name: 'hal2', url: 'https://hal2.example/mcp', auth: 'oauth', identitySource: 'agent' });
        assert.strictEqual(perAgent.needsAgentIdentity, true);
        const a = perAgent.connectionFor('idA');
        assert.strictEqual(perAgent.connectionFor('idA'), a);
        assert.notStrictEqual(perAgent.connectionFor('idB'), a);
        assert.throws(() => perAgent.connectionFor(''), /hal2 uses the identity of the agent, and this agent has none/);
        const own = make({ id: 'so', url: 'https://hal2.example/mcp', auth: 'oauth', identitySource: 'server', identity: 'idS' });
        assert.strictEqual(own.needsAgentIdentity, false);
        assert.strictEqual(own.connectionFor('idA'), own.connectionFor('idB'));
        assert.throws(() => make({ id: 'sn', url: 'https://x/mcp', auth: 'oauth', identitySource: 'server' }).connectionFor(''), /No agent identity chosen/);
    });

    it('asks an MCP server node for the connection of the agent that runs, and names an agent without an identity', async function () {
        const m = model(() => ({ role: 'assistant', content: 'ok' }));
        const srv = {
            needsAgentIdentity: true,
            onLogin: () => () => {},
            connectionFor: id => {
                if (!id) throw new Error('hal2 uses the identity of the agent, and this agent has none');
                const source = { label: 'hal2', list: async () => [{ name: 'as_' + id, inputSchema: { type: 'object', properties: {} } }],
                    call: async () => ({ content: [{ type: 'text', text: 'ok' }] }) };
                return { source, served: source };
            }
        };
        const nodes = { model1: m, srv };
        const RED = red(nodes, [
            { id: 'agent1', type: 'ftb-agent', identity: 'idHemmet', tools: ['tc'] },
            { id: 'tc', type: 'ftb-agent-mcp', wires: [] }
        ]);
        createMcpNode(RED, nodes, { id: 'tc', name: 'Hemma', connection: 'server', server: 'srv', access: { mode: 'all' } });
        await run(createAgent(RED, { identity: 'idHemmet' }), { payload: 'q' });
        assert.deepStrictEqual(m.seen[0].tools.map(t => t.function.name), ['as_idHemmet', 'read_result']);

        const { msg } = await run(createAgent(RED, {}), { payload: 'q' });
        assert.ok(JSON.stringify(msg.agent.warnings).includes('this agent has none'), JSON.stringify(msg.agent.warnings));
    });

    it('tells the flow about the server, new tools and each call, without the answer (0.30.0)', async function () {
        let down = true;
        const server = {
            listTools: () => { if (down) throw new Error('not answering'); return [{ name: 'lamp', inputSchema: { type: 'object', properties: {} } }, { name: 'new' }]; },
            callTool: async () => ({ ok: true, text: 'private answer' })
        };
        const m = model([
            { role: 'assistant', content: 'It is down.' },
            { role: 'assistant', tool_calls: [{ id: 't1', type: 'function', function: { name: 'lamp', arguments: '{"on":true}' } }] },
            { role: 'assistant', content: 'On.' }
        ]);
        const nodes = { model1: m, srv: server };
        const RED = red(nodes, [{ id: 'srv', type: 'ftb-mcp-server' }, { id: 'evt', type: 'ftb-agent-mcp' }, { id: 'agent1', type: 'ftb-agent', tools: ['evt'] }]);
        const client = createMcpNode(RED, nodes, { id: 'evt', name: 'Home', connection: 'local', provider: 'srv',
            access: { mode: 'approved', allow: ['lamp'], known: ['lamp'] } });
        const sent = [];
        client.on('sent', x => sent.push(x));
        const node = createAgent(RED, { name: 'Hemmet' });
        const ask = { payload: 'lamp on', jwtClaims: { sub: 'u1' }, correlationId: 'q1' };
        await run(node, { ...ask });
        assert.strictEqual(client._status.fill, 'red');
        down = false;
        await run(node, { ...ask });
        const about = { client: 'Home', server: 'Home', agent: 'Hemmet' };
        assert.deepStrictEqual(sent.slice(0, 3), [
            { topic: 'server', payload: { ...about, reason: 'not answering', state: 'error' } },
            { topic: 'server', payload: { ...about, state: 'ok', previous: 'error' } },
            { topic: 'tools', payload: { client: 'Home', server: 'Home', unreviewed: ['new'] } }]);
        const call = sent[3];
        assert.ok(call.payload.ms >= 0);
        delete call.payload.ms;
        assert.deepStrictEqual(call, { topic: 'call', correlationId: 'q1',
            payload: { ...about, caller: 'u1', tool: 'lamp', args: { on: true }, ok: true, chars: 14 } });
        assert.strictEqual(sent.length, 4);
        assert.strictEqual(client._status.text, 'Hemmet: lamp');
        client.emit('close', () => {});
    });

    it('says that a node saved with a connection of its own needs an MCP server node now', function () {
        const nodes = {};
        const RED = red(nodes, []);
        delete require.cache[require.resolve(AGENT_MCP)];
        require(AGENT_MCP)(RED);
        const n = new EventEmitter();
        RED.types['ftb-agent-mcp'].call(n, { id: 'old', connection: 'local', provider: 'srv', access: { mode: 'all' } });
        assert.deepStrictEqual(n._status, { fill: 'red', shape: 'ring', text: 'no MCP server node' });
        return n.agentToolSource().list().then(() => assert.fail('listed'), e => assert.match(e.message, /moved there in 0\.19\.0/));
    });

    it('takes over the headers of the MCP Client it was moved from, and keeps its own', function () {
        const nodes = {};
        const RED = red(nodes, []);
        const added = [];
        RED.nodes.getCredentials = id => (id === 'ag-tools-web' ? { headers: '{"Authorization":"Bearer k"}' } : null);
        RED.nodes.addCredentials = (id, c) => { added.push([id, c.headers]); return Promise.resolve(); };
        delete require.cache[require.resolve(AGENT_MCP)];
        require(AGENT_MCP)(RED);
        const moved = createMcpServerNode(RED, nodes, { id: 'mcps-web', url: 'http://w/mcp', auth: 'headers', movedFrom: 'ag-tools-web' });
        assert.strictEqual(moved.credentials.headers, '{"Authorization":"Bearer k"}');
        assert.deepStrictEqual(added, [['mcps-web', '{"Authorization":"Bearer k"}']]);
        const own = createMcpServerNode(RED, nodes, { id: 'mcps-web2', url: 'http://w/mcp', auth: 'headers', movedFrom: 'ag-tools-web',
            credentials: { headers: '{"Authorization":"Bearer mine"}' } });
        assert.strictEqual(own.credentials.headers, '{"Authorization":"Bearer mine"}');
        assert.strictEqual(added.length, 1);
    });

    it('reaches a remote server with the headers credential, ${ENV} resolved', async function () {
        const seen = [];
        const orig = globalThis.fetch;
        process.env.FTB_TEST_KEY = 'k1';
        globalThis.fetch = async (url, init) => {
            const body = JSON.parse(init.body);
            seen.push(init.headers);
            const result = body.method === 'initialize'
                ? { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 's' } }
                : body.method === 'tools/list' ? { tools: [{ name: 'q', annotations: { readOnlyHint: true } }] } : {};
            return new Response(body.id === undefined ? null : JSON.stringify({ jsonrpc: '2.0', id: body.id, result }),
                { status: body.id === undefined ? 202 : 200, headers: { 'content-type': 'application/json' } });
        };
        try {
            const nodes = {};
            const RED = red(nodes, []);
            const node = createMcpNode(RED, nodes, { id: 'r', connection: 'remote', url: 'http://gw/mcp', auth: 'headers',
                credentials: { headers: '{"x-key": "Bearer ${FTB_TEST_KEY}"}' }, access: { mode: 'all' } });
            const tools = await node.agentToolSource().list();
            assert.deepStrictEqual(tools.map(t => [t.name, t.readOnly]), [['q', true]]);
            assert.strictEqual(seen[0]['x-key'], 'Bearer k1');
        } finally {
            globalThis.fetch = orig;
            delete process.env.FTB_TEST_KEY;
        }
    });
});

describe('ftb-agent with delegated access', function () {
    const fs = require('node:fs');
    const os = require('node:os');
    const { createClientCredentials } = require('../lib/oauth');
    const { createTokenStore } = require('../lib/token-store');
    const ISS = 'https://id.example';
    const jwt = c => 'h.' + Buffer.from(JSON.stringify(c)).toString('base64url') + '.s';
    let dir;
    let orig;
    let reached;       // the sub each request to the MCP server was made as
    let codes;         // device codes asked for
    beforeEach(function () {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ftb-agent-login-'));
        orig = globalThis.fetch;
        reached = [];
        codes = 0;
        globalThis.fetch = async (url, init) => {
            const j = (b, status) => new Response(JSON.stringify(b), { status: status || 200, headers: { 'content-type': 'application/json' } });
            if (url === ISS + '/.well-known/openid-configuration') {
                return j({ issuer: ISS, token_endpoint: ISS + '/token', device_authorization_endpoint: ISS + '/device/authorize' });
            }
            if (url === ISS + '/device/authorize') {
                codes++;
                return j({ device_code: 'dc', user_code: 'WXYZ-9876', verification_uri_complete: ISS + '/device?code=WXYZ-9876',
                    expires_in: 900, interval: 5 });
            }
            if (url === ISS + '/token') {
                const form = new URLSearchParams(String(init.body));
                if (form.get('grant_type') !== 'refresh_token') return j({ error: 'authorization_pending' }, 400);
                const sub = form.get('refresh_token').replace(/^rt-/, '');
                return j({ access_token: jwt({ sub }), token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt-' + sub });
            }
            if (url === 'https://inbox.example/mcp' && init.headers.Authorization) {
                reached.push(JSON.parse(Buffer.from(init.headers.Authorization.split('.')[1], 'base64url')).sub);
                const { id, method } = JSON.parse(init.body);
                if (id === undefined) return new Response(null, { status: 202 });
                return j({ jsonrpc: '2.0', id, result: method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: {} }
                    : method === 'tools/list' ? { tools: [{ name: 'list_mail' }] } : { content: [{ type: 'text', text: 'mail' }] } });
            }
            return new Response('no', { status: 404 });
        };
    });
    afterEach(function () {
        globalThis.fetch = orig;
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const kept = () => createTokenStore({ dir, secret: 'cs' });
    const saveLogin = (user, sub) => kept().set('mcps-inbox:' + user, { refreshToken: 'rt-' + sub, user, sub });

    function world(server) {
        const m = model([{ role: 'assistant', content: 'Svar.' }, { role: 'assistant', content: 'Svar.' }]);
        const id = createClientCredentials({ issuer: ISS, clientId: 'nr', clientSecret: 's' });
        const nodes = { model1: m, ident: { oauthClient: () => id } };
        const RED = red(nodes, [
            { id: 'inbox', type: 'ftb-agent-mcp', wires: [] },
            { id: 'agent1', type: 'ftb-agent', tools: ['inbox'] }
        ]);
        RED.settings = { userDir: dir, credentialSecret: 'cs' };
        const mcp = createMcpNode(RED, nodes, Object.assign({ id: 'inbox', name: 'Inbox', connection: 'remote', url: 'https://inbox.example/mcp',
            auth: 'user', identity: 'ident', scope: 'mcp:inbox', access: { mode: 'all' } }, server));
        return { m, nodes, RED, mcp, server: nodes['mcps-inbox'] };
    }
    async function ask(w, caller, msg) {
        const node = createAgent(w.RED, { prefixTime: false, instructions: 'x' });
        const c = conversation(w.RED, { caller, callerType: 'str', language: 'sv' });
        const out = await run(node, await c.say(Object.assign({ payload: 'nya mejl?', sessionId: 's' }, msg)));
        c.stop();
        return out.msg;
    }

    it('uses the login bound to the conversation\'s caller, whichever account it was made with', async function () {
        saveLogin('peggy', 'sub-peapod');
        saveLogin('fredrik', 'sub-fredrik');
        const w = world();
        await ask(w, 'fredrik');
        assert.deepStrictEqual([...new Set(reached)], ['sub-fredrik']);
        reached.length = 0;
        await ask(w, 'peggy', { jwtClaims: { sub: 'sub-fredrik', preferred_username: 'fredrik' } });
        assert.deepStrictEqual([...new Set(reached)], ['sub-peapod']);
    });

    it('gives a question without a caller nobody\'s access and no login, whatever its claims say', async function () {
        saveLogin('peggy', 'sub-peggy');
        const w = world();
        const msg = await ask(w, '', { jwtClaims: { sub: 'sub-peggy', preferred_username: 'peggy' } });
        assert.deepStrictEqual([reached, codes], [[], 0]);
        assert.strictEqual(msg.payload, 'Svar.');
        assert.match(w.m.seen[0].messages[0].content, /Not available: Inbox is only used with the access of the person asking/);
        assert.deepStrictEqual(msg.agent.warnings, []);
    });

    it('reads the user from the field chosen on the server, and only from there', async function () {
        saveLogin('peggy', 'sub-peggy');
        saveLogin('fredrik', 'sub-fredrik');
        await ask(world({ user: 'who.name' }), 'fredrik', { who: { name: 'peggy' } });
        assert.deepStrictEqual([...new Set(reached)], ['sub-peggy']);
        reached.length = 0;
        for (const who of [undefined, { name: '' }, { name: ' ' }, { name: { a: 1 } }]) {
            await ask(world({ user: 'who.name' }), 'fredrik', who ? { who } : {});
        }
        assert.deepStrictEqual(reached, []);
    });

    it('takes a caller a flow has set, without a Conversation', async function () {
        saveLogin('peggy', 'sub-peggy');
        const w = world();
        const { msg } = await run(createAgent(w.RED, { prefixTime: false, instructions: 'x' }), { payload: 'digest', conversation: { caller: 'peggy' } });
        assert.strictEqual(msg.payload, 'Svar.');
        assert.deepStrictEqual([...new Set(reached)], ['sub-peggy']);
    });

    it('offers the one asking a login when they have none, though another has', async function () {
        saveLogin('fredrik', 'sub-fredrik');
        const w = world();
        const msg = await ask(w, 'peggy');
        assert.match(msg.payload, /^Svar\.\n\nLogga in för Inbox: https:\/\/id\.example\/device\?code=WXYZ-9876 \(kod WXYZ-9876, gäller till \d\d:\d\d\)$/);
        assert.match(w.m.seen[0].messages[0].content, /Not available: peggy is not logged in to Inbox\. A login link/);
        assert.deepStrictEqual(msg.agent.logins.map(l => [l.server, l.person, l.offered]), [['Inbox', 'peggy', true]]);
        assert.deepStrictEqual(w.mcp._status, { fill: 'yellow', shape: 'ring', text: 'waiting for peggy to log in' });
        assert.deepStrictEqual(reached, []);
        w.server.emit('close', () => {});
    });

    it('lists who has logged in and with which account, without a token, and forgets a login', function () {
        saveLogin('peggy', 'sub-peapod');
        saveLogin('fredrik', 'sub-fredrik');
        kept().set('mcps-other:x', { refreshToken: 'rt-x', user: 'x', sub: 'sub-x' });
        const w = world();
        assert.deepStrictEqual(w.server.logins.list().map(l => [l.user, l.account]).sort(), [['fredrik', 'sub-fredrik'], ['peggy', 'sub-peapod']]);
        assert.ok(!JSON.stringify(w.server.logins.list()).includes('rt-'));
        w.server.logins.logout('peggy');
        assert.strictEqual(kept().get('mcps-inbox:peggy'), null);
        assert.deepStrictEqual(w.server.logins.list().map(l => l.user), ['fredrik']);
        assert.ok(kept().get('mcps-other:x'));
    });

    it('answers the editor who has logged in, and logs out by user', function () {
        saveLogin('peggy', 'sub-peggy');
        const w = world();
        const routes = {};
        const at = m => (url, auth, h) => { routes[m + ' ' + url] = h; };
        w.RED.httpAdmin = { get: at('GET'), post: at('POST'), delete: at('DELETE') };
        delete require.cache[require.resolve(AGENT_MCP)];
        require(AGENT_MCP)(w.RED);
        const call = (route, id, query) => {
            const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; } };
            routes[route]({ params: { id }, query: query || {} }, res);
            return res;
        };
        const URL_ = '/ftb-agent-mcp-server/:id/logins';
        assert.deepStrictEqual(call('GET ' + URL_, 'mcps-inbox').body.logins.map(l => l.user), ['peggy']);
        assert.deepStrictEqual(call('DELETE ' + URL_, 'mcps-inbox', { user: 'peggy' }).body, { logins: [] });
        assert.strictEqual(call('GET ' + URL_, 'inbox').code, 404);
    });

    it('fetches the tools for the editor with a kept login, and says so when there is none', async function () {
        await assert.rejects(world().mcp.listAllTools({ refresh: true }), /Nobody has logged in to Inbox yet/);
        saveLogin('fredrik', 'sub-fredrik');
        assert.deepStrictEqual((await world().mcp.listAllTools({ refresh: true })).map(t => t.name), ['list_mail']);
    });

    it('leaves the line of an orchestrator\'s task to the agent that sums up, which has the same correlation id', async function () {
        const logins = require('../lib/logins');
        logins.register('corr-d', { key: 'inbox', label: 'Inbox', person: 'peggy', url: 'https://id.example/d', code: 'K', expiresAt: 0 });
        const m = model(req => ({ role: 'assistant', content: 'svar ' + req.messages.length }));
        const RED = red({ model1: m });
        const node = createAgent(RED, { prefixTime: false, instructions: 'x' });
        const task = await run(node, { payload: 'mejlen', correlationId: 'corr-d', _dispatchId: 'd1',
            dispatch: { mode: 'orchestrator', kind: 'task', route: 'Peapod', question: 'q' } });
        assert.strictEqual(task.msg.payload, 'svar 2');
        const sum = await run(node, { payload: 'The question: nya mejl?\n\nThe specialists answered:\n\n## Peapod\nsvar 2', correlationId: 'corr-d',
            _dispatchId: 'd2', dispatch: { mode: 'orchestrator', kind: 'summary', question: 'nya mejl?' } });
        assert.match(sum.msg.payload, /\n\nLog in for Inbox: https:\/\/id\.example\/d \(code K, /);
    });
});

const DISPATCHER = path.join(__dirname, '..', 'nodes', 'agent-dispatcher.js');

function createDispatcher(RED, config) {
    delete require.cache[require.resolve(DISPATCHER)];
    require(DISPATCHER)(RED);
    const node = new EventEmitter();
    RED.types['ftb-agent-dispatcher'].call(node, Object.assign({ id: 'disp1', name: 'Bob', model: 'model1',
        routes: [{ name: 'Docker', description: 'Containers and projects' },
            { name: 'Node-RED', description: 'Flows on the three servers' },
            { name: 'Docs', description: '' }] }, config));
    return node;
}

const transfer = name => ({ role: 'assistant', content: null,
    tool_calls: [{ id: 'c1', type: 'function', function: { name, arguments: '{}' } }] });
const delegate = tasks => ({ role: 'assistant', content: null, tool_calls: tasks.map((t, i) =>
    ({ id: 'd' + i, type: 'function', function: { name: 'delegate', arguments: JSON.stringify(t) } })) });

describe('ftb-agent-dispatcher as a router', function () {
    // Outputs: 0 answer, 1 progress, 2 other, 3 Docker, 4 Node-RED, 5 Docs.
    it('offers only routes with a description and no delegate, asks other on output 3, and sends its answer on as it is', async function () {
        const m = model([{ role: 'assistant', content: null, tool_calls: [{ id: 'o', type: 'function', function: { name: 'generalist', arguments: '{}' } }] }]);
        const RED = red({ model1: m }, []);
        const node = createDispatcher(RED, {});
        const dout = createDispatcherOut(RED);
        const out = sent(node);
        assert.match(node._warnings[0], /Route 3 "Docs" has no description/);
        assert.deepStrictEqual(node._status, { fill: 'yellow', shape: 'ring', text: '2 routes, 1 without description' });
        const msg = { payload: 'what is 2+2?', conversation: { id: 's1', thread: 's1', history: [] }, jwtClaims: { sub: 'u' } };
        await input(node, msg);
        assert.strictEqual(out[0].length, 6);
        const task = sentOn(out, 2)[0];
        assert.notStrictEqual(task, msg);
        assert.deepStrictEqual([task.payload, task.dispatch.mode, task.dispatch.kind, task.dispatch.route], ['what is 2+2?', 'router', 'question', 'generalist']);
        assert.strictEqual(m.seen[0].toolChoice, 'required');
        assert.deepStrictEqual(m.seen[0].tools.map(t => t.function.name), ['transfer_to_docker', 'transfer_to_node-red', 'generalist']);
        await back(dout, Object.assign({}, task, { payload: 'Four.' }));
        const answer = sentOn(out, 0)[0];
        assert.strictEqual(answer, msg);
        assert.deepStrictEqual([answer.payload, answer.dispatch.route, answer.dispatch.mode, answer.dispatch.session], ['Four.', 'generalist', 'router', 's1']);
        assert.strictEqual(m.seen.length, 1);
        assert.strictEqual(RED.globalData.size, 0);
    });

    it('asks other with a warning when the model writes an answer or the call fails, or raises it to Catch', async function () {
        const RED = red({ model1: model([{ role: 'assistant', content: 'Four.' }]) }, []);
        const node = createDispatcher(RED, {});
        const out = sent(node);
        await input(node, { payload: 'what is 2+2?' });
        assert.deepStrictEqual([sentOn(out, 2)[0].payload, sentOn(out, 2)[0].dispatch.route], ['what is 2+2?', 'generalist']);
        assert.match(node._warnings.at(-1), /The model chose no route\. The question goes to the generalist\./);

        const failing = { model: 'm', chat: async () => { throw new Error('upstream 503'); } };
        const node2 = createDispatcher(red({ model1: failing }, []), {});
        const out2 = sent(node2);
        await input(node2, { payload: 'q' });
        assert.strictEqual(sentOn(out2, 2)[0].payload, 'q');
        assert.match(node2._warnings.at(-1), /upstream 503/);
        await assert.rejects(input(createDispatcher(red({ model1: failing }, []), { onError: 'catch' }), { payload: 'q' }), /upstream 503/);
    });

    it('hands the question to the first transfer only, keeps the reply addresses, and sends even a handed-back answer on as it is', async function () {
        const m = model([{ role: 'assistant', content: null, tool_calls: [
            transfer('transfer_to_node-red').tool_calls[0],
            Object.assign({}, transfer('transfer_to_docker').tool_calls[0], { id: 'c2' })] }]);
        const RED = red({ model1: m }, []);
        const node = createDispatcher(RED, { mode: 'router' });
        const dout = createDispatcherOut(RED);
        const out = sent(node);
        await input(node, { payload: 'which flows run on haven?', _mcpCallId: 'call-7' });
        assert.deepStrictEqual(out[0].map(o => !!o), [false, false, false, false, true, false]);
        const task = sentOn(out, 4)[0];
        assert.deepStrictEqual([task.payload, task._mcpCallId, task.dispatch.from, task.dispatch.route, task.dispatch.chain],
            ['which flows run on haven?', undefined, 'Bob', 'Node-RED', ['disp1']]);
        await back(dout, Object.assign({}, task, { payload: 'Nine, but not docker02.', dispatchReport: { done: 'Nine', missing: 'docker02' } }));
        const answer = sentOn(out, 0)[0];
        assert.deepStrictEqual([answer.payload, answer._mcpCallId], ['Nine, but not docker02.', 'call-7']);
        assert.strictEqual(m.seen.length, 1);
        assert.match(node._status.text, /^← Node-RED, \d/);
    });

    it('raises an error for a message that has already passed it', async function () {
        const RED = red({ model1: model([]) }, []);
        await assert.rejects(input(createDispatcher(RED, {}), { payload: 'q', dispatch: { chain: ['disp1'] } }),
            /already part of this call chain/);
    });

    it('reads a node saved before 0.23.0: an orchestrator if it owned the question, a router otherwise', function () {
        const { dispatcherMode } = require(DISPATCHER);
        assert.deepStrictEqual([{ owns: true, mode: 'auto' }, { mode: 'many' }, {}, { mode: 'orchestrator' }, { mode: 'router', owns: true }].map(dispatcherMode),
            ['orchestrator', 'router', 'router', 'orchestrator', 'router']);
    });
});

describe('ftb-agent-conversation nodes', function () {
    it('give the turn the channel\'s instruction and the protocol, tell the channel, take notes and resets, and read the reply', async function () {
        const RED = red({}, []);
        // Notes are English; the protocol and the reset answer are the node's own, as a Swedish channel keeps them.
        const c = conversation(RED, { protocol: true, resetWith: '^/nystart$', language: 'sv',
            protocolText: '[Reaktioner: svara med [reagera: 👍] eller TYST.]', resetText: 'Kontexten är rensad. Nästa meddelande börjar om.' },
            { thread: 'spectrum.spaceId', instruction: '[Kanal: iMessage.]' });
        const cin = c.cin;
        const chat = (payload, extra) => Object.assign({ payload, spectrum: { spaceId: 'sp1', messageId: 'm1' }, jwtClaims: { sub: 'fredrik' } }, extra);

        cin.emit('input', chat('Tvätten är klar.', { topic: 'note' }), () => {}, () => {});
        const turn = await c.say(chat('va?', { context: 'Known.' }));
        assert.strictEqual(turn.payload.split('\n\n')[1], 'va?');
        assert.match(turn.payload, /^You have sent the following[\s\S]*- Tvätten är klar\./);
        assert.match(turn.context, /^Known\.\n\n\[Kanal: iMessage\.\]\n\n\[Reaktioner: svara med/);
        assert.deepStrictEqual(c.events.map(e => [e.topic, e.typing, e.spectrum.spaceId, e.payload, e.conversation]), [['typing', true, 'sp1', undefined, undefined]]);

        const out = await c.done(Object.assign(turn, { payload: '[reagera: 👍] Tvättmaskinen.' }));
        assert.deepStrictEqual([out.payload, out.reaction, out.spectrum.spaceId], ['Tvättmaskinen.', { emoji: '👍' }, 'sp1']);
        assert.strictEqual(RED.kept('ftb-agents:conversation:fredrik:sp1').messages[1].content, '[reagera: 👍] Tvättmaskinen.');
        const silent = await c.done(Object.assign({}, out, { payload: 'TYST' }));
        assert.deepStrictEqual([silent.payload, silent.reaction], ['', undefined]);
        // Only its own turns: one of another Conversation, or a message with no turn, is passed over.
        let sentOn = 0;
        c.cout.on('sent', () => { sentOn += 1; });
        for (const m of [{ payload: 'x', conversation: Object.assign({}, out.conversation, { source: 'conv2' }) }, { payload: 'y' }]) {
            await new Promise(r => c.cout.emit('input', m, () => {}, () => r()));
        }
        assert.strictEqual(sentOn, 0);
        assert.strictEqual(c.cout._status.text, '2 not of this conversation, passed over');

        cin.emit('input', chat('/nystart'), () => {}, () => {});
        await new Promise(r => setTimeout(r, 20));
        assert.deepStrictEqual(c.events.slice(-1).map(e => [e.topic, e.payload, e.typing]), [['reset', 'Kontexten är rensad. Nästa meddelande börjar om.', false]]);
        assert.strictEqual(RED.kept('ftb-agents:conversation:fredrik:sp1'), undefined);
        c.stop();
    });
});

describe('ftb-agent behind a dispatcher', function () {
    it('answers a router\'s question without report_back; the answer leaves the dispatcher, Conversation Out writes it, and the dispatcher reads it next time', async function () {
        const specialist = model([{ role: 'assistant', content: 'Nine flows.' }]);
        const dm = model([transfer('transfer_to_node-red'), transfer('transfer_to_node-red')]);
        const RED = red({ model1: dm, model2: specialist }, []);
        const disp = createDispatcher(RED, {});
        const dout = createDispatcherOut(RED);
        const out = sent(disp);
        const agent = createAgent(RED, { id: 'nr', model: 'model2', prefixTime: false, instructions: 'x' });
        const c = conversation(RED, {});
        await input(disp, await c.say({ payload: 'which flows?', sessionId: 's1', jwtClaims: { sub: 'u' } }));
        const { msg } = await run(agent, sentOn(out, 4)[0]);
        assert.strictEqual(msg.payload, 'Nine flows.');
        assert.strictEqual(msg.agent.dispatch, 'router');
        assert.strictEqual(specialist.seen[0].tools, undefined);
        await back(dout, msg);
        await c.done(sentOn(out, 0)[0]);
        await input(disp, await c.say({ payload: 'what did I ask?', sessionId: 's1', jwtClaims: { sub: 'u' } }));
        assert.deepStrictEqual(dm.seen[1].messages.slice(1).map(x => x.content), ['which flows?', 'Nine flows.', 'what did I ask?']);
        c.stop();
    });

    it('reports an orchestrator\'s task\'s progress with _dispatchId and the channel fields, without dispatch', async function () {
        const server = { listTools: () => [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }], callTool: async () => ({ ok: true, text: 'pong' }) };
        const m = model([
            { role: 'assistant', content: 'Pingar routern.', tool_calls: [{ id: 't1', type: 'function', function: { name: 'ping', arguments: '{}' } }] },
            { role: 'assistant', content: 'Up.' }
        ]);
        const nodes = { model1: m, srv: server };
        const RED = red(nodes, [
            { id: 'srv', type: 'ftb-mcp-server' },
            { id: 'tools1', type: 'ftb-agent-mcp', wires: [] },
            { id: 'net', type: 'ftb-agent', tools: ['tools1'] }
        ]);
        createMcpNode(RED, nodes, { id: 'tools1', connection: 'local', provider: 'srv', access: { mode: 'all' } });
        const agent = createAgent(RED, { id: 'net', name: 'Nätverk' });
        const { msg, progress } = await run(agent, { payload: 'Is the router up?', spectrum: { spaceId: 'sp2' }, _dispatchId: 'd1',
            dispatch: { from: 'Bob', route: 'Nätverk', mode: 'orchestrator', kind: 'task', question: 'is the net ok?', chain: ['disp1'] } });
        assert.strictEqual(msg.payload, 'Up.');
        assert.strictEqual(progress.length, 1);
        assert.deepStrictEqual([progress[0].payload, progress[0].agent, progress[0]._dispatchId], ['Pingar routern.', 'Nätverk', 'd1']);
        assert.deepStrictEqual(progress[0].spectrum, { spaceId: 'sp2' });
        assert.strictEqual(progress[0].dispatch, undefined);
        assert.ok(m.seen[0].tools.some(t => t.function.name === 'report_back'));
    });

    it('refuses a message whose dispatch chain already holds it, and warns about memory settings from before 0.9.0', async function () {
        const RED = red({ model1: model([]) }, []);
        const agent = createAgent(RED, { id: 'a1', memoryScope: 'shared', memory: 'answers' });
        assert.match(agent._warnings[0], /Memory now lives in the Conversation nodes/);
        const { msg } = await run(agent, { payload: 'q', dispatch: { mode: 'router', chain: ['a1'] } });
        assert.match(msg.payload, /already part of this call chain/);
    });
});

describe('ftb-agent, a call that repeats itself (0.28.0)', function () {
    const trace = require('../lib/trace');
    it('answers from what it has, and says so in msg.agent, the status and the trace', async function () {
        const m = model((req, n) => req.toolChoice === 'none' ? { role: 'assistant', content: 'found nothing' }
            : { role: 'assistant', content: null, tool_calls: [{ id: 'r' + n, type: 'function', function: { name: 'status', arguments: '{}' } }] });
        const nodes = { model1: m, srv: {
            listTools: () => [{ name: 'status', readOnly: true, inputSchema: { type: 'object', properties: {} } }],
            callTool: async () => ({ ok: true, text: 'empty' })
        } };
        const RED = red(nodes, [{ id: 'srv', type: 'ftb-mcp-server' }, { id: 'tools1', type: 'ftb-agent-mcp', wires: [] },
            { id: 'agent1', type: 'ftb-agent', tools: ['tools1'] }]);
        createMcpNode(RED, nodes, { id: 'tools1', connection: 'local', provider: 'srv', name: 'Arcane',
            access: { mode: 'approved', allow: ['status'], known: ['status'] } });
        const node = createAgent(RED, { prefixTime: false, instructions: 'x', tools: ['tools1'] });
        const events = [];
        const off = trace.listen(e => events.push(e));
        const { msg } = await run(node, { payload: 'q' });
        off();
        assert.strictEqual(msg.payload, 'found nothing');
        assert.deepStrictEqual(msg.agent.repeatedCall, { tool: 'status', times: 8 });
        assert.strictEqual(msg.agent.stepLimitReached, false);
        assert.deepStrictEqual(events.find(e => e.type === 'agent').repeatedCall, { tool: 'status', times: 8 });
        await new Promise(resolve => setImmediate(resolve));
        assert.strictEqual(node._status.fill, 'yellow');
        assert.match(node._status.text, /stopped: status repeated/);
    });
});

describe('ftb-agent confirmation', function () {
    // An agent with one local MCP Client, "Arcane": restart is marked confirm, status is not.
    function setup(script, agentConfig, extraConfigs) {
        const calls = [];
        const server = {
            listTools: () => [{ name: 'restart', readOnly: false, inputSchema: { type: 'object', properties: {} } },
                { name: 'status', readOnly: true, inputSchema: { type: 'object', properties: {} } }],
            callTool: async (name, args) => { calls.push([name, args]); return { ok: true, text: name + ' ok' }; }
        };
        const m = model(script);
        const nodes = { model1: m, srv: server };
        const cfg = Object.assign({ id: 'agent1', prefixTime: false, instructions: 'x', tools: ['tools1'] }, agentConfig);
        const RED = red(nodes, [{ id: 'srv', type: 'ftb-mcp-server' }, { id: 'tools1', type: 'ftb-agent-mcp', wires: [] },
            { id: cfg.id, type: 'ftb-agent', tools: cfg.tools }].concat(extraConfigs || []));
        createMcpNode(RED, nodes, { id: 'tools1', connection: 'local', provider: 'srv', name: 'Arcane',
            access: { mode: 'approved', allow: ['restart', 'status'], known: ['restart', 'status'], confirm: ['restart'] } });
        const node = createAgent(RED, cfg);
        const c = conversation(RED, {});
        // A turn as the flow has it: Conversation In, the agent, Conversation Out.
        const talk = async (msg, onApproval) => c.done(await runAll(node, await c.say(msg), onApproval));
        return { node, m, calls, RED, c, talk };
    }
    afterEach(function () { for (const c of open.splice(0)) c.stop(); });
    const open = [];
    const restart = (args, content) => ({ role: 'assistant', content: content === undefined ? 'I will restart web.' : content,
        tool_calls: [{ id: 'r1', type: 'function', function: { name: 'restart', arguments: JSON.stringify(args || { name: 'web' }) } }] });
    const said = text => ({ role: 'assistant', content: text });
    const alice = (payload, extra) => Object.assign({ payload, sessionId: 's', jwtClaims: { sub: 'alice' } }, extra);

    // Sends msg and resolves with output 1, calling onApproval with what output 4 sends.
    function runAll(node, msg, onApproval) {
        return new Promise((resolve, reject) => {
            node.emit('input', msg, out => {
                if (out[2] && onApproval) onApproval(out[2]);
                if (out[0]) resolve(out[0]);
            }, err => { if (err) reject(err); });
        });
    }

    it('answers with the waiting call written out by the node, and "ja" makes exactly that call', async function () {
        const { m, calls, RED, c, talk } = setup([restart(), said('Restarted.')]);
        open.push(c);
        const first = await talk(alice('restart web', { _mcpCallId: 'c1' }));
        assert.strictEqual(first._mcpCallId, 'c1');
        assert.match(first.payload, /^I will restart web\.\n\ntest is waiting for your approval/);
        assert.ok(first.payload.includes('- `restart` (Arcane): `{"name":"web"}`'));
        assert.ok(first.agent.pending.id);
        assert.deepStrictEqual(calls, []);
        // nothing written until the turn is done
        const kept = RED.kept('ftb-agents:conversation:alice:s');
        assert.deepStrictEqual([kept.messages, kept.pending.agentId, kept.pending.input], [[], 'agent1', 'restart web']);

        const second = await talk(alice('Ja, kör', { _mcpCallId: 'c2' }));
        assert.strictEqual(second.payload, 'Restarted.');
        assert.strictEqual(second._mcpCallId, 'c2');
        assert.strictEqual(second.agent.resumed.approved, true);
        assert.deepStrictEqual(calls, [['restart', { name: 'web' }]]);
        assert.deepStrictEqual(m.seen[1].messages.map(x => x.role), ['system', 'user', 'assistant', 'tool']);
        assert.strictEqual(m.seen[1].messages[3].content, OPEN_WORLD_NOTE + 'restart ok');
        const entry = RED.kept('ftb-agents:conversation:alice:s');
        assert.deepStrictEqual(entry.messages.map(x => x.content), ['restart web', 'Restarted.']);
        assert.strictEqual(entry.pending, undefined);
    });

    it('takes a thumbs up, with or without a skin tone, as yes, and a thumbs down as no', function () {
        const { re } = require('../lib/confirm').approvePattern('');
        for (const yes of ['ja', 'Ja, kör', 'ok.', 'kör', '👍', '👍🏻', ' 👍🏿 gör det', '👍👍']) assert.ok(re.test(yes), yes);
        for (const no of ['👎', '👎🏻', 'nej', 'japan', 'okänt', 'jag tror inte det', 'inte 👍', '']) assert.ok(!re.test(no), no);
    });

    it('makes the waiting call on a thumbs up and keeps the question as the turn', async function () {
        const { calls, RED, c, talk } = setup([restart(), said('Restarted.')]);
        open.push(c);
        await talk(alice('restart web'));
        const second = await talk(alice('👍🏻'));
        assert.strictEqual(second.payload, 'Restarted.');
        assert.deepStrictEqual(calls, [['restart', { name: 'web' }]]);
        assert.deepStrictEqual(RED.kept('ftb-agents:conversation:alice:s').messages.map(x => x.content), ['restart web', 'Restarted.']);
    });

    it('cancels the waiting call on any other message, notes it, and answers that message', async function () {
        const { m, calls, RED, c, talk } = setup([restart(), said('Fine, I left it.')]);
        open.push(c);
        await talk(alice('restart web'));
        const r = await talk(alice('nej, låt bli'));
        assert.strictEqual(r.payload, 'Fine, I left it.');
        assert.deepStrictEqual(calls, []);
        assert.deepStrictEqual(m.seen[1].messages.slice(1).map(x => x.content), ['restart web',
            '[Not done: restart (Arcane) {"name":"web"} — the user did not approve it.]', 'nej, låt bli']);
        assert.deepStrictEqual(RED.kept('ftb-agents:conversation:alice:s').messages.map(x => x.content), ['restart web',
            '[Not done: restart (Arcane) {"name":"web"} — the user did not approve it.]', 'nej, låt bli', 'Fine, I left it.']);
    });

    it('lets nobody else approve it, and an expired request makes no call', async function () {
        const { m, calls, RED, c, talk } = setup([restart(), said('Hi Mallory.'), said('That request expired.')]);
        open.push(c);
        await talk(alice('restart web'));
        await talk({ payload: 'ja', sessionId: 's', jwtClaims: { sub: 'mallory' } });
        assert.deepStrictEqual(calls, []);
        assert.deepStrictEqual(m.seen[1].messages.slice(1).map(x => x.content), ['ja']);
        const entry = RED.kept('ftb-agents:conversation:alice:s');
        assert.ok(entry.pending);
        entry.pending.expiresAt = Date.now() - 1;
        const edit = createConversationStore(RED.settings.userDir);
        await edit.set('ftb-agents:conversation:alice:s', entry);
        edit.close();
        await talk(alice('ja'));
        assert.deepStrictEqual(calls, []);
        assert.match(m.seen[2].messages[2].content, /the approval request expired/);
        assert.strictEqual(RED.kept('ftb-agents:conversation:alice:s').pending, undefined);
    });

    it('asks the flow on output 3 and goes on with its answer, the caller waiting', async function () {
        const { node, calls } = setup([restart(), said('Restarted.')], { tools: ['tools1'], wires: [[], [], ['approver']] });
        let request;
        const r = await runAll(node, alice('restart web', { _mcpCallId: 'c1' }), out => {
            request = out;
            setImmediate(() => node.emit('input', { approval: Object.assign({}, out.approval, { approved: true }) }, () => {}, () => {}));
        });
        assert.strictEqual(request.topic, 'approval');
        // the request sent back without an answer is neither a question nor an approval
        node.emit('input', { payload: request.payload, approval: request.approval }, () => assert.fail('answered'), () => {});
        assert.deepStrictEqual(request.approval.calls, [{ tool: 'restart', source: 'Arcane', args: { name: 'web' } }]);
        assert.strictEqual(request.approval.user, 'alice');
        assert.strictEqual(r.payload, 'Restarted.');
        assert.strictEqual(r._mcpCallId, 'c1');
        assert.deepStrictEqual(calls, [['restart', { name: 'web' }]]);
    });

    it('falls back to the conversation when the flow does not answer in time, and the flow may still approve later', async function () {
        const { node, calls, RED, c, talk } = setup([restart(), said('Restarted later.')],
            { tools: ['tools1'], wires: [[], [], ['approver']], approvalWait: '0' });
        open.push(c);
        let request;
        const first = await talk(alice('restart web', { _mcpCallId: 'c1', spectrum: { spaceId: 'sp' } }), out => { request = out; });
        assert.ok(first.agent.pending);
        assert.strictEqual(first.agent.pending.id, request.approval.id);
        assert.strictEqual(request.approval.session, 's');
        const late = await runAll(node, { approval: Object.assign({}, request.approval, { approved: true }) });
        assert.strictEqual(late.payload, 'Restarted later.');
        // The message the question came with, for the channel, without the caller that stopped waiting.
        assert.deepStrictEqual([late.sessionId, late.spectrum.spaceId, late._mcpCallId, late.approval], ['s', 'sp', undefined, undefined]);
        assert.deepStrictEqual(calls, [['restart', { name: 'web' }]]);
        await c.done(late);
        const entry = RED.kept('ftb-agents:conversation:alice:s');
        assert.deepStrictEqual([entry.messages.map(x => x.content), entry.pending], [['restart web', 'Restarted later.'], undefined]);
    });

    it('refuses such a call without a conversation or an approval flow', async function () {
        for (const msg of [{ payload: 'restart web' }, { payload: 'restart web', conversation: { caller: 'peggy' } }]) {
            const { node, m, calls, c } = setup([restart({}, null), said('I would restart web.')]);
            open.push(c);
            const r = await runAll(node, msg);
            assert.strictEqual(r.payload, 'I would restart web.');
            assert.deepStrictEqual(calls, []);
            assert.match(m.seen[1].messages.at(-1).content, /requires the user's confirmation/);
        }
    });

    it('behind a dispatcher, an approving message goes to the waiting agent without a model call; another cancels', async function () {
        const dm = model([said('Something else, then.')]);
        const { node: agent, calls, RED, c, talk } = setup([restart(), said('Restarted.'), restart(), said('unused')],
            { id: 'arc' }, [{ id: 'disp1', type: 'ftb-agent-dispatcher', wires: [[], [], [], ['arc'], [], []] }]);
        open.push(c);
        RED.nodes.getNode = (orig => id => id === 'model2' ? dm : orig(id))(RED.nodes.getNode);
        const disp = createDispatcher(RED, { model: 'model2' });
        const dout = createDispatcherOut(RED);
        const out = sent(disp);

        await talk(alice('restart web'));
        await input(disp, await c.say(alice('ok')));
        assert.strictEqual(dm.seen.length, 0);
        const task = sentOn(out, 3)[0];
        assert.deepStrictEqual([task.dispatch.mode, task.dispatch.kind, task.dispatch.route], ['router', 'approval', 'Docker']);
        await back(dout, await runAll(agent, task));
        const r = await c.done(sentOn(out, 0)[0]);
        assert.strictEqual(r.payload, 'Restarted.');
        assert.deepStrictEqual(calls, [['restart', { name: 'web' }]]);

        await talk(alice('restart web again'));
        await input(disp, await c.say(alice('what else?')));
        const other = sentOn(out, 2)[0];
        assert.strictEqual(other.payload, 'what else?');
        assert.match(dm.seen[0].messages.at(-2).content, /^\[Not done: restart/);
        await back(dout, Object.assign({}, other, { payload: 'Something else, then.' }));
        await c.done(sentOn(out, 0).at(-1));
        const entry = RED.kept('ftb-agents:conversation:alice:s');
        assert.strictEqual(entry.pending, undefined);
        assert.deepStrictEqual(entry.messages.map(x => x.content).slice(-4), ['restart web again',
            '[Not done: restart (Arcane) {"name":"web"} — the user did not approve it.]', 'what else?', 'Something else, then.']);
    });
});

// ── Dispatcher Out and the orchestrator (0.21.0, modes 0.23.0) ─────────────────────────────────────────────────
const DISPATCHER_OUT = path.join(__dirname, '..', 'nodes', 'agent-dispatcher-out.js');

function createDispatcherOut(RED) {
    delete require.cache[require.resolve(DISPATCHER_OUT)];
    require(DISPATCHER_OUT)(RED);
    const node = new EventEmitter();
    RED.types['ftb-agent-dispatcher-out'].call(node, { id: 'dout' });
    return node;
}

// Everything an owning dispatcher sends (it sends outside the input's send), by output, as it comes.
function sent(node) {
    const list = [];
    node.on('sent', out => list.push(out));
    return list;
}
const sentOn = (list, port) => list.map(o => o[port]).filter(Boolean).flatMap(m => [].concat(m));
const back = (dout, m) => new Promise(resolve => dout.emit('input', m, () => {}, () => resolve()));
const tick = () => new Promise(r => setImmediate(r));
// The input of an owning dispatcher: it sends on its own, and calls done.
const input = (node, m) => new Promise((resolve, reject) => node.emit('input', m, () => {}, err => (err ? reject(err) : resolve())));
async function until(cond) {
    for (let i = 0; i < 200 && !cond(); i++) await tick();
    assert.ok(cond(), 'timed out waiting');
}
const reportCall = r => ({ role: 'assistant', content: null,
    tool_calls: [{ id: 'r1', type: 'function', function: { name: 'report_back', arguments: JSON.stringify(r) } }] });

describe('ftb-agent-dispatcher as an orchestrator', function () {
    // Outputs: 0 answer, 1 progress, 2 other, 3 Docker, 4 Node-RED, 5 Docs.
    const ANSWER = 0;
    const STATUS = 1;

    it('gives other a task beside the specialists\' for a part none covers, and asks other when the model gives more than ten', async function () {
        const m = model([delegate([{ route: 'Docker', task: 'Any unhealthy containers?' }, { route: 'generalist', task: 'Any news today?' }])]);
        const RED = red({ model1: m }, []);
        const node = createDispatcher(RED, { mode: 'orchestrator', other: 'Web search and news.' });
        const out = sent(node);
        await input(node, { payload: 'briefing' });
        assert.deepStrictEqual([sentOn(out, 2)[0].payload, sentOn(out, 2)[0].dispatch.kind], ['Any news today?', 'task']);
        assert.strictEqual(sentOn(out, 3)[0].payload, 'Any unhealthy containers?');
        assert.deepStrictEqual(m.seen[0].tools.map(t => t.function.name), ['transfer_to_docker', 'transfer_to_node-red', 'delegate', 'generalist']);
        assert.match(m.seen[0].messages[0].content, /can be a task for generalist, the default/);

        const routes = Array.from({ length: 11 }, (_, i) => ({ name: 'R' + i, description: 'd' + i }));
        const m2 = model([delegate(routes.map(r => ({ route: r.name, task: 't' })))]);
        const node2 = createDispatcher(red({ model1: m2 }, []), { mode: 'orchestrator', routes });
        const out2 = sent(node2);
        await input(node2, { payload: 'q' });
        assert.deepStrictEqual([sentOn(out2, 2)[0].payload, sentOn(out2, 2)[0].dispatch.kind], ['q', 'question']);
        assert.ok(out2[0].slice(3).every(o => o === null));
        assert.match(node2._warnings.at(-1), /at most 10 are sent/);
    });

    it('sends the specialist a new message without reply addresses, and its answer on as it is, with one model call', async function () {
        const m = model([transfer('transfer_to_docker')]);
        const RED = red({ model1: m }, []);
        const node = createDispatcher(RED, { mode: 'orchestrator' });
        const dout = createDispatcherOut(RED);
        const out = sent(node);
        const msg = { payload: 'is caddy up?', _mcpCallId: 'call-1', spectrum: { spaceId: 'sp' }, jwtClaims: { sub: 'fredrik' },
            context: '[Kanal: iMessage.]', conversation: { id: 's1', thread: 't', key: 'k', turn: 3, caller: 'fredrik', memory: true,
                history: [{ role: 'user', content: 'earlier' }], language: 'sv' } };
        await input(node, msg);
        await until(() => sentOn(out, 3).length);
        const task = sentOn(out, 3)[0];
        assert.strictEqual(task.payload, 'is caddy up?');
        assert.strictEqual(task._mcpCallId, undefined);
        assert.strictEqual(task.spectrum, undefined);
        assert.strictEqual(typeof task._dispatchId, 'string');
        assert.deepStrictEqual([task.dispatch.mode, task.dispatch.kind, task.dispatch.from, task.dispatch.chain], ['orchestrator', 'question', 'Bob', ['disp1']]);
        assert.deepStrictEqual(task.jwtClaims, { sub: 'fredrik' });
        assert.strictEqual(task.context, '[Kanal: iMessage.]');
        assert.deepStrictEqual([task.conversation.thread, task.conversation.key, task.conversation.turn], [undefined, undefined, undefined]);
        assert.deepStrictEqual(task.conversation.history, [{ role: 'user', content: 'earlier' }]);
        assert.match(sentOn(out, STATUS)[0].payload, /^Frågar Docker$/);
        assert.strictEqual(sentOn(out, STATUS)[0]._mcpCallId, 'call-1');

        // A status line from the specialist goes out through the dispatcher, with its name first.
        await back(dout, { topic: 'progress', payload: 'Använder list_containers', progress: { tool: 'list_containers' }, _dispatchId: task._dispatchId });
        const relayed = sentOn(out, STATUS).at(-1);
        assert.deepStrictEqual([relayed.payload, relayed._mcpCallId, relayed.spectrum], ['Docker: Använder list_containers', 'call-1', { spaceId: 'sp' }]);

        await back(dout, Object.assign({}, task, { payload: 'Caddy is up.', agent: { id: 'docker', name: 'Docker' } }));
        const answer = sentOn(out, ANSWER)[0];
        assert.strictEqual(answer, msg);
        assert.deepStrictEqual([answer.payload, answer._mcpCallId, answer.conversation.turn], ['Caddy is up.', 'call-1', 3]);
        assert.deepStrictEqual([answer.dispatch.mode, answer.dispatch.route, answer.dispatch.agent.rounds], ['orchestrator', 'Docker', 1]);
        assert.strictEqual(m.seen.length, 1);

        // Late: the question is answered, so Dispatcher Out passes it over.
        await back(dout, { topic: 'progress', payload: 'late', progress: {}, _dispatchId: task._dispatchId });
        await back(dout, { payload: 'no id' });
        assert.strictEqual(sentOn(out, STATUS).at(-1).payload, 'Docker: Använder list_containers');
        assert.deepStrictEqual(dout._status.text, '2 back, 2 passed over');
    });

    it('gives a part handed back to another specialist, then has other sum the answers up', async function () {
        const m = model([
            transfer('transfer_to_docker'),
            delegate([{ route: 'Node-RED', task: 'Is the flow for caddy alerts deployed?' }]),
            { role: 'assistant', content: null, tool_calls: [{ id: 's', type: 'function', function: { name: 'sum_up', arguments: '{}' } }] }
        ]);
        const RED = red({ model1: m }, []);
        const node = createDispatcher(RED, { mode: 'orchestrator' });
        const dout = createDispatcherOut(RED);
        const out = sent(node);
        const msg = { payload: 'why no caddy alert?', _mcpCallId: 'c2', conversation: { id: 's1', thread: 't', history: [] } };
        await input(node, msg);
        await until(() => sentOn(out, 3).length);
        const docker = sentOn(out, 3)[0];
        await back(dout, Object.assign({}, docker, { payload: 'Caddy restarted at 03:07.\n\nWhether an alert flow exists.',
            dispatchReport: { done: 'Caddy restarted at 03:07.', missing: 'Whether an alert flow exists.' }, agent: { name: 'Docker', reported: true } }));
        await until(() => sentOn(out, 4).length);
        const nr = sentOn(out, 4)[0];
        assert.deepStrictEqual([nr.payload, nr.dispatch.kind, nr.dispatch.round, nr.conversation.history], ['Is the flow for caddy alerts deployed?', 'task', 2, []]);
        assert.match(m.seen[1].messages.at(-1).content, /## Docker\nCaddy restarted[\s\S]*Handed back\. Missing: Whether an alert flow exists\./);
        assert.deepStrictEqual(m.seen[1].tools.map(t => t.function.name), ['delegate', 'sum_up']);
        assert.ok(sentOn(out, STATUS).some(s => s.payload === 'Docker: Whether an alert flow exists.'));

        await back(dout, Object.assign({}, nr, { payload: 'No alert flow is deployed.', agent: { name: 'Node-RED' } }));
        await until(() => sentOn(out, 2).length);
        const sum = sentOn(out, 2)[0];
        assert.strictEqual(sum.dispatch.kind, 'summary');
        assert.match(sum.payload, /^The question: why no caddy alert\?[\s\S]*## Docker\n[\s\S]*\(Missing: [\s\S]*## Node-RED\nNo alert flow is deployed\.[\s\S]*Write the answer to the person/);
        assert.ok(sentOn(out, STATUS).some(s => s.payload === 'Summing up'));
        await back(dout, Object.assign({}, sum, { payload: 'Caddy restarted, and no alert flow is deployed.', agent: { name: 'Fredrik' } }));
        const answer = sentOn(out, ANSWER)[0];
        assert.deepStrictEqual([answer.payload, answer._mcpCallId, answer.dispatch.agent.rounds, answer.dispatch.agent.routedTo],
            ['Caddy restarted, and no alert flow is deployed.', 'c2', 2, ['Docker', 'Node-RED', 'generalist']]);
    });

    it('sums up at the round limit without asking the model, and answers with what came in after the time budget', async function () {
        const m = model([delegate([{ route: 'Docker', task: 'containers?' }, { route: 'Node-RED', task: 'flows?' }])]);
        const RED = red({ model1: m }, []);
        const node = createDispatcher(RED, { mode: 'orchestrator', rounds: '1' });
        const dout = createDispatcherOut(RED);
        const out = sent(node);
        await input(node, { payload: 'status?' });
        await until(() => sentOn(out, 4).length);
        await back(dout, Object.assign({}, sentOn(out, 3)[0], { payload: 'all up' }));
        await back(dout, Object.assign({}, sentOn(out, 4)[0], { payload: 'no errors' }));
        await until(() => sentOn(out, 2).length);
        assert.strictEqual(sentOn(out, 2)[0].dispatch.kind, 'summary');
        assert.strictEqual(m.seen.length, 1);
        assert.match(sentOn(out, 2)[0].payload, /If something is still missing, say so plainly; otherwise do not mention it\.$/);

        // Several answers, none handed back: summed up at once, also below the round limit.
        const m3 = model([delegate([{ route: 'Docker', task: 'containers?' }, { route: 'Node-RED', task: 'flows?' }])]);
        const RED3 = red({ model1: m3 }, []);
        const node3 = createDispatcher(RED3, { mode: 'orchestrator' });
        const dout3 = createDispatcherOut(RED3);
        const out3 = sent(node3);
        await input(node3, { payload: 'status?' });
        await until(() => sentOn(out3, 4).length);
        await back(dout3, Object.assign({}, sentOn(out3, 3)[0], { payload: 'all up' }));
        await back(dout3, Object.assign({}, sentOn(out3, 4)[0], { payload: 'no errors' }));
        await until(() => sentOn(out3, 2).length);
        assert.strictEqual(m3.seen.length, 1);

        const m2 = model([delegate([{ route: 'Docker', task: 'containers?' }, { route: 'Node-RED', task: 'flows?' }])]);
        const RED2 = red({ model1: m2 }, []);
        const node2 = createDispatcher(RED2, { mode: 'orchestrator', budget: '1' });
        const dout2 = createDispatcherOut(RED2);
        const out2 = sent(node2);
        await input(node2, { payload: 'status?', _mcpCallId: 'c3' });
        await until(() => sentOn(out2, 3).length);
        await back(dout2, Object.assign({}, sentOn(out2, 3)[0], { payload: 'all up' }));
        await new Promise(r => setTimeout(r, 1100));
        const answer = sentOn(out2, ANSWER)[0];
        assert.deepStrictEqual([answer.payload, answer._mcpCallId, answer.dispatch.agent.expired], ['## Docker\nall up\n\nNo answer in time from Node-RED.', 'c3', true]);
        assert.match(node2._warnings.at(-1), /no answer from Node-RED/);
    });

    it('passes a call waiting for approval to the person, and the approving message straight to that specialist', async function () {
        const m = model([transfer('transfer_to_docker')]);
        const configs = [{ id: 'disp1', type: 'ftb-agent-dispatcher', wires: [[], [], [], ['dockerAgent'], [], []] },
            { id: 'dockerAgent', type: 'ftb-agent', wires: [] }];
        const RED = red({ model1: m, dockerAgent: { id: 'dockerAgent' } }, configs);
        const node = createDispatcher(RED, { mode: 'orchestrator' });
        const dout = createDispatcherOut(RED);
        const out = sent(node);
        const conv = () => ({ id: 's1', thread: 't', turn: 1, memory: true, history: [] });
        const msg = { payload: 'restart caddy', _mcpCallId: 'c4', conversation: conv() };
        await input(node, msg);
        await until(() => sentOn(out, 3).length);
        const task = sentOn(out, 3)[0];
        const pending = { id: 'p1', agentId: 'dockerAgent', agent: 'Docker', input: 'restart caddy', calls: [{ tool: 'container_action' }] };
        await back(dout, Object.assign({}, task, { payload: 'Docker waits for your approval …', agent: { name: 'Docker', pending: { id: 'p1' } },
            conversation: Object.assign({}, task.conversation, { pending }) }));
        const answer = sentOn(out, ANSWER)[0];
        assert.deepStrictEqual([answer.payload, answer.conversation.pending.id, answer.agent.pending.id], ['Docker waits for your approval …', 'p1', 'p1']);

        const yes = { payload: 'ja', _mcpCallId: 'c5', conversation: Object.assign(conv(), { pending }) };
        await input(node, yes);
        await until(() => sentOn(out, 3).length === 2);
        const approval = sentOn(out, 3)[1];
        assert.deepStrictEqual([approval.payload, approval.dispatch.kind, approval.conversation.pending.id], ['ja', 'approval', 'p1']);
        assert.deepStrictEqual([yes.conversation.pending, yes.conversation.input], [null, 'restart caddy']);
        assert.strictEqual(m.seen.length, 1);
        await back(dout, Object.assign({}, approval, { payload: 'Caddy restarted.', agent: { name: 'Docker' } }));
        assert.deepStrictEqual([sentOn(out, ANSWER)[1].payload, sentOn(out, ANSWER)[1]._mcpCallId], ['Caddy restarted.', 'c5']);
    });

    it('works with a real agent: report_back ends its turn and comes back as dispatchReport', async function () {
        const dm = model([transfer('transfer_to_docker'),
            { role: 'assistant', content: null, tool_calls: [{ id: 's', type: 'function', function: { name: 'sum_up', arguments: '{}' } }] }]);
        const am = model([reportCall({ done: 'Caddy runs.', missing: 'Whether the alert flow exists: a Node-RED question.' })]);
        const RED = red({ model1: dm, model2: am }, []);
        const node = createDispatcher(RED, { mode: 'orchestrator', routes: [{ name: 'Docker', description: 'Containers' }] });
        const agent = createAgent(RED, { id: 'dockerAgent', name: 'Docker', model: 'model2', prefixTime: false, instructions: 'Docker things.' });
        const dout = createDispatcherOut(RED);
        const out = sent(node);
        await input(node, { payload: 'why no alert?', _mcpCallId: 'c6' });
        await until(() => sentOn(out, 3).length);
        const { msg: answered } = await run(agent, sentOn(out, 3)[0]);
        assert.deepStrictEqual(answered.dispatchReport, { done: 'Caddy runs.', missing: 'Whether the alert flow exists: a Node-RED question.' });
        assert.strictEqual(answered.payload, 'Caddy runs.\n\nWhether the alert flow exists: a Node-RED question.');
        assert.strictEqual(am.seen.length, 1);
        assert.ok(am.seen[0].tools.some(t => t.function.name === 'report_back'));
        assert.match(am.seen[0].messages[0].content, /## From a dispatcher\nThis question comes from Bob/);
        await back(dout, answered);
        // One specialist handed it back: the model is asked, chooses sum_up, and other gets the summary task.
        await until(() => sentOn(out, 2).length);
        assert.strictEqual(sentOn(out, 2)[0].dispatch.kind, 'summary');

        // On its own the agent has no report_back.
        const am2 = model([{ role: 'assistant', content: 'hi' }]);
        const RED2 = red({ model2: am2 }, []);
        const alone = createAgent(RED2, { model: 'model2', prefixTime: false, instructions: 'x' });
        await run(alone, { payload: 'q' });
        assert.strictEqual(am2.seen[0].tools, undefined);
    });

    it('Conversation Out passes over a message for a dispatcher', async function () {
        const RED = red({}, []);
        const c = conversation(RED, {});
        let sentOut = false;
        c.cout.emit('input', { payload: 'x', _dispatchId: 'd1', conversation: { thread: 't' } }, () => { sentOut = true; }, () => {});
        await tick();
        assert.strictEqual(sentOut, false);
        assert.match(c.cout._status.text, /1 for a dispatcher, passed over/);
        c.stop();
    });
});

describe('the trace of a question', function () {
    const trace = require('../lib/trace');

    it('follows it from the turn, through the choice and the agent with its calls, to the answer', async function () {
        const events = [];
        const off = trace.listen(e => events.push(e));
        try {
            const m = model([transfer('transfer_to_docker'), { role: 'assistant', content: null, tool_calls: [
                { id: 'a', type: 'function', function: { name: 'read_result', arguments: '{"id":"r7"}' } }] },
            { role: 'assistant', content: 'Caddy is up.' }]);
            const RED = red({ model1: m, tools1: { id: 'tools1', agentToolSource: () => ({ label: 'T',
                list: async () => [{ name: 'list_containers', openWorld: false }], call: async () => ({ content: [] }) }) } },
            [{ id: 'agent1', tools: ['tools1'] }]);
            const c = conversation(RED, {});
            const disp = createDispatcher(RED, { mode: 'orchestrator' });
            const dout = createDispatcherOut(RED);
            const out = sent(disp);
            const agent = createAgent(RED, { name: 'Docker', tools: ['tools1'] });
            const turn = await c.say({ _msgid: 'm1', payload: 'is caddy up?', sessionId: 's', jwtClaims: { sub: 'fredrik' } });
            await input(disp, turn);
            await until(() => sentOn(out, 3).length);
            const r = await run(agent, sentOn(out, 3)[0]);
            await back(dout, r.msg);
            await c.done(sentOn(out, 0)[0]);
            c.stop();
        } finally { off(); }
        assert.deepStrictEqual(events.map(e => e.type), ['turn', 'route', 'agent', 'answer', 'end']);
        assert.deepStrictEqual([...new Set(events.map(e => e.question))], ['m1']);
        assert.strictEqual(new Set(events.map(e => e.session)).size, 1);
        const [turn, route, agent, answer, end] = events;
        assert.deepStrictEqual([turn.input, turn.caller], ['is caddy up?', 'fredrik']);
        assert.deepStrictEqual([route.kind, route.round, route.tasks, route.offered], ['handoff', 1, [{ route: 'Docker' }], ['Docker', 'Node-RED', 'generalist']]);
        assert.deepStrictEqual([agent.from, agent.route, agent.kind, agent.answer], ['Bob', 'Docker', 'question', 'Caddy is up.']);
        assert.deepStrictEqual(agent.toolCalls.map(t => [t.tool, t.ok, t.args]), [['read_result', false, { id: 'r7' }]]);
        // Every model call and tool call by itself, with when it began.
        assert.deepStrictEqual([route.modelRun.ok, agent.modelRuns.map(r => r.ok)], [true, [true, true]]);
        for (const r of [route.modelRun, ...agent.modelRuns, ...agent.toolCalls]) {
            assert.ok(Date.parse(r.start) >= Date.parse(turn.time) - 5 && r.ms >= 0, JSON.stringify(r));
        }
        assert.deepStrictEqual([answer.route, answer.answer, end.answer], ['Docker', 'Caddy is up.', 'Caddy is up.']);
    });

    it('tells an agent that failed too, with the calls it had made, and a dispatcher whose model did', async function () {
        const events = [];
        const off = trace.listen(e => events.push(e));
        try {
            const bad = { model: 'm', chat: async () => { throw new Error('fetch failed'); } };
            const RED = red({ model1: bad }, []);
            await run(createAgent(RED, {}), { payload: 'q', correlationId: 'c9' });
            const disp = createDispatcher(red({ model1: bad }, []), { mode: 'router' });
            await input(disp, { payload: 'q', correlationId: 'c10' });
            disp.emit('close');
        } finally { off(); }
        assert.deepStrictEqual(events.map(e => [e.type, e.question, e.error || e.reason]), [['agent', 'c9', 'fetch failed'], ['route', 'c10', 'fetch failed']]);
        assert.deepStrictEqual(events[0].toolCalls, []);
        assert.deepStrictEqual([events[0].modelRuns.map(r => [r.model, r.ok, r.error]), events[1].modelRun.error], [[['m', false, 'fetch failed']], 'fetch failed']);
        assert.deepStrictEqual(events[1].tasks, [{ route: 'generalist' }]);
    });
});
