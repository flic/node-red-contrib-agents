'use strict';
// lib/conversation.js on a manual clock, and the Conversation nodes' own parts: the channel's
// instruction and the reply protocol.

const assert = require('node:assert');
const { createConversation } = require('../lib/conversation');
const { parseReply, PROTOCOL, RESET } = require('../lib/conversation-text');

function memStore() {
    const data = new Map();
    return {
        data,
        get: async k => data.get(k),
        set: async (k, v) => { if (v === undefined) data.delete(k); else data.set(k, v); },
        keys: async () => [...data.keys()]
    };
}

// Timers that run when the test moves the clock.
function manualClock(start) {
    let t = start || Date.parse('2026-12-10T10:00:00Z');
    let seq = 0;
    const timers = new Map();
    return {
        now: () => t,
        setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { at: t + ms, fn }); return id; },
        clearTimeout: id => timers.delete(id),
        async advance(ms) {
            const end = t + ms;
            for (;;) {
                const due = [...timers.entries()].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
                if (!due) break;
                timers.delete(due[0]);
                t = due[1].at;
                due[1].fn();
                await settle();
            }
            t = end;
            await settle();
        }
    };
}
const settle = () => new Promise(r => setImmediate(r));

function setup(opts) {
    const clock = manualClock();
    const store = memStore();
    const turns = [];
    const events = [];
    const conv = createConversation(Object.assign({ store, now: clock.now, setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout, timeZone: 'Europe/Stockholm', notesText: list => 'NOTES: ' + list.join(' | ') }, opts));
    const submit = (thread, line, extra) => conv.submit(Object.assign({ thread, text: line, msg: Object.assign({ n: line }, extra),
        sub: 'u', emit: m => turns.push(m), event: (kind, m) => events.push([kind, m.n]) }));
    // The agent answers the turn: Conversation Out with this payload.
    const answer = (m, payload) => conv.complete(Object.assign(m, { payload }));
    return { clock, store, conv, turns, events, submit, answer };
}

