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
                    const data = contexts.get(node.id);
                    return {
                        get: (k, store, cb) => setImmediate(() => cb(null, data.get(k))),
                        set: (k, v, store, cb) => { if (v === undefined) data.delete(k); else data.set(k, v); setImmediate(() => cb(null)); },
                        keys: (store, cb) => setImmediate(() => cb(null, [...data.keys()]))
                    };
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
            }
        },
        contexts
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
