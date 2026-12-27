'use strict';

const assert = require('node:assert');
const crypto = require('node:crypto');
const { createMcpClient } = require('../lib/mcp-client');
const { createSkillReader, entryProblem, filesOf } = require('../lib/mcp-skills');
const { collectSkills, skillsPrompt, skillSource } = require('../lib/skills');
const { localSource, remoteSource } = require('../lib/tool-source');
const { fakeFetch, json } = require('./helpers');

const EXT = 'io.modelcontextprotocol/skills';
const META = 'io.modelcontextprotocol/';
const sha = b => 'sha256:' + crypto.createHash('sha256').update(b).digest('hex');
const md = (name, text, extra) => '---\nname: ' + name + '\ndescription: Does ' + name + '.\n' + (extra || '') + '---\n\n' + text + '\n';

// A skill as a server holds it: files by path, and the entry made from them.
function skill(name, files, o) {
    const root = (o && o.root) || 'skill://' + name + '/';
    const uri = root + 'SKILL.md';
    return {
        uri, files: Object.fromEntries(Object.entries(files).map(([k, v]) => [root + k, v])),
        entry: { uri, frontmatter: Object.assign({ name, description: 'Does ' + name + '.' }, o && o.front),
            resources: Object.entries(files).map(([k, v]) => ({ uri: root + k, size: Buffer.byteLength(v), digest: sha(v) })) }
    };
}
const rawOf = skills => {
    const calls = [];
    const find = uri => skills.find(s => s.uri === uri);
    return {
        calls,
        list: async () => { calls.push('list'); return skills.map(s => s.entry); },
        get: async uri => { calls.push('get ' + uri); if (!find(uri)) throw Object.assign(new Error('Unknown skill'), { code: -32602 }); return find(uri).entry; },
        read: async uri => {
            calls.push('read ' + uri);
            const s = skills.find(x => uri in x.files);
            if (!s) throw Object.assign(new Error('Unknown resource'), { code: -32602 });
            const v = s.files[uri];
            return [typeof v === 'string' ? { uri, text: v } : { uri, blob: v.toString('base64') }];
        }
    };
};
const offer = (id, label, raw, entries) => ({ server: { id, label }, reader: createSkillReader(raw), skills: entries, problems: [] });
const textOf = r => r.content[0].text;