describe('lib/conversation', function () {
    it('batches a burst into one turn on its newest message, and takes one turn at a time per thread', async function () {
        const { clock, turns, submit, answer } = setup({ windowMs: 2500 });
        submit('a', 'hey');
        await clock.advance(1000);
        submit('a', 'wait');
        submit('b', 'other thread');
        await clock.advance(2400);
        assert.deepStrictEqual(turns.map(m => m.payload), []);
        await clock.advance(200);
        assert.deepStrictEqual(turns.map(m => [m.payload, m.n, m.conversation.thread]), [['hey\nwait', 'wait', 'a'], ['other thread', 'other thread', 'b']]);

        // While a's turn is open, lines wait for the next one.
        submit('a', 'one more');
        submit('a', 'and this');
        await clock.advance(5000);
        assert.strictEqual(turns.length, 2);
        assert.deepStrictEqual(await answer(turns[0], 'Hi.'), { written: true, closed: true });
        // The lines have waited longer than the window already: the next turn starts at once.
        await clock.advance(0);
        assert.deepStrictEqual(turns.map(m => m.payload).slice(2), ['one more\nand this']);
        assert.deepStrictEqual(turns[2].conversation.history.map(x => x.content), ['hey\nwait', 'Hi.']);
    });

    it('without a window, every message is a turn of its own, in order, one at a time', async function () {
        const { clock, turns, submit, answer } = setup({});
        submit('s', 'first', { _mcpCallId: 'c1' });
        submit('s', 'second', { _mcpCallId: 'c2' });
        await settle();
        assert.deepStrictEqual(turns.map(m => m._mcpCallId), ['c1']);
        await answer(turns[0], 'one');
        await clock.advance(0);
        assert.deepStrictEqual(turns.map(m => [m._mcpCallId, m.conversation.input]), [['c1', 'first'], ['c2', 'second']]);
        assert.deepStrictEqual(turns[1].conversation.history.map(x => x.content), ['first', 'one']);
        assert.strictEqual(turns[1].conversation.key, 'u:s');
    });

    it('starts a new session after silence and at the day\'s change, and keeps the thread one session without either', async function () {
        const { clock, turns, submit, answer } = setup({ idleMs: 30 * 60000, dayBoundary: true });
        submit('a', 'one');
        await settle();
        await answer(turns[0], 'ok');
        submit('a', 'two');
        await settle();
        assert.deepStrictEqual([turns[0].conversation.isNew, turns[1].conversation.isNew], [true, false]);
        assert.strictEqual(turns[0].conversation.id, turns[1].conversation.id);
        await answer(turns[1], 'ok');
        await clock.advance(31 * 60000);
        submit('a', 'three');
        await settle();
        assert.deepStrictEqual([turns[2].conversation.isNew, turns[2].conversation.reason, turns[2].conversation.history], [true, 'idle', []]);
        assert.notStrictEqual(turns[2].conversation.id, turns[1].conversation.id);
        await answer(turns[2], 'ok');
        await clock.advance(14 * 3600000);   // past midnight in Stockholm, within no idle limit... but idle too
        submit('a', 'four');
        await settle();
        assert.ok(['day', 'idle'].includes(turns[3].conversation.reason));

        const plain = setup({});
        plain.submit('mcp', 'q');
        await settle();
        assert.deepStrictEqual([plain.turns[0].conversation.id, plain.turns[0].conversation.key], ['mcp', 'u:mcp']);
    });

    it('lays notes in front of the next turn, once, and resets a thread with its memory', async function () {
        const { turns, submit, answer, conv, store } = setup({});
        conv.note('a', 'The washing machine is done.');
        submit('a', 'what?');
        await settle();
        assert.strictEqual(turns[0].payload, 'NOTES: The washing machine is done.\n\nwhat?');
        await answer(turns[0], 'The washing.');
        submit('a', 'thanks');
        await settle();
        assert.strictEqual(turns[1].payload, 'thanks');
        await answer(turns[1], 'You are welcome.');
        assert.ok(store.data.has('ftb-agents:conversation:u:a'));
        await conv.reset('a', 'u');
        assert.ok(!store.data.has('ftb-agents:conversation:u:a'));
        assert.ok(!store.data.has('ftb-agents:session:u:a'));
    });

    it('with memory off keeps turns and notes and writes nothing', async function () {
        const { turns, submit, answer, store } = setup({ memory: false });
        submit('a', 'q');
        await settle();
        assert.deepStrictEqual([turns[0].conversation.memory, turns[0].conversation.history], [false, []]);
        assert.deepStrictEqual(await answer(turns[0], 'a'), { written: false, closed: true });
        assert.deepStrictEqual([...store.data.keys()], ['ftb-agents:session:u:a']);
    });

    it('ends a turn nobody answers, and a late answer is written without closing the next turn', async function () {
        const { clock, turns, events, submit, answer } = setup({ timeoutMs: 1000 });
        submit('a', 'one');
        submit('a', 'two');
        await settle();
        await clock.advance(1000);
        assert.deepStrictEqual(events, [['timeout', 'one']]);
        assert.deepStrictEqual(turns.map(m => m.payload), ['one', 'two']);
        assert.deepStrictEqual(await answer(turns[0], 'late'), { written: true, closed: false });
        assert.deepStrictEqual(await answer(turns[1], 'in time'), { written: true, closed: true });
    });

    it('queues, rotates and remembers per caller and thread: two people on one thread do not wait for each other', async function () {
        const { turns, conv, store, answer } = setup({});
        const say = (caller, line) => conv.submit({ thread: 'mcp', text: line, msg: { n: line }, caller,
            emit: m => turns.push(m), event: () => {} });
        say('fredrik', 'mine');
        say('peggy', 'hers');
        await settle();
        assert.deepStrictEqual(turns.map(m => [m.payload, m.conversation.caller, m.conversation.key]),
            [['mine', 'fredrik', 'fredrik:mcp'], ['hers', 'peggy', 'peggy:mcp']]);
        assert.ok(conv.isOpen('mcp', 'fredrik') && conv.isOpen('mcp', 'peggy'));
        await answer(turns[1], 'to her');
        assert.ok(conv.isOpen('mcp', 'fredrik') && !conv.isOpen('mcp', 'peggy'));
        await answer(turns[0], 'to him');
        say('peggy', 'again');
        await settle();
        assert.deepStrictEqual(turns[2].conversation.history.map(x => x.content), ['hers', 'to her']);
        assert.ok(store.data.has('ftb-agents:session:fredrik:mcp') && store.data.has('ftb-agents:session:peggy:mcp'));
        await conv.reset('mcp', 'peggy');
        assert.ok(store.data.has('ftb-agents:conversation:fredrik:mcp'));
        assert.ok(!store.data.has('ftb-agents:conversation:peggy:mcp'));
    });

    it('a message without a thread is a turn at once, without memory, and keeps the caller', async function () {
        const { turns, conv } = setup({});
        conv.submit({ thread: '', text: 'q', msg: { conversation: { stale: true } }, sub: 'u', emit: m => turns.push(m), event: () => {} });
        conv.submit({ thread: '', text: 'r', msg: {}, caller: 'fredrik', emit: m => turns.push(m), event: () => {} });
        assert.deepStrictEqual(turns.map(m => [m.payload, m.conversation]), [
            ['q', { thread: '', caller: 'u', memory: false, history: [] }],
            ['r', { thread: '', caller: 'fredrik', memory: false, history: [] }]]);
        assert.deepStrictEqual(await conv.complete(turns[1]), { written: false, closed: false });
    });
});

describe('lib/conversation-text', function () {
    it('reads a leading reaction marker and silence, and leaves a marker in the text alone', function () {
        assert.deepStrictEqual(parseReply('[reagera: 👍] Klart.'), { react: '👍', text: 'Klart.' });
        assert.deepStrictEqual(parseReply('[react: ❤️]'), { react: '❤️', text: '' });
        assert.deepStrictEqual(parseReply('TYST'), { react: null, text: '' });
        assert.deepStrictEqual(parseReply('[reagera: 👍] silent'), { react: '👍', text: '' });
        assert.deepStrictEqual(parseReply('Write [reagera: 👍] first.'), { react: null, text: 'Write [reagera: 👍] first.' });
        assert.match(PROTOCOL, /\[react: 👍\][\s\S]*SILENT/);
        assert.strictEqual(RESET, 'The context is cleared. The next message starts over.');
    });
});
