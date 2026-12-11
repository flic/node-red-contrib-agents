'use strict';

const assert = require('node:assert');
const { windowTurns, repair, keep, createSessionStore } = require('../lib/memory');

const u = c => ({ role: 'user', content: c });
const a = c => ({ role: 'assistant', content: c });
const call = (id, content) => ({ role: 'assistant', content: content || null, tool_calls: [{ id, type: 'function', function: { name: 't', arguments: '{}' } }] });
const res = id => ({ role: 'tool', tool_call_id: id, content: 'r' });

function memStore() {
    const data = new Map();
    return {
        data,
        get: async k => data.get(k),
        set: async (k, v) => { if (v === undefined) data.delete(k); else data.set(k, v); },
        keys: async () => [...data.keys()]
    };
}

describe('lib/memory', function () {
    it('keeps whole turns from the n-th last user message', function () {
        const m = [u('1'), a('1'), u('2'), call('c'), res('c'), a('2'), u('3'), a('3')];
        assert.deepStrictEqual(windowTurns(m, 2), m.slice(2));
        assert.deepStrictEqual(windowTurns(m, 10), m);
    });

    it('drops tool calls without results and results without calls', function () {
        const m = [u('1'), call('c1', 'thinking'), u('2'), res('zz'), call('c2'), res('c2'), a('ok')];
        assert.deepStrictEqual(repair(m), [u('1'), a('thinking'), u('2'), call('c2'), res('c2'), a('ok')]);
    });

    it('keeps questions and final answers only', function () {
        assert.deepStrictEqual(keep([u('q'), call('c'), res('c'), a('answer')]), [u('q'), a('answer')]);
    });

    it('keeps the loaded tools per agent, merged across turns, and drops the list from before 0.9.0', async function () {
        const store = memStore();
        const s = createSessionStore(store, {});
        store.data.set('session:x', { updated: Date.now(), messages: [u('q'), a('a')], tools: ['old'] });
        assert.deepStrictEqual((await s.loadState('x')).tools, {});
        await s.append('x', await s.load('x'), [u('2'), a('2')], { arc: ['list_containers', 'list_containers'] });
        await s.append('x', await s.load('x'), [u('3'), a('3')], { nr: ['get_flows'], other: [] });
        assert.deepStrictEqual((await s.loadState('x')).tools, { arc: ['list_containers'], nr: ['get_flows'] });
    });

    it('stores per session, windows on save, and forgets after the TTL', async function () {
        let t = 0;
        const store = memStore();
        const s = createSessionStore(store, { maxTurns: 2, ttlMs: 1000, now: () => t });
        await s.append('x', [], [u('1'), a('1')]);
        await s.append('x', await s.load('x'), [u('2'), call('c'), res('c'), a('2')]);
        await s.append('x', await s.load('x'), [u('3'), a('3')]);
        assert.deepStrictEqual(await s.load('x'), [u('2'), a('2'), u('3'), a('3')]);
        assert.deepStrictEqual(await s.load('other'), []);
        t = 5000;
        assert.deepStrictEqual(await s.load('x'), []);
        assert.strictEqual(await s.prune(), 1);
        assert.strictEqual(store.data.size, 0);
    });

    it('keeps one call waiting for approval, through later turns, and says when it has expired', async function () {
        let t = 0;
        const s = createSessionStore(memStore(), { now: () => t });
        assert.strictEqual(await s.getPending('x'), null);
        await s.setPending('x', { id: 'p1', expiresAt: 100 });
        await s.append('x', [], [u('q'), a('answer')]);
        assert.deepStrictEqual(await s.load('x'), [u('q'), a('answer')]);
        assert.deepStrictEqual(await s.getPending('x'), { id: 'p1', expiresAt: 100, expired: false });
        t = 200;
        assert.strictEqual((await s.getPending('x')).expired, true);
        await s.clearPending('x');
        assert.strictEqual(await s.getPending('x'), null);
        assert.deepStrictEqual(await s.load('x'), [u('q'), a('answer')]);
    });
});