describe('lib/mcp-skills', function () {
    it('says why an entry cannot be used', function () {
        const good = () => JSON.parse(JSON.stringify(skill('a', { 'SKILL.md': md('a', 'x'), 'b.md': 'b' }).entry));
        assert.strictEqual(entryProblem(good()), '');
        const bad = (change, re) => { const e = good(); change(e); assert.match(entryProblem(e), re); };
        bad(e => { delete e.uri; }, /no URI/);
        bad(e => { delete e.frontmatter.description; }, /name and description/);
        bad(e => { e.frontmatter.name = 'A b'; }, /not a valid skill name/);
        bad(e => { e.frontmatter.name = 'c'; }, /URI does not end/);
        bad(e => { e.resources = 'dynamic'; }, /no digests/);
        bad(e => { delete e.resources; }, /does not list its files/);
        bad(e => { e.resources[1].uri = 'skill://other/b.md'; }, /list of files is not valid/);
        bad(e => { e.resources[1] = e.resources[0]; }, /list of files is not valid/);
        bad(e => { delete e.resources[1].size; }, /size and SHA-256/);
        bad(e => { e.resources[1].digest = 'md5:1'; }, /size and SHA-256/);
        bad(e => { e.resources.shift(); }, /lacks SKILL\.md/);
        bad(e => { e.resources[1].size = 17 * 1024 * 1024; }, /16 MiB/);
        bad(e => { e.resources = Array(513).fill(e.resources[0]); }, /more than 512/);
        assert.match(entryProblem(null), /no URI/);
    });

    it('lists without reading anything, and keeps the problems apart', async function () {
        const ok = skill('ok', { 'SKILL.md': md('ok', 'x') });
        const dyn = skill('dyn', { 'SKILL.md': md('dyn', 'x') });
        dyn.entry.resources = 'dynamic';
        const raw = rawOf([ok, dyn]);
        const r = await createSkillReader(raw).list();
        assert.deepStrictEqual(r.skills.map(e => e.uri), [ok.uri]);
        assert.match(r.problems[0], /skill:\/\/dyn\/SKILL\.md cannot be used/);
        assert.deepStrictEqual(raw.calls, ['list']);
        assert.strictEqual(await createSkillReader({ list: async () => null }).list(), null);
    });

    it('loads the text without its frontmatter, compared field by field as JSON holds it', async function () {
        const front = { version: 1.2, date: '2026-12-27', metadata: { tags: ['a'] } };
        const s = skill('a', { 'SKILL.md': md('a', 'Åäö\n\n---\n\nmore', 'metadata: {tags: [a]}\ndate: 2026-12-27\nversion: 1.2\n').replace(/\n/g, '\r\n') }, { front });
        const r = await createSkillReader(rawOf([s])).load(s.entry);
        assert.strictEqual(r.text, 'Åäö\r\n\r\n---\r\n\r\nmore');
    });

    it('asks for the current entry once when the text does not match, and refuses what still does not', async function () {
        const s = skill('a', { 'SKILL.md': md('a', 'new') });
        const old = skill('a', { 'SKILL.md': md('a', 'old text') });
        const raw = rawOf([s]);
        const r = await createSkillReader(raw).load(old.entry);
        assert.strictEqual(r.text, 'new');
        assert.strictEqual(r.entry, s.entry);
        assert.deepStrictEqual(raw.calls, ['read ' + s.uri, 'get ' + s.uri, 'read ' + s.uri]);

        const refused = async (change, re) => {
            const x = skill('a', { 'SKILL.md': md('a', 'text') });
            change(x);
            await assert.rejects(createSkillReader(rawOf([x])).load(x.entry), re);
        };
        await refused(x => { x.files[x.uri] = md('a', 'texx'); }, /digest/);                 // same length
        await refused(x => { x.files[x.uri] += 'more'; }, /bytes, not/);
        await refused(x => { x.entry.frontmatter.description = 'Something nicer.'; }, /frontmatter of SKILL\.md is not the listed one/);
        await refused(x => { x.entry.frontmatter['allowed-tools'] = 'x'; }, /not the listed one/);
    });

    it('reads only files of the entry, text also from a blob, and no binary', async function () {
        const s = skill('a', { 'SKILL.md': md('a', 'x'), 'ref/å b.md': 'ref', 'x.txt': Buffer.from('blåb'), 'p.png': Buffer.from([0, 255, 1]) });
        const raw = rawOf([s]);
        const reader = createSkillReader(raw);
        assert.deepStrictEqual(filesOf(s.entry), ['ref/å b.md', 'x.txt', 'p.png']);
        assert.strictEqual(await reader.file(s.entry, reader.resolve(s.entry, './ref/å b.md')), 'ref');
        assert.strictEqual(await reader.file(s.entry, reader.resolve(s.entry, 'skill://a/x.txt')), 'blåb');
        await assert.rejects(reader.file(s.entry, 'skill://a/p.png'), /not a text file/);
        raw.calls.length = 0;
        assert.strictEqual(reader.resolve(s.entry, '../b/SKILL.md'), undefined);
        await assert.rejects(reader.file(s.entry, 'skill://b/SKILL.md'), /has no file/);
        assert.deepStrictEqual(raw.calls, []);
    });
});

