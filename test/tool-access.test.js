'use strict';

const assert = require('node:assert');
const { createAccess, defaultAllow, defaultConfirm, statusText, normalize } = require('../lib/tool-access');
const { readOnlyOf, localSource, withAccess } = require('../lib/tool-source');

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
        // a node saved before 0.7.0 confirms nothing
        assert.strictEqual(createAccess({ allow: ['w'], known: ['w'] }).confirm('w'), false);
    });
});

describe('lib/tool-source', function () {
    it('reads readOnly from MCP annotations, provider metadata or access', function () {
        assert.strictEqual(readOnlyOf({ annotations: { readOnlyHint: true } }), true);
        assert.strictEqual(readOnlyOf({ readOnly: false }), false);
        assert.strictEqual(readOnlyOf({ access: 'read' }), true);
        assert.strictEqual(readOnlyOf({}), undefined);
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
