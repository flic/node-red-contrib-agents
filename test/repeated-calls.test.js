'use strict';

const assert = require('node:assert');
const { runAgent } = require('../lib/agent-loop');

const text = t => ({ content: [{ type: 'text', text: t }] });
const call = (id, args, name) => ({ id, type: 'function',
    function: { name: name || 'get', arguments: typeof args === 'string' ? args : JSON.stringify(args) } });
const names = ['get', 'other'];

// A model that makes the calls next(step) names for as long as it has tools, and then answers.
function stubborn(next) {
    const seen = [];
    const chat = async req => {
        seen.push(JSON.parse(JSON.stringify(req)));
        const calls = req.toolChoice === 'none' ? null : next(seen.length);
        return { message: calls ? { role: 'assistant', content: null, tool_calls: calls } : { role: 'assistant', content: 'answer' } };
    };
    chat.seen = seen;
    return chat;
}

const run = (chat, invoke, more) => runAgent(Object.assign({
    chat, input: 'q', maxSteps: 12,
    toolset: { definitions: names.map(name => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } })), invoke }
}, more));

describe('lib/agent-loop: repeated calls (0.28.0)', function () {
    it('answers with tools switched off when the same call gave the same result eight times, and says so to the model at five', async function () {
        const chat = stubborn(n => [call(String(n), { a: 1 })]);
        const r = await run(chat, async () => text('nothing'));
        assert.strictEqual(r.toolCalls.length, 8);
        assert.strictEqual(chat.seen.length, 9);
        assert.strictEqual(chat.seen[8].toolChoice, 'none');
        assert.strictEqual(r.text, 'answer');
        assert.deepStrictEqual(r.repeatedCall, { tool: 'get', times: 8 });
        assert.strictEqual(r.stepLimitReached, false);
        const results = chat.seen[8].messages.filter(m => m.role === 'tool').map(m => m.content);
        assert.deepStrictEqual(results.filter(t => t === 'nothing').length, 6);
        assert.match(results[4], /^nothing\n\[Note from the agent: get .* 5 times/);
        assert.match(results[7], /^nothing\n\[Stopped by the agent: get .* 8 times/);
    });

    it('sees the same call when the arguments come in another order, also inside objects', async function () {
        const chat = stubborn(n => [call(String(n), n % 2 ? '{"a":1,"b":{"c":2,"d":3}}' : '{"b":{"d":3,"c":2},"a":1}')]);
        const r = await run(chat, async () => text('same'));
        assert.strictEqual(r.toolCalls.length, 8);
    });

    it('counts a call that keeps failing, and one between other calls', async function () {
        const chat = stubborn(n => [n % 2 ? call(String(n), {}) : call(String(n), { n }, 'other')]);
        const r = await run(chat, async name => {
            if (name === 'get') throw new Error('down');
            return text('ok');
        }, { maxSteps: 20 });
        assert.deepStrictEqual(r.repeatedCall, { tool: 'get', times: 8 });
        assert.strictEqual(r.toolCalls.length, 15);
    });

    it('lets a call go on whose result changes, and starts over from the new result', async function () {
        const chat = stubborn(n => n <= 11 ? [call(String(n), {})] : null);
        let n = 0;
        const r = await run(chat, async () => text(++n <= 7 ? 'waiting' : n <= 10 ? 'working' : 'ready'));
        assert.strictEqual(r.toolCalls.length, 11);
        assert.strictEqual(r.repeatedCall, undefined);
        assert.strictEqual(r.text, 'answer');
    });

    // Seen in use: a player asked for its status six times, ready at the seventh, and then controlled.
    it('lets a model wait for something that is ready at the seventh call, and act on it', async function () {
        const chat = stubborn(n => n <= 7 ? [call(String(n), {})] : n === 8 ? [call('8', { on: true }, 'other')] : null);
        let n = 0;
        const r = await run(chat, async name => text(name === 'other' ? 'done' : ++n <= 6 ? 'starting' : 'ready'));
        assert.deepStrictEqual(r.toolCalls.map(t => t.tool).slice(-2), ['get', 'other']);
        assert.strictEqual(r.repeatedCall, undefined);
    });

    it('does not count different arguments together', async function () {
        const chat = stubborn(n => n <= 9 ? [call(String(n), { page: n })] : null);
        const r = await run(chat, async () => text('empty'));
        assert.strictEqual(r.toolCalls.length, 9);
        assert.strictEqual(r.repeatedCall, undefined);
    });

    it('counts equal calls of one round once: the model had not seen a result yet', async function () {
        const chat = stubborn(n => n === 1 ? [1, 2, 3, 4, 5, 6, 7, 8].map(i => call(String(i), {})) : null);
        const r = await run(chat, async () => text('same'));
        assert.strictEqual(r.toolCalls.length, 8);
        assert.strictEqual(r.repeatedCall, undefined);
    });

    it('compares the whole result, not what is left after the cap', async function () {
        const chat = stubborn(n => n <= 9 ? [call(String(n), {})] : null);
        let n = 0;
        const r = await run(chat, async () => text('x'.repeat(200) + (++n)), { capChars: 50 });
        assert.strictEqual(r.toolCalls.length, 9);
        assert.strictEqual(r.repeatedCall, undefined);
    });
});
