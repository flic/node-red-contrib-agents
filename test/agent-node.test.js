'use strict';
// nodes/agent.js against a stub RED: what is tested is the wiring — input and session properties,
// memory per caller, local tools with the caller's claims, the recursion guard and errors on the
// output — which no unit test of the lib modules can see.

const assert = require('node:assert');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const AGENT = path.join(__dirname, '..', 'nodes', 'agent.js');
const AGENT_MCP = path.join(__dirname, '..', 'nodes', 'agent-mcp.js');
const AGENT_SKILL = path.join(__dirname, '..', 'nodes', 'agent-skill.js');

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
    return {
        types,
        events: new EventEmitter(),
        httpAdmin: { get: () => {} },
        auth: { needsPermission: () => (req, res, next) => next() },
        nodes: {
            createNode(node, cfg) {
                node.id = cfg.id;
                node.status = s => { node._status = s; };
                node.warn = m => { (node._warnings = node._warnings || []).push(m); };
                node.error = () => {}; node.log = () => {}; node.debug = () => {};
                node.context = () => {
                    if (!contexts.has(node.id)) contexts.set(node.id, new Map());
                    return Object.assign(ctxOf(contexts.get(node.id)), { global: ctxOf(globalData) });
                };
            },
            registerType: (name, fn) => { types[name] = fn; },
            getNode: id => nodes[id],
            eachNode: cb => { for (const c of configs || []) cb(c); }
        },
        util: {
            evaluateNodeProperty: (value, type, node, msg) => {
                if (type === 'msg') return getPath(msg, value);
                if (type === 'str') return value;
                return undefined;
            },
            cloneMessage: m => JSON.parse(JSON.stringify(m))
        },
        contexts,
        globalData
    };
}

const red = makeRED;

function createAgent(RED, config) {
    delete require.cache[require.resolve(AGENT)];
    require(AGENT)(RED);
    const node = new EventEmitter();
    RED.types['ftb-agent'].call(node, Object.assign({ id: 'agent1', name: 'test', model: 'model1' }, config));
    RED.nodes.getNode = (orig => id => id === node.id ? node : orig(id))(RED.nodes.getNode);
    return node;
}