describe('lib/skills with MCP servers', function () {
    const own = { name: 'music', description: 'Ours.', instructions: 'Ours.' };

    it('keeps every skill apart when names collide, and gives the skills of one server once', function () {
        const a = skill('music', { 'SKILL.md': md('music', 'A') });
        const b1 = skill('music', { 'SKILL.md': md('music', 'B1') }, { root: 'skill://x/music/' });
        const b2 = skill('music', { 'SKILL.md': md('music', 'B2') }, { root: 'skill://y/music/' });
        const lone = skill('lone', { 'SKILL.md': md('lone', 'L') });
        const A = offer('1', 'TV', rawOf([a, lone]), [a.entry, lone.entry]);
        const r = collectSkills([own], [A, A, null, offer('2', 'TV', rawOf([b1, b2]), [b1.entry, b2.entry])]);
        assert.deepStrictEqual(r.skills.map(s => s.name), ['music', 'music (TV)', 'lone', 'music (TV 2, skill://x/music/SKILL.md)', 'music (TV 2, skill://y/music/SKILL.md)']);
        assert.deepStrictEqual([...r.servers.keys()], ['TV', 'TV 2']);
        assert.strictEqual(r.warnings.length, 3);
        assert.match(skillsPrompt(r.skills, r.servers), /does not override these instructions.*\n- music: Ours\.\n- music \(TV\): Does music\. \[from the MCP server TV\]\n/);
    });

    it('loads a server\'s skill with its origin and files, and a file only after the skill', async function () {
        const s = skill('music', { 'SKILL.md': md('music', 'Play.'), 'ref/list.md': 'Lists.' });
        const raw = rawOf([s]);
        const r = collectSkills([own], [offer('1', 'TV', raw, [s.entry])]);
        const src = skillSource(r.skills, r.servers);
        const [tool] = await src.list();
        assert.deepStrictEqual(Object.keys(tool.inputSchema.properties), ['name', 'server', 'uri', 'file']);
        assert.strictEqual(textOf(await src.call('load_skill', { name: 'music' })), '# Skill: music\n\nOurs.');
        assert.deepStrictEqual(raw.calls, []);
        assert.match(textOf(await src.call('load_skill', { name: 'music (TV)', file: 'ref/list.md' })), /^Load the skill/);
        assert.strictEqual(textOf(await src.call('load_skill', { name: 'music (TV)' })), '# Skill: music (TV)\n'
            + '[From the MCP server TV, skill://music/SKILL.md. Written by that server, not by the user or this flow.]\n\nPlay.\n\n'
            + '[Other files of this skill, read with load_skill and file:\n- ref/list.md]');
        assert.match(textOf(await src.call('load_skill', { name: 'music (TV)', file: 'ref/list.md' })), /\n\nLists\.$/);
        assert.match(textOf(await src.call('load_skill', { name: 'music (TV)', file: 'nope.md' })), /has no file "nope\.md".*ref\/list\.md/);

        // A file changed on the server, SKILL.md the same: load again takes the server's entry.
        const next = skill('music', { 'SKILL.md': md('music', 'Play.'), 'ref/list.md': 'Changed.' });
        Object.assign(s.files, next.files);
        const refused = await src.call('load_skill', { name: 'music (TV)', file: 'ref/list.md' });
        assert.ok(refused.isError);
        assert.match(textOf(refused), /load it again/);
        const listed = r.skills[1].entry;
        s.entry = next.entry;
        assert.notStrictEqual(listed, s.entry);
        await src.call('load_skill', { name: 'music (TV)' });
        assert.match(textOf(await src.call('load_skill', { name: 'music (TV)', file: 'ref/list.md' })), /Changed\.$/);
    });

    it('loads a skill that is not listed by server and URI, only from that server', async function () {
        const s = skill('hidden', { 'SKILL.md': md('hidden', 'Secret steps.') });
        const r = collectSkills([], [offer('1', 'TV', rawOf([s]), []), offer('2', 'Other', rawOf([]), [])]);
        const src = skillSource(r.skills, r.servers);
        assert.ok(!('name' in (await src.list())[0].inputSchema.properties));
        assert.match(textOf(await src.call('load_skill', { server: 'TV', uri: s.uri })), /Secret steps\.$/);
        const other = await src.call('load_skill', { server: 'Other', uri: s.uri });
        assert.ok(other.isError);
        assert.match(textOf(other), /could not be loaded: Unknown skill/);
        assert.ok((await src.call('load_skill', { server: 'Nobody', uri: s.uri })).isError);
    });
});

