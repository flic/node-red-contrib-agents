'use strict';

const assert = require('node:assert');
const { createAccess, defaultAllow, defaultConfirm, alwaysChecked, statusText, normalize } = require('../lib/tool-access');
const { readOnlyOf, describeTool, mayDestroy, opensWorld, localSource, withAccess, withClosedWorld } = require('../lib/tool-source');

const tools = names => names.map(name => ({ name }));

describe('lib/tool-access', function () {
    it('offers only approved tools, and counts tools added since as new', function () {
        const a = createAccess({ mode: 'approved', allow: ['get'], known: ['get', 'set'] });
        assert.ok(a.allows('get'));
        assert.ok(!a.allows('set'));
        assert.ok(!a.allows('added_later'));
        const s = a.summarize(tools(['get', 'set', 'added_later']));
        assert.deepStrictEqual(s, { total: 3, offered: 1, unreviewed: ['added_later'], always: 0, confirm: 0 });
        assert.strictEqual(statusText(s), '1 of 3 tools, 1 new not approved');
    });

    it('offers everything in mode all, later tools included', function () {
        const a = createAccess({ mode: 'all' });
        assert.ok(a.allows('anything'));
        assert.deepStrictEqual(a.summarize(tools(['x', 'y'])), { total: 2, offered: 2, unreviewed: [], always: 0, confirm: 0 });
    });

    it('defaults to approved with nothing allowed, and checks reading tools first', function () {
        assert.deepStrictEqual(normalize(undefined), { mode: 'approved', allow: [], known: [], always: [], confirm: [] });
        assert.ok(!createAccess(undefined).allows('x'));
        assert.deepStrictEqual(defaultAllow([{ name: 'r', readOnly: true }, { name: 'w', readOnly: false }, { name: 'u' }]), ['r']);
    });

    it('asks for confirmation only of approved tools, and suggests the ones that do not say they only read', function () {
        const a = createAccess({ allow: ['r', 'w'], known: ['r', 'w', 'x'], confirm: ['w', 'x'] });
        assert.strictEqual(a.confirm('w'), true);
        assert.strictEqual(a.confirm('x'), false);
        assert.strictEqual(a.confirm('r'), false);
        assert.strictEqual(statusText(a.summarize(tools(['r', 'w', 'x']))), '2 of 3 tools, 1 confirmed');
        assert.deepStrictEqual(defaultConfirm([{ name: 'r', readOnly: true }, { name: 'w', readOnly: false }, { name: 'u' }]), ['w', 'u']);
        // 0.20.0: a tool that says it only adds is not suggested; one that changes or removes is
        assert.deepStrictEqual(defaultConfirm([{ name: 'add', readOnly: false, destructive: false },
            { name: 'del', readOnly: false, destructive: true }]), ['del']);
        // a node saved before 0.7.0 confirms nothing
        assert.strictEqual(createAccess({ allow: ['w'], known: ['w'] }).confirm('w'), false);
    });
});

describe('the always column', function () {
    const marked = { name: 'm', upfront: true };
    const plain  = { name: 'p' };

    it('starts as the server marked its tools', function () {
        assert.strictEqual(alwaysChecked(marked, undefined), true);
        assert.strictEqual(alwaysChecked(marked, { known: [], always: [] }), true);
        assert.strictEqual(alwaysChecked(plain, { known: [], always: [] }), false);
    });

    it('keeps a saved choice, also against the mark', function () {
        assert.strictEqual(alwaysChecked(marked, { known: ['m'], always: [] }), false);
        assert.strictEqual(alwaysChecked(plain, { known: ['p'], always: ['p'] }), true);
    });

    it('suggests a marked tool the server added since', function () {
        assert.strictEqual(alwaysChecked(marked, { known: ['p'], always: [] }), true);
        assert.strictEqual(alwaysChecked(plain, { known: ['m'], always: [] }), false);
    });
});

