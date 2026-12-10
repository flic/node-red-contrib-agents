'use strict';

const assert = require('node:assert');
const { sanitizeName, compileFilter, resultToText, capText, roundCaps, toModelContent, buildToolset } = require('../lib/tools');

const source = (label, tools, filter, calls) => ({
    label, filter,
    list: async () => tools,
    call: async (name, args) => { if (calls) calls.push([label, name, args]); return { content: [{ type: 'text', text: label + ':' + name }] }; }
});

describe('lib/tools', function () {
    it('sanitizes names to what function calling accepts', function () {
        assert.strictEqual(sanitizeName('arcane.list containers'), 'arcane_list_containers');
        assert.strictEqual(sanitizeName('x'.repeat(80)).length, 64);
    });

    it('filters by names and globs, with ! excluding', function () {
        const f = compileFilter('mcp_tool_*, list_*\n!list_secret');
        assert.ok(f('mcp_tool_call'));
        assert.ok(f('list_flows'));
        assert.ok(!f('list_secret'));
        assert.ok(!f('delete_flow'));
        assert.ok(compileFilter('')('anything'));
        assert.ok(!compileFilter('!delete_*')('delete_flow'));
        assert.ok(compileFilter('!delete_*')('get_flow'));
    });

    it('turns results into text: text joined, other parts named, structuredContent as fallback', function () {
        assert.strictEqual(resultToText({ content: [{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }] }),
            'a\n[image omitted]\nb');
        assert.strictEqual(resultToText({ content: [], structuredContent: { n: 1 } }), '{"n":1}');
        assert.strictEqual(toModelContent({ isError: true, content: [{ type: 'text', text: 'boom' }] }).text, 'Tool error: boom');
        assert.strictEqual(toModelContent({ content: [] }).text, '(empty result)');
    });

    it('caps long results with a note that says how long they were', function () {
        const { text, truncated } = capText('x'.repeat(100), 10);
        assert.ok(truncated);
        assert.ok(text.startsWith('x'.repeat(10) + '\n[Truncated'));
        assert.match(text, /was 100 characters/);
        assert.strictEqual(capText('short', 0).truncated, false);
    });

    it('shares a round\'s cap so that short results stay whole', function () {
        assert.deepStrictEqual(roundCaps([10, 500, 500], 110), [0, 50, 50]);
        assert.deepStrictEqual(roundCaps([10, 20], 100), [0, 0]);
        assert.deepStrictEqual(roundCaps([300, 100], 0), [0, 0]);
        assert.deepStrictEqual(roundCaps([24000, 24000, 24000, 6000], 40000), [11333, 11333, 11334, 0]);
    });

    it('puts a source\'s prefix before its tool names and calls the server with the tool\'s own name', async function () {
        const calls = [];
        const ts = await buildToolset([
            Object.assign(source('haven', [{ name: 'list_flows' }, { name: 'get_flow' }], '', calls), { prefix: 'nodered_haven' }),
            Object.assign(source('hemma', [{ name: 'list_flows' }], '', calls), { prefix: 'nodered hemma' }),
            source('arcane', [{ name: 'list_containers' }], '', calls)
        ]);
        assert.deepStrictEqual(ts.definitions.map(d => d.function.name),
            ['nodered_haven__list_flows', 'nodered_haven__get_flow', 'nodered_hemma__list_flows', 'list_containers']);
        assert.deepStrictEqual(ts.warnings, []);
        assert.deepStrictEqual(ts.catalog[1], { label: 'hemma', names: ['nodered_hemma__list_flows'] });
        await ts.invoke('nodered_hemma__list_flows', {}, {});
        assert.deepStrictEqual(calls, [['hemma', 'list_flows', {}]]);
    });

    it('builds one toolset from several sources, renaming clashes and routing calls back', async function () {
        const calls = [];
        const ts = await buildToolset([
            source('a', [{ name: 'get', description: 'A get', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }, { name: 'hidden' }], '!hidden', calls),
            source('b', [{ name: 'get' }], '', calls)
        ]);
        assert.deepStrictEqual(ts.definitions.map(d => d.function.name), ['get', 'get_2']);
        assert.deepStrictEqual(ts.definitions[1].function.parameters, { type: 'object', properties: {} });
        assert.strictEqual(ts.warnings.length, 1);
        const r = await ts.invoke('get_2', { q: 1 }, {});
        assert.strictEqual(r.content[0].text, 'b:get');
        assert.deepStrictEqual(calls, [['b', 'get', { q: 1 }]]);
        const unknown = await ts.invoke('nope', {}, {});
        assert.ok(unknown.isError);
    });

    it('runs without a source that cannot be listed, and says so', async function () {
        const ts = await buildToolset([
            { label: 'down', list: async () => { throw new Error('ECONNREFUSED'); }, call: async () => ({}) },
            source('up', [{ name: 'x' }])
        ]);
        assert.deepStrictEqual(ts.definitions.map(d => d.function.name), ['x']);
        assert.match(ts.warnings[0], /"down" is unavailable: ECONNREFUSED/);
    });
});
