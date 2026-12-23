'use strict';
// read_result: a tool result that was cut is kept whole for the run, and the model reads the rest.
const assert = require('node:assert');
const { runAgent, OPEN_WORLD_NOTE } = require('../lib/agent-loop');
const { createResultStore, READ_TOOL } = require('../lib/result-store');

const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args || {}) } });
const says = (...calls) => ({ role: 'assistant', content: null, tool_calls: calls });
function chatOf(script) {
    const seen = [];
    return { seen, chat: async req => { seen.push(JSON.parse(JSON.stringify(req))); return { message: script[seen.length - 1] }; } };
}
function toolsetOf(text, open) {
    return {
        definitions: [{ type: 'function', function: { name: 'logs', description: 'd', parameters: {} } }],
        openWorld: new Set(open ? ['logs'] : []),
        invoke: async () => ({ content: [{ type: 'text', text }] })
    };
}
const last = req => req.messages.at(-1).content;

describe('lib/result-store', function () {
    it('gives the text around each match, without case, with where it stands', function () {
        const s = createResultStore();
        const id = s.add('a'.repeat(3000) + ' ERROR one ' + 'b'.repeat(3000) + ' error two', false);
        const r = s.read({ id, find: 'Error' });
        assert.match(r.text, /2 matches/);
        assert.match(r.text, /ERROR one/);
        assert.match(r.text, /error two/);
        assert.ok(r.text.length < 2500, String(r.text.length));
    });

    it('takes the search as text, not as a pattern', function () {
        const s = createResultStore();
        const id = s.add('x (a+)+$ y', false);
        assert.match(s.read({ id, find: '(a+)+$' }).text, /1 match/);
        assert.match(s.read({ id, find: 'nope' }).text, /No match/);
    });

    it('reads a part by position and says where the next one starts', function () {
        const s = createResultStore();
        const id = s.add('0123456789', false);
        assert.match(s.read({ id, offset: 2, limit: 3 }).text, /^234\n\[Characters 2–5 of 10\. The next part: offset 5\.\]$/);
        assert.match(s.read({ id, offset: 7, limit: 50 }).text, /^789\n\[Characters 7–10 of 10, the end\.\]$/);
        assert.match(s.read({ id, offset: 99 }).text, /only 10 characters/);
        assert.match(s.read({ id, offset: -5, limit: 'x' }).text, /^0123456789/);
    });

    it('says so when the id is unknown, and stops many matches at the limit', function () {
        const s = createResultStore();
        assert.strictEqual(s.read({ id: 'r9' }).isError, true);
        const id = s.add(('hit ' + '-'.repeat(1500)).repeat(60), false);
        const r = s.read({ id, find: 'hit' });
        assert.match(r.text, /60 matches, the first \d+ shown/);
        assert.ok(r.text.length <= 9000, String(r.text.length));
    });
});

describe('runAgent with read_result', function () {
    const long = 'start ' + 'x'.repeat(5000) + ' needle ' + 'y'.repeat(5000);

    it('offers the tool from the first call, keeps a cut result and answers from it', async function () {
        const c = chatOf([says(call('1', 'logs')), says(call('2', READ_TOOL, { id: 'r1', find: 'needle' })), { role: 'assistant', content: 'found' }]);
        const r = await runAgent({ chat: c.chat, toolset: toolsetOf(long), input: 'q', capChars: 1000, readResults: true });
        assert.deepStrictEqual(c.seen.map(q => q.tools.map(t => t.function.name)), Array(3).fill(['logs', READ_TOOL]));
        assert.match(last(c.seen[1]), /saved as "r1"/);
        assert.ok(!/needle/.test(last(c.seen[1])));
        assert.match(last(c.seen[2]), /needle/);
        assert.strictEqual(r.text, 'found');
        assert.deepStrictEqual(r.toolCalls.map(t => [t.tool, t.truncated]), [['logs', true], [READ_TOOL, false]]);
    });

    it('marks every part of an answer from the open world', async function () {
        const c = chatOf([says(call('1', 'logs')), says(call('2', READ_TOOL, { id: 'r1', find: 'needle' })), { role: 'assistant', content: 'x' }]);
        await runAgent({ chat: c.chat, toolset: toolsetOf(long, true), input: 'q', capChars: 1000, readResults: true });
        assert.ok(last(c.seen[1]).startsWith(OPEN_WORLD_NOTE));
        assert.ok(last(c.seen[2]).startsWith(OPEN_WORLD_NOTE));
        // The note is the agent's own, not a part of what was saved.
        assert.strictEqual(last(c.seen[2]).split('[From outside').length, 2);
    });

    it('marks an answer from the open world also after the run waited for a person, and tells each call as made', async function () {
        const ts = toolsetOf(long, true);
        ts.confirm = new Set(['write']);
        const c = chatOf([says(call('1', 'logs', { n: 3 }), call('2', 'write'))]);
        const p = await runAgent({ chat: c.chat, toolset: ts, input: 'q', capChars: 2000, readResults: true, confirm: 'pause' });
        const paused = JSON.parse(JSON.stringify(p.paused));
        const c2 = chatOf([says(call('3', READ_TOOL, { id: 'r1', find: 'needle' })), { role: 'assistant', content: 'x' }]);
        const calls = [];
        await runAgent({ chat: c2.chat, toolset: ts, capChars: 2000, readResults: true, confirm: 'pause',
            resume: { paused, approved: false }, onToolCall: t => calls.push(t) });
        assert.ok(last(c2.seen[1]).startsWith(OPEN_WORLD_NOTE));
        assert.match(last(c2.seen[1]), /needle/);
        assert.deepStrictEqual(calls.map(t => [t.tool, t.ok, t.args]),
            [['logs', true, { n: 3 }], ['write', false, {}], [READ_TOOL, true, { id: 'r1', find: 'needle' }]]);
        assert.ok(calls[0].fullChars > 10000 && calls[0].chars < 3000);
    });

    it('does not save what read_result itself answers, nor a result that fits', async function () {
        const c = chatOf([says(call('1', 'logs')), says(call('2', READ_TOOL, { id: 'r1', offset: 0, limit: 5000 })), { role: 'assistant', content: 'x' }]);
        await runAgent({ chat: c.chat, toolset: toolsetOf(long), input: 'q', capChars: 1000, readResults: true });
        assert.ok(!/saved as "r2"/.test(last(c.seen[2])));
        const c2 = chatOf([says(call('1', 'logs')), { role: 'assistant', content: 'x' }]);
        await runAgent({ chat: c2.chat, toolset: toolsetOf('short'), input: 'q', capChars: 1000, readResults: true });
        assert.strictEqual(last(c2.seen[1]), 'short');
    });

    it('is as before without the option, and without a cap', async function () {
        for (const opts of [{ capChars: 1000 }, { capChars: 0, readResults: true }]) {
            const c = chatOf([says(call('1', 'logs')), { role: 'assistant', content: 'x' }]);
            await runAgent(Object.assign({ chat: c.chat, toolset: toolsetOf(long), input: 'q' }, opts));
            assert.deepStrictEqual(c.seen[0].tools.map(t => t.function.name), ['logs']);
            assert.ok(!/saved as/.test(last(c.seen[1])));
        }
    });
});