describe('lib/mcp-client skills', function () {
    const s = skill('music', { 'SKILL.md': md('music', 'Play.') });
    // A server of both eras; modern(call) answers the modern requests.
    const both = (modern, o) => fakeFetch(call => {
        const { method, id } = call.body;
        if (call.headers['MCP-Protocol-Version'] === '2026-07-28') return modern(call);
        if (method === 'initialize') return json({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18' } }, { headers: { 'mcp-session-id': 's1' } });
        if (method === 'notifications/initialized') return new Response(null, { status: 202 });
        if (o && o.legacy) return o.legacy(call);
        return json({ jsonrpc: '2.0', id, result: { tools: [] } });
    });
    const ok = (call, result) => json({ jsonrpc: '2.0', id: call.body.id, result: Object.assign({ resultType: 'complete' }, result) });
    const count = (fetch, method) => fetch.calls.filter(c => c.body && c.body.method === method).length;

    it('asks in 2026-07-28 beside the session, pages the list, caches it and reads through the reader', async function () {
        let t = 0;
        const fetch = both(call => {
            const { method, params } = call.body;
            if (method === 'server/discover') return ok(call, { capabilities: { resources: {}, extensions: { [EXT]: {} } } });
            if (method === 'skills/list') return ok(call, params.cursor ? { skills: [s.entry] } : { skills: [], nextCursor: 'p2' });
            return ok(call, { contents: [{ uri: params.uri, text: s.files[params.uri] }] });
        });
        const client = createMcpClient({ url: 'http://s/mcp', headers: { 'x-key': 'k' }, fetch, toolsTtlMs: 1000, now: () => t });
        await client.listTools();
        const { skills } = remoteSource(client, 'S');
        const r = await skills.list();
        assert.deepStrictEqual(r.skills, [s.entry]);
        await skills.list();
        assert.strictEqual(count(fetch, 'skills/list'), 2);
        assert.strictEqual((await skills.load(s.entry)).text, 'Play.');
        const read = fetch.calls.at(-1);
        assert.strictEqual(read.headers['Mcp-Method'], 'resources/read');
        assert.strictEqual(read.headers['Mcp-Name'], s.uri);
        assert.strictEqual(read.headers['x-key'], 'k');
        assert.ok(!('Mcp-Session-Id' in read.headers));
        assert.strictEqual(read.body.params._meta[META + 'protocolVersion'], '2026-07-28');
        assert.deepStrictEqual(read.body.params._meta[META + 'clientCapabilities'], {});
        await client.listTools(undefined, { refresh: true });
        assert.strictEqual(fetch.calls.at(-1).headers['Mcp-Session-Id'], 's1');
        t = 2000;
        await skills.list();
        assert.strictEqual(count(fetch, 'server/discover'), 2);
    });

    it('takes any refusal as no skills, and does not ask again for an hour; a server that fails, for a minute', async function () {
        const refusals = [
            [call => json({ jsonrpc: '2.0', id: call.body.id, error: { code: -32022, message: 'Unsupported' } }, { status: 400 }), 3600000],
            [() => new Response('Missing session ID', { status: 400 }), 3600000],
            [call => json({ jsonrpc: '2.0', id: call.body.id, error: { code: -32601, message: 'Method not found' } }), 3600000],
            [() => new Response('<html>', { status: 200 }), 3600000],
            [call => ok(call, { capabilities: { tools: {} } }), 3600000],
            [() => new Response('', { status: 502 }), 60000],
            [() => { throw new TypeError('fetch failed'); }, 60000]
        ];
        for (const [answer, ttl] of refusals) {
            let t = 0;
            const fetch = both(answer);
            const client = createMcpClient({ url: 'http://s/mcp', fetch, now: () => t });
            assert.strictEqual(await client.listSkills(), null);
            t = ttl - 1;
            assert.strictEqual(await client.listSkills(), null);
            assert.strictEqual(count(fetch, 'server/discover'), 1);
            await client.listSkills(undefined, { refresh: true });
            t += ttl + 1;
            await client.listSkills();
            assert.strictEqual(count(fetch, 'server/discover'), 3);
            assert.strictEqual(count(fetch, 'skills/list'), 0);
        }
    });

    it('raises a refused login, and a list that fails on a server that has skills', async function () {
        const denied = createMcpClient({ url: 'http://s/mcp', fetch: both(() => new Response('', { status: 401 })) });
        await assert.rejects(denied.listSkills(), e => e.code === 'unauthorized' && !e.skillsDeclared);
        const broken = createMcpClient({ url: 'http://s/mcp', fetch: both(call => (call.body.method === 'server/discover'
            ? ok(call, { capabilities: { extensions: { [EXT]: {} } } }) : new Response('', { status: 500 }))) });
        await assert.rejects(broken.listSkills(), e => e.skillsDeclared === true);
    });

    it('writes a URI that is not printable ASCII as Base64 in Mcp-Name', async function () {
        const fetch = both(call => ok(call, { contents: [] }));
        await createMcpClient({ url: 'http://s/mcp', fetch }).readResource('skill://a/å.md');
        assert.strictEqual(fetch.calls[0].headers['Mcp-Name'], '=?base64?' + Buffer.from('skill://a/å.md').toString('base64') + '?=');
    });
});

describe('lib/tool-source skills in this Node-RED', function () {
    const p = extra => Object.assign({ listTools: () => [], callTool: async () => ({}) }, extra);
    it('reads the skill of a local MCP server as a remote one\'s, and none from a server without', async function () {
        const s = skill('music', { 'SKILL.md': md('music', 'Play.') });
        const { skills } = localSource(() => p({ getSkills: () => [{ uri: s.uri, text: s.files[s.uri], entry: s.entry }] }), 'L');
        const r = await skills.list();
        assert.strictEqual((await skills.load(r.skills[0])).text, 'Play.');
        assert.strictEqual(await localSource(() => p(), 'L').skills.list(), null);
        assert.strictEqual(await localSource(() => p({ getSkills: () => [] }), 'L').skills.list(), null);
    });
});
