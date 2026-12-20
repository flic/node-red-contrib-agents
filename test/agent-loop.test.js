'use strict';

const assert = require('node:assert');
const { runAgent, progressLabel, NOT_APPROVED, OPEN_WORLD_NOTE } = require('../lib/agent-loop');

const toolCall = (id, name, args) => ({ id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } });

// A model that answers from a script, one entry per call, and records what it was sent.
function scripted(steps) {
    const seen = [];
    const chat = async req => {
        seen.push(JSON.parse(JSON.stringify(req)));
        const next = steps[seen.length - 1];
        if (!next) throw new Error('script ran out');
        return { message: next, usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } };
    };
    chat.seen = seen;
    return chat;
}

const toolset = (impl) => ({
    definitions: [{ type: 'function', function: { name: 'get', parameters: { type: 'object', properties: {} } } },
        { type: 'function', function: { name: 'slow', parameters: { type: 'object', properties: {} } } }],
    invoke: impl
});

describe('lib/agent-loop', function () {
    it('ends the run after the round of a tool whose result carries endTurn, without another model call (0.21.0)', async function () {
        const chat = scripted([
            { role: 'assistant', content: null, tool_calls: [toolCall('1', 'get', {}), toolCall('2', 'slow', {})] },
            { role: 'assistant', content: 'never reached' }
        ]);
        const result = await runAgent({ chat, input: 'q', toolset: toolset(async name => name === 'slow'
            ? { content: [{ type: 'text', text: 'Reported.' }], endTurn: { text: 'found X\n\nmissing Y', data: { missing: 'Y' } } }
            : { content: [{ type: 'text', text: 'ok' }] }) });
        assert.strictEqual(chat.seen.length, 1);
        assert.strictEqual(result.text, 'found X\n\nmissing Y');
        assert.deepStrictEqual(result.ended, { missing: 'Y' });
        assert.strictEqual(result.toolCalls.length, 2);
        // A failing tool does not end the run.
        const chat2 = scripted([{ role: 'assistant', content: null, tool_calls: [toolCall('1', 'get', {})] }, { role: 'assistant', content: 'after' }]);
        const r2 = await runAgent({ chat: chat2, input: 'q', toolset: toolset(async () => ({ isError: true, content: [{ type: 'text', text: 'no' }], endTurn: { text: 'x' } })) });
        assert.strictEqual(r2.text, 'after');
        assert.strictEqual(r2.ended, undefined);
    });

    it('gives the first call of a round the model\'s own text as note, trimmed to 200 characters', async function () {
        const chat = scripted([
            { role: 'assistant', content: '  Söker efter listan.  ', tool_calls: [toolCall('1', 'get', {}), toolCall('2', 'slow', {})] },
            { role: 'assistant', content: 'x'.repeat(300), tool_calls: [toolCall('3', 'get', {})] },
            { role: 'assistant', content: null, tool_calls: [toolCall('4', 'get', {})] },
            { role: 'assistant', content: 'done' }
        ]);
        const progress = [];
        await runAgent({ chat, system: 's', input: 'q', toolset: toolset(async () => ({ content: [{ type: 'text', text: 'ok' }] })),
            onProgress: p => progress.push(p.note) });
        assert.deepStrictEqual(progress, ['Söker efter listan.', undefined, 'x'.repeat(200), undefined]);
    });

    it('calls tools in parallel, feeds the results back and returns the answer', async function () {
        const started = [];
        const chat = scripted([
            { role: 'assistant', content: null, tool_calls: [toolCall('1', 'get', { a: 1 }), toolCall('2', 'slow', {})] },
            { role: 'assistant', content: 'all good' }
        ]);
        const progress = [];
        const r = await runAgent({
            chat, system: 'sys', input: 'q', history: [{ role: 'user', content: 'before' }, { role: 'assistant', content: 'old' }],
            toolset: toolset(async (name, args) => {
                started.push(name);
                if (name === 'slow') await new Promise(res => setTimeout(res, 20));
                return { content: [{ type: 'text', text: name + JSON.stringify(args) }] };
            }),
            onProgress: p => progress.push(p.label)
        });
        assert.strictEqual(r.text, 'all good');
        assert.strictEqual(r.modelCalls, 2);
        assert.deepStrictEqual(started, ['get', 'slow']);
        assert.deepStrictEqual(progress, ['Calling get', 'Calling slow']);
        assert.deepStrictEqual(r.usage, { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 });
        const second = chat.seen[1].messages;
        assert.deepStrictEqual(second.map(m => m.role), ['system', 'user', 'assistant', 'user', 'assistant', 'tool', 'tool']);
        assert.strictEqual(second[5].content, 'get{"a":1}');
        // new messages start at this turn's question, not at the history
        assert.deepStrictEqual(r.newMessages.map(m => m.role), ['user', 'assistant', 'tool', 'tool', 'assistant']);
        assert.strictEqual(r.toolCalls.length, 2);
        assert.ok(r.toolCalls.every(t => t.ok && !('args' in t)));
    });

    it('tells the model about bad JSON and failing tools instead of failing the run', async function () {
        const chat = scripted([
            { role: 'assistant', tool_calls: [toolCall('1', 'get', '{nope'), toolCall('2', 'slow', {})] },
            { role: 'assistant', content: 'recovered' }
        ]);
        const r = await runAgent({ chat, input: 'q', toolset: toolset(async () => { throw new Error('ECONNRESET'); }) });
        assert.strictEqual(r.text, 'recovered');
        const tools = chat.seen[1].messages.filter(m => m.role === 'tool').map(m => m.content);
        assert.match(tools[0], /not valid JSON/);
        assert.strictEqual(tools[1], 'Tool error: ECONNRESET');
        assert.deepStrictEqual(r.toolCalls.map(t => t.ok), [false, false]);
    });

    it('puts the note before an answer from the open world, not before one from a closed system or an error', async function () {
        const chat = scripted([
            { role: 'assistant', tool_calls: [toolCall('1', 'get', {}), toolCall('2', 'slow', {})] },
            { role: 'assistant', tool_calls: [toolCall('3', 'get', {})] },
            { role: 'assistant', content: 'done' }
        ]);
        let n = 0;
        const ts = Object.assign(toolset(async name => (++n === 3
            ? { isError: true, content: [{ type: 'text', text: 'boom' }] }
            : { content: [{ type: 'text', text: 'from ' + name }] })), { openWorld: new Set(['get']) });
        await runAgent({ chat, input: 'q', toolset: ts });
        assert.deepStrictEqual(chat.seen[1].messages.filter(m => m.role === 'tool').map(m => m.content),
            [OPEN_WORLD_NOTE + 'from get', 'from slow']);
        assert.strictEqual(chat.seen[2].messages.filter(m => m.role === 'tool')[2].content, 'Tool error: boom');
    });

    it('caps a long result before the model sees it', async function () {
        const chat = scripted([
            { role: 'assistant', tool_calls: [toolCall('1', 'get', {})] },
            { role: 'assistant', content: 'ok' }
        ]);
        const r = await runAgent({ chat, input: 'q', capChars: 50,
            toolset: toolset(async () => ({ content: [{ type: 'text', text: 'x'.repeat(500) }] })) });
        const tool = chat.seen[1].messages.find(m => m.role === 'tool').content;
        assert.ok(tool.startsWith('x'.repeat(50) + '\n[Truncated'));
        assert.strictEqual(r.toolCalls[0].truncated, true);
    });

    it('shares the cap among the results of one round, keeping short ones whole', async function () {
        const chat = scripted([
            { role: 'assistant', tool_calls: [toolCall('1', 'get', { n: 10 }), toolCall('2', 'get', { n: 500 }), toolCall('3', 'get', { n: 500 })] },
            { role: 'assistant', content: 'ok' }
        ]);
        const r = await runAgent({ chat, input: 'q', capChars: 110,
            toolset: toolset(async (name, args) => ({ content: [{ type: 'text', text: 'x'.repeat(args.n) }] })) });
        const tools = chat.seen[1].messages.filter(m => m.role === 'tool');
        assert.strictEqual(tools[0].content, 'x'.repeat(10));
        assert.ok(tools[1].content.startsWith('x'.repeat(50) + '\n[Truncated'));
        assert.match(tools[2].content, /limit is 50 \(110 for all 3 results of this round together\)/);
        assert.deepStrictEqual(r.toolCalls.map(t => t.truncated), [false, true, true]);
    });

    it('answers with tools switched off when the step limit is reached', async function () {
        const loop = { role: 'assistant', tool_calls: [toolCall('1', 'get', {})] };
        const chat = scripted([loop, loop, { role: 'assistant', content: 'best effort' }]);
        const r = await runAgent({ chat, input: 'q', maxSteps: 2, toolset: toolset(async () => ({ content: [] })) });
        assert.strictEqual(r.text, 'best effort');
        assert.strictEqual(r.stepLimitReached, true);
        assert.strictEqual(chat.seen[2].toolChoice, 'none');
        assert.strictEqual(r.modelCalls, 3);
    });

    it('stops when aborted', async function () {
        const ctrl = new AbortController();
        const chat = scripted([{ role: 'assistant', tool_calls: [toolCall('1', 'get', {})] }]);
        const p = runAgent({ chat, input: 'q', signal: ctrl.signal,
            toolset: toolset(async () => { ctrl.abort(new Error('timed out')); return { content: [] }; }) });
        await assert.rejects(p, /timed out/);
    });

    it('labels LiteLLM tool-search calls by the tool behind them', function () {
        assert.strictEqual(progressLabel('mcp_tool_search', {}).label, 'Searching for tools');
        const p = progressLabel('mcp_tool_call', { tool_name: 'arcane-list_containers', arguments: { secret: 1 } });
        assert.deepStrictEqual(p, { label: 'Calling arcane-list_containers', tool: 'arcane-list_containers', source: 'arcane' });
    });

    it('with tool search, starts with pinned tools and search_tools, then loads what is found', async function () {
        const defs = ['list_containers', 'container_logs', 'list_images', 'pinned_one'].map(n =>
            ({ type: 'function', function: { name: n, description: n.replace(/_/g, ' ') + '. More text.', parameters: { type: 'object', properties: {} } } }));
        const invoked = [];
        const ts = {
            definitions: defs,
            pinned: new Set(['pinned_one']),
            resolve: n => defs.some(d => d.function.name === n),
            search: (q, names) => (names && names.length ? names : ['container_logs']),
            invoke: async name => { invoked.push(name); return { content: [{ type: 'text', text: 'ok ' + name }] }; }
        };
        const chat = scripted([
            { role: 'assistant', tool_calls: [toolCall('1', 'search_tools', { query: 'logs' })] },
            { role: 'assistant', tool_calls: [toolCall('2', 'container_logs', {}), toolCall('3', 'list_images', {})] },
            { role: 'assistant', content: 'done' }
        ]);
        const progress = [];
        const r = await runAgent({ chat, input: 'q', toolset: ts, toolSearch: { active: true, loaded: ['gone_tool'] },
            onProgress: p => progress.push(p.label) });
        const names = i => chat.seen[i].tools.map(t => t.function.name);
        assert.deepStrictEqual(names(0), ['pinned_one', 'search_tools']);
        assert.deepStrictEqual(names(1), ['container_logs', 'pinned_one', 'search_tools']);
        // list_images was called without a search: run, and loaded for the next call.
        assert.deepStrictEqual(names(2), ['container_logs', 'list_images', 'pinned_one', 'search_tools']);
        assert.deepStrictEqual(invoked, ['container_logs', 'list_images']);
        assert.match(chat.seen[1].messages.find(m => m.role === 'tool').content, /^Loaded 1 tool\. Call them directly by name:\n- container_logs: container logs\./);
        assert.deepStrictEqual(r.loadedTools, ['container_logs', 'list_images']);
        assert.strictEqual(progress[0], 'Searching for tools');
    });

    it('without tool search sends every definition, and search_tools is an unknown tool', async function () {
        const chat = scripted([
            { role: 'assistant', tool_calls: [toolCall('1', 'search_tools', { query: 'x' })] },
            { role: 'assistant', content: 'ok' }
        ]);
        const r = await runAgent({ chat, input: 'q', toolSearch: { active: false },
            toolset: toolset(async name => ({ isError: true, content: [{ type: 'text', text: 'Unknown tool: ' + name }] })) });
        assert.deepStrictEqual(chat.seen[0].tools.map(t => t.function.name), ['get', 'slow']);
        assert.strictEqual(r.loadedTools.length, 0);
    });

    describe('confirmation', function () {
        const confirming = (calls) => Object.assign(toolset(async (name, args) => {
            calls.push([name, args]);
            return { content: [{ type: 'text', text: name + ' done' }] };
        }), { confirm: new Set(['slow']) });

        it('runs the other calls of the round and pauses with the waiting ones and their arguments', async function () {
            const calls = [];
            const chat = scripted([
                { role: 'assistant', content: 'I will restart it.', tool_calls: [toolCall('1', 'get', { a: 1 }), toolCall('2', 'slow', { name: 'web' })] }
            ]);
            const r = await runAgent({ chat, system: 's', input: 'q', toolset: confirming(calls), confirm: 'pause' });
            assert.deepStrictEqual(calls, [['get', { a: 1 }]]);
            assert.strictEqual(r.text, undefined);
            assert.deepStrictEqual(r.paused.calls, [{ id: '2', name: 'slow', args: { name: 'web' } }]);
            assert.deepStrictEqual(r.paused.done.map(d => [d.id, d.content]), [['1', 'get done']]);
            assert.strictEqual(r.paused.text, 'I will restart it.');
            assert.strictEqual(r.paused.step, 0);
            assert.deepStrictEqual(r.paused.messages.map(m => m.role), ['user', 'assistant']);
        });

        it('makes exactly the waiting calls when approved, the results in call order, and goes on', async function () {
            const calls = [];
            const paused = (await runAgent({ chat: scripted([
                { role: 'assistant', tool_calls: [toolCall('1', 'get', {}), toolCall('2', 'slow', { name: 'web' })] }
            ]), input: 'q', toolset: confirming(calls), confirm: 'pause' })).paused;
            const chat = scripted([{ role: 'assistant', content: 'restarted' }]);
            const r = await runAgent({ chat, system: 's', history: [{ role: 'user', content: 'old' }, { role: 'assistant', content: 'a' }],
                toolset: confirming(calls), confirm: 'pause', resume: { paused, approved: true } });
            assert.strictEqual(r.text, 'restarted');
            assert.deepStrictEqual(calls, [['get', {}], ['slow', { name: 'web' }]]);
            const sent = chat.seen[0].messages;
            assert.deepStrictEqual(sent.map(m => m.role), ['system', 'user', 'assistant', 'user', 'assistant', 'tool', 'tool']);
            assert.deepStrictEqual(sent.slice(5).map(m => [m.tool_call_id, m.content]), [['1', 'get done'], ['2', 'slow done']]);
            assert.deepStrictEqual(r.newMessages.map(m => m.role), ['user', 'assistant', 'tool', 'tool', 'assistant']);
        });

        it('tells the model when the user did not approve, and makes no call', async function () {
            const calls = [];
            const paused = (await runAgent({ chat: scripted([
                { role: 'assistant', tool_calls: [toolCall('2', 'slow', {})] }
            ]), input: 'q', toolset: confirming(calls), confirm: 'pause' })).paused;
            const chat = scripted([{ role: 'assistant', content: 'ok, left alone' }]);
            const r = await runAgent({ chat, toolset: confirming(calls), confirm: 'pause', resume: { paused, approved: false } });
            assert.strictEqual(r.text, 'ok, left alone');
            assert.deepStrictEqual(calls, []);
            assert.strictEqual(chat.seen[0].messages.at(-1).content, NOT_APPROVED);
        });

        it('refuses a call that needs confirmation when nobody can give it', async function () {
            const calls = [];
            const chat = scripted([
                { role: 'assistant', tool_calls: [toolCall('1', 'get', {}), toolCall('2', 'slow', {})] },
                { role: 'assistant', content: 'I would restart it' }
            ]);
            const r = await runAgent({ chat, input: 'q', toolset: confirming(calls), confirm: 'refuse' });
            assert.strictEqual(r.text, 'I would restart it');
            assert.deepStrictEqual(calls, [['get', {}]]);
            assert.match(chat.seen[1].messages.at(-1).content, /requires the user's confirmation/);
            assert.deepStrictEqual(r.toolCalls.map(t => [t.tool, t.ok]), [['get', true], ['slow', false]]);
        });

        it('calls a confirm tool as before when the caller does not ask for confirmation', async function () {
            const calls = [];
            const chat = scripted([{ role: 'assistant', tool_calls: [toolCall('2', 'slow', {})] }, { role: 'assistant', content: 'done' }]);
            await runAgent({ chat, input: 'q', toolset: confirming(calls) });
            assert.deepStrictEqual(calls, [['slow', {}]]);
        });
    });
});