describe('lib/tool-source', function () {
    it('reads anthropic/alwaysLoad as upfront, only when it is true', function () {
        const of = _meta => describeTool({ name: 't', _meta });
        assert.strictEqual(of({ 'anthropic/alwaysLoad': true }).upfront, true);
        for (const meta of [{ 'anthropic/alwaysLoad': false }, { 'anthropic/alwaysLoad': 'true' }, {}, null, undefined]) {
            assert.ok(!('upfront' in of(meta)), JSON.stringify(meta));
        }
    });


    it('reads readOnly from MCP annotations, provider metadata or access', function () {
        assert.strictEqual(readOnlyOf({ annotations: { readOnlyHint: true } }), true);
        assert.strictEqual(readOnlyOf({ readOnly: false }), false);
        assert.strictEqual(readOnlyOf({ access: 'read' }), true);
        assert.strictEqual(readOnlyOf({}), undefined);
    });

    it('carries MCP\'s other hints from annotations or provider metadata, and reads MCP\'s defaults when unsaid', function () {
        const remote = describeTool({ name: 'r', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } });
        assert.deepStrictEqual(remote, { name: 'r', description: '', inputSchema: undefined, readOnly: false, destructive: false, idempotent: true, openWorld: false });
        const local = describeTool({ name: 'l', readOnly: false, destructive: true, openWorld: true });
        assert.deepStrictEqual([local.destructive, local.idempotent, local.openWorld], [true, undefined, true]);
        assert.deepStrictEqual([mayDestroy(remote), mayDestroy(local), mayDestroy({ name: 'q' }), mayDestroy({ readOnly: true })],
            [false, true, true, false]);
        assert.deepStrictEqual([opensWorld(remote), opensWorld(local), opensWorld({ name: 'q' })], [false, true, true]);
    });

    it('counts unmarked tools as a closed system when the server node says so, and keeps what a tool says', async function () {
        const source = { label: 'x', instructions: async () => 'i', call: async () => ({ content: [] }),
            list: async () => [{ name: 'quiet' }, { name: 'web', openWorld: true }, { name: 'own', openWorld: false }] };
        const closed = withClosedWorld(source);
        assert.deepStrictEqual((await closed.list()).map(t => [t.name, t.openWorld]), [['quiet', false], ['web', true], ['own', false]]);
        assert.strictEqual(await closed.instructions(), 'i');
        assert.strictEqual(closed.label, 'x');
    });

    it('calls a local provider with the claims and turns its envelope into an MCP result', async function () {
        const seen = [];
        const provider = {
            listTools: opts => { seen.push(opts); return [{ name: 'a', readOnly: true, inputSchema: {} }, { name: 'b' }]; },
            callTool: async (name, args, claims) => name === 'a' ? { ok: true, text: 'A ' + claims.sub } : { ok: false, message: 'nope' }
        };
        const src = localSource(() => provider, 'p');
        assert.deepStrictEqual((await src.list()).map(t => [t.name, t.readOnly]), [['a', true], ['b', undefined]]);
        assert.deepStrictEqual(seen[0], { meta: true });
        assert.deepStrictEqual(await src.call('a', {}, { claims: { sub: 'u' } }), { content: [{ type: 'text', text: 'A u' }] });
        assert.strictEqual((await src.call('b', {}, {})).isError, true);
    });

    it('says when the provider is not deployed', async function () {
        await assert.rejects(localSource(() => undefined, 'p').list(), /not deployed/);
    });

    it('lists only approved tools and refuses a call to any other', async function () {
        const calls = [];
        const src = withAccess({
            label: 'p',
            list: async () => [{ name: 'ok' }, { name: 'blocked' }],
            call: async name => { calls.push(name); return { content: [] }; }
        }, createAccess({ allow: ['ok'], known: ['ok', 'blocked'] }));
        assert.deepStrictEqual((await src.list()).map(t => t.name), ['ok']);
        const r = await src.call('blocked', {}, {});
        assert.strictEqual(r.isError, true);
        assert.deepStrictEqual(calls, []);
    });

    it('marks approved tools as always, never one that is not approved', async function () {
        const a = createAccess({ allow: ['a', 'b'], known: ['a', 'b', 'c'], always: ['a', 'c'] });
        assert.strictEqual(a.always('a'), true);
        assert.strictEqual(a.always('c'), false);
        assert.strictEqual(statusText(a.summarize(tools(['a', 'b', 'c']))), '2 of 3 tools, 1 always');
        const src = withAccess({ label: 'p', list: async () => tools(['a', 'b', 'c']), call: async () => ({}) }, a);
        assert.deepStrictEqual((await src.list()).map(t => [t.name, !!t.always]), [['a', true], ['b', false]]);
        const c = withAccess({ label: 'p', list: async () => tools(['a', 'b']), call: async () => ({}) },
            createAccess({ allow: ['a', 'b'], always: ['a'], confirm: ['a', 'b'] }));
        assert.deepStrictEqual((await c.list()).map(t => [t.name, !!t.always, !!t.confirm]), [['a', true, true], ['b', false, true]]);
    });
});