// An MCP Client node (nodes/agent-mcp.js), registered as a live instance under its id.
function createMcpNode(RED, nodes, config) {
    delete require.cache[require.resolve(AGENT_MCP)];
    require(AGENT_MCP)(RED);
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

    it('remembers a session per caller, not per session id alone', async function () {
        const m = model(req => ({ role: 'assistant', content: 'answer ' + req.messages.length }));
        const RED = red({ model1: m });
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
        const nodes = { model1: m, srv: server };
        const RED = red(nodes, [
            { id: 'srv', type: 'ftb-mcp-server' },
            { id: 'tools1', type: 'ftb-agent-mcp', wires: [] },
            { id: 'agent1', type: 'ftb-agent', wires: [[], [], ['tools1']] }
        ]);
        createMcpNode(RED, nodes, { id: 'tools1', connection: 'local', provider: 'srv',
            access: { mode: 'approved', allow: ['sl_departures'], known: ['sl_departures', 'secret'] } });
        const node = createAgent(RED, {});
        const { msg, progress } = await run(node, { payload: 'next train?', jwtClaims: { sub: 'u1' } });
        assert.strictEqual(msg.payload, 'In 5 minutes.');
        assert.deepStrictEqual(m.seen[0].tools.map(t => t.function.name), ['sl_departures']);
        assert.deepStrictEqual(calls, [{ name: 'sl_departures', args: { stop: 'Odenplan' }, claims: { sub: 'u1' } }]);
        assert.strictEqual(progress.length, 1);
        assert.strictEqual(progress[0].payload.label, 'Calling sl_departures');
        assert.ok(!JSON.stringify(progress[0]).includes('Odenplan'));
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
            { id: 'agent1', type: 'ftb-agent', wires: [[], [], ['tools1']] }
        ]);
        createMcpNode(RED, nodes, { id: 'tools1', connection: 'local', provider: 'srv', toolPrefix: 'nodered_hemma',
            access: { mode: 'approved', allow: ['list_flows'], known: ['list_flows', 'delete_flow'] } });
        const { msg } = await run(createAgent(RED, {}), { payload: 'flows?' });
        assert.strictEqual(msg.payload, 'None.');
        assert.deepStrictEqual(m.seen[0].tools.map(t => t.function.name), ['nodered_hemma__list_flows']);
        assert.deepStrictEqual(calls, ['list_flows']);
    });

    it('takes tools from every MCP Client wired from the tools output, also through link nodes, and nothing behind a switch or on another output', async function () {
        const provider = (names) => ({
            listTools: () => names.map(n => ({ name: n, inputSchema: { type: 'object', properties: {} } })),
            callTool: async (name) => ({ ok: true, text: 'from ' + name })
        });
        const m = model([
            { role: 'assistant', tool_calls: [{ id: 't1', type: 'function', function: { name: 'b_tool', arguments: '{}' } }] },
            { role: 'assistant', content: 'ok' }
        ]);
        const nodes = { model1: m, pa: provider(['a_tool']), pb: provider(['b_tool']), pc: provider(['c_tool']),
            pd: provider(['d_tool']) };
        const RED = red(nodes, [
            { id: 'agent1', type: 'ftb-agent', z: 'tab1', wires: [['td'], [], ['ta', 'j1', 'sw']] },
            { id: 'ta', type: 'ftb-agent-mcp', z: 'tab1', wires: [] },
            { id: 'j1', type: 'junction', z: 'tab1', wires: [['lo']] },
            { id: 'lo', type: 'link out', z: 'tab1', mode: 'link', links: ['li'], wires: [] },
            { id: 'li', type: 'link in', z: 'tab2', links: ['lo'], wires: [['tb']] },
            { id: 'tb', type: 'ftb-agent-mcp', z: 'tab2', wires: [] },
            { id: 'sw', type: 'switch', z: 'tab1', wires: [['tc']] },
            { id: 'tc', type: 'ftb-agent-mcp', z: 'tab1', wires: [] },
            { id: 'td', type: 'ftb-agent-mcp', z: 'tab1', wires: [] }
        ]);
        for (const [id, p] of [['ta', 'pa'], ['tb', 'pb'], ['tc', 'pc'], ['td', 'pd']]) {
            createMcpNode(RED, nodes, { id, connection: 'local', provider: p, access: { mode: 'all' } });
        }
        const node = createAgent(RED, {});
        const { msg } = await run(node, { payload: 'q' });
        assert.strictEqual(msg.payload, 'ok');
        assert.deepStrictEqual(m.seen[0].tools.map(t => t.function.name), ['a_tool', 'b_tool']);
        assert.strictEqual(m.seen[1].messages.find(x => x.role === 'tool').content, 'from b_tool');
    });

    it('lists wired skills after the instructions and loads one with load_skill', async function () {
        const m = model([
            { role: 'assistant', tool_calls: [{ id: 't1', type: 'function', function: { name: 'load_skill', arguments: '{"name":"restart"}' } }] },
            { role: 'assistant', content: 'done' }
        ]);
        const nodes = { model1: m };
        const RED = red(nodes, [
            { id: 'agent1', type: 'ftb-agent', wires: [[], [], ['s1', 's2', 's3']] },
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
        assert.deepStrictEqual(m.seen[0].tools.map(t => t.function.name), ['load_skill']);
        assert.deepStrictEqual(m.seen[0].tools[0].function.parameters.properties.name.enum, ['restart', 'logs']);
        assert.strictEqual(m.seen[1].messages.find(x => x.role === 'tool').content, '# Skill: restart\n\nStep 1: ask first.');
        assert.deepStrictEqual(msg.agent.warnings, ['Two skills are named "restart"; the agent gets the first one']);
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
            { id: 'agent1', type: 'ftb-agent', wires: [[], [], ['tools1']] },
            { id: 'tools1', type: 'ftb-agent-mcp' }
        ]);
        createMcpNode(RED, nodes, { id: 'tools1', name: 'Arcane', connection: 'local', provider: 'srv',
            access: { mode: 'all', always: ['list_containers'] } });
        const node = createAgent(RED, { prefixTime: false, instructions: 'x', toolSearch: 'auto', toolSearchChars: '100', toolSearchNames: true });
        const { msg } = await run(node, { payload: 'why?', sessionId: 's1', jwtClaims: { sub: 'u' } });
        assert.strictEqual(msg.payload, 'answer 3');
        assert.deepStrictEqual(m.seen[0].tools.map(t => t.function.name), ['list_containers', 'search_tools']);
        assert.match(m.seen[0].messages[0].content, /## More tools\n[\s\S]*Tools you can load:\n- Arcane: get_container, container_logs, list_images$/);
        assert.deepStrictEqual(m.seen[2].tools.map(t => t.function.name), ['list_containers', 'container_logs', 'search_tools']);
        assert.deepStrictEqual(msg.agent.toolSearch, { active: true, offered: 4, loaded: ['container_logs'] });

        // The next turn in the session starts with container_logs loaded.
        await run(node, { payload: 'and now?', sessionId: 's1', jwtClaims: { sub: 'u' } });
        assert.deepStrictEqual(m.seen[3].tools.map(t => t.function.name), ['list_containers', 'container_logs', 'search_tools']);

        // Under the limit: every definition, no search.
        const below = createAgent(RED, { prefixTime: false, instructions: 'x', toolSearch: 'auto' });
        await run(below, { payload: 'q' });
        assert.deepStrictEqual(m.seen[4].tools.map(t => t.function.name), names);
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
            { id: 'agent1', type: 'ftb-agent', wires: [[], [], ['tools1']] }
        ]);
        createMcpNode(RED, nodes, { id: 'tools1', connection: 'local', provider: 'srv', access: { mode: 'all' } });
        node = createAgent(RED, {});
        const { msg } = await run(node, { payload: 'start' });
        assert.match(msg.payload, /^done: Refused: agent "test" is already part of this call chain/);
        assert.strictEqual(m.seen.length, 2);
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
        const RED = red(nodes, [{ id: 'srv', type: 'ftb-mcp-server', name: 'hemma' }]);
        delete require.cache[require.resolve(AGENT_MCP)];
        require(AGENT_MCP)(RED);
        const clients = Array.from({ length: 12 }, (_, i) => {
            const n = new EventEmitter();
            RED.types['ftb-agent-mcp'].call(n, { id: 't' + i, connection: 'local', provider: 'srv',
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
        const RED = red(nodes, [{ id: 'srv', type: 'ftb-mcp-server', name: 'hemma' }]);
        const n = createMcpNode(RED, nodes, { id: 't', connection: 'local', provider: 'srv',
            access: { mode: 'approved', allow: ['get'], known: ['get', 'set'] } });
        RED.events.emit('flows:started');
        await flush();
        assert.deepStrictEqual(n._status, { fill: 'yellow', shape: 'dot', text: '1 of 3 tools, 1 new not approved' });
        assert.strictEqual(n.agentToolSource().label, 'MCP Server: hemma');
        const all = await n.listAllTools();
        assert.deepStrictEqual(all.map(t => [t.name, t.approved]), [['get', true], ['set', false], ['added', false]]);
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
            const n = { credentials: { headers: '{"x-key": "Bearer ${FTB_TEST_KEY}"}' } };
            delete require.cache[require.resolve(AGENT_MCP)];
            require(AGENT_MCP)(RED);
            const node = Object.assign(new EventEmitter(), n);
            RED.nodes.createNode = (orig2 => (nd, cfg) => { const c = nd.credentials; orig2(nd, cfg); nd.credentials = c; })(RED.nodes.createNode);
            RED.types['ftb-agent-mcp'].call(node, { id: 'r', connection: 'remote', url: 'http://gw/mcp', auth: 'headers', access: { mode: 'all' } });
            const tools = await node.agentToolSource().list();
            assert.deepStrictEqual(tools.map(t => [t.name, t.readOnly]), [['q', true]]);
            assert.strictEqual(seen[0]['x-key'], 'Bearer k1');
        } finally {
            globalThis.fetch = orig;
            delete process.env.FTB_TEST_KEY;
        }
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

// What the dispatcher sends, by output.
function route(node, msg) {
    return new Promise((resolve, reject) => {
        node.emit('input', msg, out => resolve(out), err => { if (err) reject(err); });
    });
}

const transfer = name => ({ role: 'assistant', content: null,
    tool_calls: [{ id: 'c1', type: 'function', function: { name, arguments: '{}' } }] });
const delegate = tasks => ({ role: 'assistant', content: null, tool_calls: tasks.map((t, i) =>
    ({ id: 'd' + i, type: 'function', function: { name: 'delegate', arguments: JSON.stringify(t) } })) });

describe('ftb-agent-dispatcher node', function () {
    it('offers only routes with a description, and answers itself on output 1 into the shared conversation', async function () {
        const m = model([{ role: 'assistant', content: 'Two plus two is four.' }]);
        const RED = red({ model1: m }, []);
        const node = createDispatcher(RED, {});
        assert.match(node._warnings[0], /Route 3 "Docs" has no description/);
        assert.deepStrictEqual(node._status, { fill: 'yellow', shape: 'ring', text: '2 routes, 1 without description' });
        const out = await route(node, { payload: 'what is 2+2?', sessionId: 's1', jwtClaims: { sub: 'u' } });
        assert.strictEqual(out.length, 4);
        assert.strictEqual(out[0].payload, 'Two plus two is four.');
        assert.deepStrictEqual(m.seen[0].tools.map(t => t.function.name), ['transfer_to_docker', 'transfer_to_node-red', 'delegate']);
        assert.deepStrictEqual(m.seen[0].tools[2].function.parameters.properties.route.enum, ['Docker', 'Node-RED']);
        const saved = RED.globalData.get('ftb-agents:conversation:u:s1');
        assert.deepStrictEqual(saved.messages.map(x => x.content), ['what is 2+2?', 'Two plus two is four.']);
    });

    it('hands the same message over on one route\'s output, the first transfer only, and writes nothing', async function () {
        const m = model([{ role: 'assistant', content: null, tool_calls: [
            transfer('transfer_to_node-red').tool_calls[0],
            Object.assign({}, transfer('transfer_to_docker').tool_calls[0], { id: 'c2' })] }]);
        const RED = red({ model1: m }, []);
        const node = createDispatcher(RED, { mode: 'one' });
        const msg = { payload: 'which flows run on haven?', sessionId: 's1', _mcpCallId: 'call-7' };
        const out = await route(node, msg);
        assert.deepStrictEqual(out.map(o => !!o), [false, false, true, false]);
        assert.strictEqual(out[2], msg);
        assert.strictEqual(out[2].payload, 'which flows run on haven?');
        assert.strictEqual(out[2]._mcpCallId, 'call-7');
        assert.deepStrictEqual([out[2].dispatch.from, out[2].dispatch.route, out[2].dispatch.mode, out[2].dispatch.chain],
            ['Bob', 'Node-RED', 'handoff', ['disp1']]);
        assert.deepStrictEqual(m.seen[0].tools.map(t => t.function.name), ['transfer_to_docker', 'transfer_to_node-red']);
        assert.strictEqual(RED.globalData.size, 0);
    });

    it('sends one copy per task with msg.parts for a Join, at most ten', async function () {
        const m = model([delegate([{ route: 'Docker', task: 'Any unhealthy containers?' },
            { route: 'Node-RED', task: 'Any flows with errors?' }, { route: 'Docker', task: 'And on docker02?' }])]);
        const RED = red({ model1: m }, []);
        const node = createDispatcher(RED, { mode: 'many' });
        const out = await route(node, { payload: 'is anything wrong?', sessionId: 's1' });
        assert.strictEqual(out[0], null);
        const [docker, nodered] = [out[1], out[2]];
        assert.strictEqual(docker.payload, 'Any unhealthy containers?\n\nAnd on docker02?');
        assert.strictEqual(nodered.payload, 'Any flows with errors?');
        assert.deepStrictEqual([docker.parts.index, docker.parts.count, docker.parts.type, docker.parts.key], [0, 2, 'object', 'Docker']);
        assert.strictEqual(docker.parts.id, nodered.parts.id);
        assert.strictEqual(nodered.parts.key, 'Node-RED');
        assert.deepStrictEqual([nodered.dispatch.mode, nodered.dispatch.question, nodered.dispatch.session], ['delegate', 'is anything wrong?', 's1']);
        assert.notStrictEqual(docker, nodered);

        const many = Array.from({ length: 11 }, (_, i) => ({ route: 'Docker', task: 't' + i }));
        const routes = Array.from({ length: 11 }, (_, i) => ({ name: 'R' + i, description: 'd' + i }));
        const m2 = model([delegate(many.map((t, i) => ({ route: 'R' + i, task: t.task })))]);
        const RED2 = red({ model1: m2 }, []);
        const over = await route(createDispatcher(RED2, { mode: 'many', routes }), { payload: 'q' });
        assert.match(over[0].payload, /at most 10 are sent/);
        assert.ok(over.slice(1).every(o => o === null));
    });

    it('refuses a message that has already passed it', async function () {
        const RED = red({ model1: model([]) }, []);
        const out = await route(createDispatcher(RED, {}), { payload: 'q', dispatch: { chain: ['disp1'] } });
        assert.match(out[0].payload, /already part of this call chain/);
    });
});

describe('ftb-agent behind a dispatcher', function () {
    it('answers a handoff into the shared conversation, which the dispatcher reads at the next question', async function () {
        const specialist = model([{ role: 'assistant', content: 'Nine flows.' }]);
        const dm = model([transfer('transfer_to_node-red'), { role: 'assistant', content: 'You asked about flows.' }]);
        const RED = red({ model1: dm, model2: specialist }, []);
        const disp = createDispatcher(RED, {});
        const agent = createAgent(RED, { id: 'nr', model: 'model2', memoryScope: 'shared', prefixTime: false, instructions: 'x' });
        const out = await route(disp, { payload: 'which flows?', sessionId: 's1', jwtClaims: { sub: 'u' } });
        const { msg } = await run(agent, out[2]);
        assert.strictEqual(msg.payload, 'Nine flows.');
        assert.strictEqual(msg.agent.dispatch, 'handoff');
        await route(disp, { payload: 'what did I ask?', sessionId: 's1', jwtClaims: { sub: 'u' } });
        assert.deepStrictEqual(dm.seen[1].messages.slice(1).map(x => x.content), ['which flows?', 'Nine flows.', 'what did I ask?']);
    });

    it('runs a delegated task without history and writes nothing; the summing-up agent writes the question\'s turn', async function () {
        const worker = model([{ role: 'assistant', content: 'Two unhealthy.' }]);
        const summer = model([{ role: 'assistant', content: 'Docker has two unhealthy containers; the flows are fine.' }]);
        const RED = red({ model1: worker, model2: summer }, []);
        RED.globalData.set('ftb-agents:conversation:u:s1', { updated: Date.now(),
            messages: [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'before' }] });
        const agent = createAgent(RED, { id: 'docker', memoryScope: 'shared', prefixTime: false, instructions: 'x' });
        const task = { payload: 'Any unhealthy containers?', sessionId: 's1', jwtClaims: { sub: 'u' },
            parts: { id: 'p', index: 0, count: 2, type: 'object', key: 'Docker' },
            dispatch: { from: 'Bob', route: 'Docker', mode: 'delegate', question: 'is anything wrong?', chain: ['disp1'] } };
        const { msg } = await run(agent, task);
        assert.strictEqual(msg.payload, 'Two unhealthy.');
        assert.deepStrictEqual(msg.parts.key, 'Docker');
        assert.deepStrictEqual(worker.seen[0].messages.map(x => x.role), ['system', 'user']);
        assert.strictEqual(RED.globalData.get('ftb-agents:conversation:u:s1').messages.length, 2);

        // After a Join: { route: answer }, msg.parts gone.
        const sum = createAgent(RED, { id: 'sum', model: 'model2', memoryScope: 'shared', prefixTime: false, instructions: 'Sum up.' });
        // The session comes from msg.dispatch: the agent's Session property reads nothing here.
        const joined = { payload: { Docker: 'Two unhealthy.', 'Node-RED': 'All flows fine.' }, jwtClaims: { sub: 'u' },
            dispatch: { from: 'Bob', mode: 'delegate', question: 'is anything wrong?', chain: ['disp1'], session: 's1' } };
        const r = await run(sum, joined);
        assert.strictEqual(r.msg.agent.dispatch, 'summary');
        const asked = summer.seen[0].messages[summer.seen[0].messages.length - 1].content;
        assert.match(asked, /^The question: is anything wrong\?\n\nThe specialists answered:\n\n## Docker\nTwo unhealthy\.\n\n## Node-RED\nAll flows fine\.$/);
        assert.deepStrictEqual(RED.globalData.get('ftb-agents:conversation:u:s1').messages.map(x => x.content),
            ['earlier', 'before', 'is anything wrong?', 'Docker has two unhealthy containers; the flows are fine.']);
    });

    it('refuses a message whose dispatch chain already holds it, and shares questions and answers only', async function () {
        const RED = red({ model1: model([]) }, []);
        const agent = createAgent(RED, { id: 'a1', memoryScope: 'shared', memory: 'full' });
        assert.match(agent._warnings[0], /cannot be shared/);
        const { msg } = await run(agent, { payload: 'q', dispatch: { mode: 'handoff', chain: ['a1'] } });
        assert.match(msg.payload, /already part of this call chain/);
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
        const cfg = Object.assign({ id: 'agent1', prefixTime: false, instructions: 'x', wires: [[], [], ['tools1']] }, agentConfig);
        const RED = red(nodes, [{ id: 'srv', type: 'ftb-mcp-server' }, { id: 'tools1', type: 'ftb-agent-mcp', wires: [] },
            { id: cfg.id, type: 'ftb-agent', wires: cfg.wires }].concat(extraConfigs || []));
        createMcpNode(RED, nodes, { id: 'tools1', connection: 'local', provider: 'srv', name: 'Arcane',
            access: { mode: 'approved', allow: ['restart', 'status'], known: ['restart', 'status'], confirm: ['restart'] } });
        const node = createAgent(RED, cfg);
        return { node, m, calls, RED };
    }
    const restart = (args, content) => ({ role: 'assistant', content: content === undefined ? 'I will restart web.' : content,
        tool_calls: [{ id: 'r1', type: 'function', function: { name: 'restart', arguments: JSON.stringify(args || { name: 'web' }) } }] });
    const said = text => ({ role: 'assistant', content: text });
    const alice = (payload, extra) => Object.assign({ payload, sessionId: 's', jwtClaims: { sub: 'alice' } }, extra);

    // Sends msg and resolves with output 1, calling onApproval with what output 4 sends.
    function runAll(node, msg, onApproval) {
        return new Promise((resolve, reject) => {
            node.emit('input', msg, out => {
                if (out[3] && onApproval) onApproval(out[3]);
                if (out[0]) resolve(out[0]);
            }, err => { if (err) reject(err); });
        });
    }

    it('answers with the waiting call written out by the node, and "ja" makes exactly that call', async function () {
        const { node, m, calls, RED } = setup([restart(), said('Restarted.')]);
        const first = await runAll(node, alice('restart web', { _mcpCallId: 'c1' }));
        assert.strictEqual(first._mcpCallId, 'c1');
        assert.match(first.payload, /^I will restart web\.\n\ntest is waiting for your approval/);
        assert.ok(first.payload.includes('- `restart` (Arcane): `{"name":"web"}`'));
        assert.ok(first.agent.pending.id);
        assert.deepStrictEqual(calls, []);
        // nothing written until the turn is done
        assert.deepStrictEqual(RED.contexts.get('agent1').get('session:alice:s').messages, []);

        const second = await runAll(node, alice('Ja, kör', { _mcpCallId: 'c2' }));
        assert.strictEqual(second.payload, 'Restarted.');
        assert.strictEqual(second._mcpCallId, 'c2');
        assert.strictEqual(second.agent.resumed.approved, true);
        assert.deepStrictEqual(calls, [['restart', { name: 'web' }]]);
        assert.deepStrictEqual(m.seen[1].messages.map(x => x.role), ['system', 'user', 'assistant', 'tool']);
        assert.strictEqual(m.seen[1].messages[3].content, 'restart ok');
        const entry = RED.contexts.get('agent1').get('session:alice:s');
        assert.deepStrictEqual(entry.messages.map(x => x.content), ['restart web', 'Restarted.']);
        assert.strictEqual(entry.pending, undefined);
    });

    it('cancels the waiting call on any other message, notes it, and answers that message', async function () {
        const { node, m, calls } = setup([restart(), said('Fine, I left it.')]);
        await runAll(node, alice('restart web'));
        const r = await runAll(node, alice('nej, låt bli'));
        assert.strictEqual(r.payload, 'Fine, I left it.');
        assert.deepStrictEqual(calls, []);
        assert.deepStrictEqual(m.seen[1].messages.slice(1).map(x => x.content), ['restart web',
            '[Not done: restart (Arcane) {"name":"web"} — the user did not approve it.]', 'nej, låt bli']);
    });

    it('lets nobody else approve it, and an expired request makes no call', async function () {
        const { node, m, calls, RED } = setup([restart(), said('Hi Mallory.'), said('That request expired.')]);
        await runAll(node, alice('restart web'));
        await runAll(node, { payload: 'ja', sessionId: 's', jwtClaims: { sub: 'mallory' } });
        assert.deepStrictEqual(calls, []);
        assert.deepStrictEqual(m.seen[1].messages.slice(1).map(x => x.content), ['ja']);
        const entry = RED.contexts.get('agent1').get('session:alice:s');
        assert.ok(entry.pending);
        entry.pending.expiresAt = Date.now() - 1;
        await runAll(node, alice('ja'));
        assert.deepStrictEqual(calls, []);
        assert.match(m.seen[2].messages[2].content, /the approval request expired/);
        assert.strictEqual(RED.contexts.get('agent1').get('session:alice:s').pending, undefined);
    });

    it('asks the flow on output 4 and goes on with its answer, the caller waiting', async function () {
        const { node, calls } = setup([restart(), said('Restarted.')], { wires: [[], [], ['tools1'], ['approver']] });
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
        const { node, calls, RED } = setup([restart(), said('Restarted later.')],
            { wires: [[], [], ['tools1'], ['approver']], approvalWait: '0' });
        let request;
        const first = await runAll(node, alice('restart web', { _mcpCallId: 'c1' }), out => { request = out; });
        assert.ok(first.agent.pending);
        assert.strictEqual(first.agent.pending.id, request.approval.id);
        const late = await runAll(node, { approval: Object.assign({}, request.approval, { approved: true }) });
        assert.strictEqual(late.payload, 'Restarted later.');
        assert.strictEqual(late.sessionId, 's');
        assert.strictEqual(late._mcpCallId, undefined);
        assert.strictEqual(late.approval, undefined);
        assert.deepStrictEqual(calls, [['restart', { name: 'web' }]]);
        assert.deepStrictEqual(RED.contexts.get('agent1').get('session:alice:s').messages.map(x => x.content),
            ['restart web', 'Restarted later.']);
    });

    it('refuses such a call in a delegated task, and without a session or an approval flow', async function () {
        for (const msg of [
            alice('restart web', { parts: { id: 'p', index: 0, count: 2, type: 'object', key: 'Docker' },
                dispatch: { mode: 'delegate', question: 'q', chain: ['disp1'] } }),
            { payload: 'restart web' }
        ]) {
            const { node, m, calls } = setup([restart({}, null), said('I would restart web.')]);
            const r = await runAll(node, msg);
            assert.strictEqual(r.payload, 'I would restart web.');
            assert.deepStrictEqual(calls, []);
            assert.match(m.seen[1].messages.at(-1).content, /requires the user's confirmation/);
        }
    });

    it('behind a dispatcher, an approving message goes to the waiting agent without a model call; another cancels', async function () {
        const dm = model([said('Something else, then.')]);
        const { node: agent, calls, RED } = setup([restart(), said('Restarted.'), restart(), said('unused')],
            { id: 'arc', memoryScope: 'shared' }, [{ id: 'disp1', type: 'ftb-agent-dispatcher', wires: [[], ['arc'], [], []] }]);
        RED.nodes.getNode = (orig => id => id === 'model2' ? dm : orig(id))(RED.nodes.getNode);
        const disp = createDispatcher(RED, { model: 'model2' });

        await runAll(agent, alice('restart web'));
        const out = await route(disp, alice('ok'));
        assert.strictEqual(dm.seen.length, 0);
        assert.deepStrictEqual([out[1].dispatch.mode, out[1].dispatch.route], ['handoff', 'Docker']);
        const r = await runAll(agent, out[1]);
        assert.strictEqual(r.payload, 'Restarted.');
        assert.deepStrictEqual(calls, [['restart', { name: 'web' }]]);

        await runAll(agent, alice('restart web again'));
        const out2 = await route(disp, alice('what else?'));
        assert.strictEqual(out2[0].payload, 'Something else, then.');
        assert.strictEqual(RED.globalData.get('ftb-agents:conversation:alice:s').pending, undefined);
        assert.match(dm.seen[0].messages.at(-2).content, /^\[Not done: restart/);
    });
});
