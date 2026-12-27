'use strict';
// Skills over MCP (0.29.0): the skills an MCP server offers next to its tools, through the extension
// io.modelcontextprotocol/skills (SEP-2640). skills/list gives one entry per skill — its URI, the
// frontmatter of its SKILL.md, and every file with size and SHA-256 digest — and resources/read a
// file. Nothing but the list is asked for until the model loads a skill, and nothing reaches the
// model that does not match its entry.
//
// Works on a raw source, the same for a remote server (lib/mcp-client.js) and one in this Node-RED
// (lib/tool-source.js):
//   { list(signal, opts) → entries, or null when the server offers no skills,
//     get(uri, signal) → entry, read(uri, signal) → resources/read contents }
//
// Left out: skills whose files are "dynamic", which have no digests to check against (the extension
// lets a client decline them), and resources/directory/read: a loaded skill comes with its file list.

const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const yaml = require('js-yaml');

const MAX_FILES = 512;                  // the extension's limits per skill
const MAX_BYTES = 16 * 1024 * 1024;

class SkillError extends Error {
    constructor(message, code) { super(message); this.name = 'SkillError'; this.code = code; }
}
// The content is not what the entry promised: the skill changed since, or worse.
const mismatch = message => new SkillError(message, 'skill_mismatch');

const rootOf = uri => uri.slice(0, uri.lastIndexOf('/') + 1);

// What keeps an entry from being used, or ''.
function entryProblem(e) {
    if (!e || typeof e !== 'object' || typeof e.uri !== 'string') return 'it has no URI';
    const f = e.frontmatter;
    if (!f || typeof f !== 'object' || typeof f.name !== 'string' || typeof f.description !== 'string' || !f.description.trim()) {
        return 'it has no name and description';
    }
    if (f.name.length > 64 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(f.name)) return 'its name is not a valid skill name';
    if (!e.uri.endsWith('/' + f.name + '/SKILL.md')) return 'its URI does not end with its name and SKILL.md';
    if (e.resources === 'dynamic') return 'its files have no digests to check ("dynamic")';
    if (!Array.isArray(e.resources)) return 'it does not list its files';
    if (e.resources.length > MAX_FILES) return 'it has more than ' + MAX_FILES + ' files';
    const seen = new Set();
    let bytes = 0;
    for (const r of e.resources) {
        if (!r || typeof r.uri !== 'string' || !r.uri.startsWith(rootOf(e.uri)) || seen.has(r.uri)) return 'its list of files is not valid';
        if (!Number.isInteger(r.size) || r.size < 0 || !/^sha256:[0-9a-f]{64}$/i.test(String(r.digest))) return 'a file has no valid size and SHA-256 digest';
        seen.add(r.uri);
        bytes += r.size;
    }
    if (!seen.has(e.uri)) return 'its list of files lacks SKILL.md';
    if (bytes > MAX_BYTES) return 'it is larger than 16 MiB';
    return '';
}

// A file's text out of a resources/read answer, once its size and digest match the entry's.
function verifiedText(entry, uri, contents) {
    const listed = entry.resources.find(r => r.uri === uri);
    if (!listed) throw mismatch('the skill has no file ' + uri);
    const c = (Array.isArray(contents) ? contents : []).find(x => x && x.uri === uri);
    if (!c || (typeof c.text !== 'string' && typeof c.blob !== 'string')) throw mismatch('the server did not give ' + uri);
    const bytes = typeof c.text === 'string' ? Buffer.from(c.text, 'utf8') : Buffer.from(c.blob, 'base64');
    if (bytes.length !== listed.size) throw mismatch(uri + ' is ' + bytes.length + ' bytes, not ' + listed.size + ' as listed');
    if ('sha256:' + crypto.createHash('sha256').update(bytes).digest('hex') !== listed.digest.toLowerCase()) {
        throw mismatch('the digest of ' + uri + ' does not match the listed one');
    }
    try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (!text.includes('\0')) return text;
    } catch { /* not text */ }
    throw new SkillError(uri + ' is not a text file', 'skill_not_text');
}

// SKILL.md without its frontmatter, which must be the entry's, field by field.
function bodyOf(entry, text) {
    const parts = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/.exec(text);
    if (!parts) throw mismatch('SKILL.md has no frontmatter');
    let front;
    // JSON_SCHEMA: a date stays text, as in the entry, which came as JSON.
    try { front = yaml.load(parts[1], { schema: yaml.JSON_SCHEMA }); } catch (e) { throw mismatch('the frontmatter of SKILL.md is not valid YAML: ' + (e.reason || e.message)); }
    if (!isDeepStrictEqual(front, entry.frontmatter)) throw mismatch('the frontmatter of SKILL.md is not the listed one');
    return String(parts[2] || '').trim();
}

function createSkillReader(raw) {
    async function get(uri, signal) {
        const entry = await raw.get(uri, signal);
        const problem = !entry || entry.uri !== uri ? 'the server answered with another skill' : entryProblem(entry);
        if (problem) throw new SkillError('The skill ' + uri + ' cannot be used: ' + problem, 'skill_invalid');
        return entry;
    }
    return {
        get,
        // The server's skills, and what is wrong with those that cannot be used; null when it offers none.
        async list(signal, opts) {
            const entries = await raw.list(signal, opts);
            if (!entries) return null;
            const skills = [];
            const problems = [];
            const seen = new Set();
            for (const e of entries) {
                const problem = entryProblem(e);
                if (problem) problems.push('The skill ' + ((e && e.uri) || '?') + ' cannot be used: ' + problem);
                else if (!seen.has(e.uri)) { seen.add(e.uri); skills.push(e); }
            }
            return { skills, problems };
        },
        // The instructions of a skill, with the entry they were checked against: the one given, or the
        // server's current one when the skill has changed since it was listed.
        async load(entry, signal) {
            const read = async e => ({ entry: e, text: bodyOf(e, verifiedText(e, e.uri, await raw.read(e.uri, signal))) });
            try {
                return await read(entry);
            } catch (e) {
                if (e.code !== 'skill_mismatch' && e.code !== -32602) throw e;
                return read(await get(entry.uri, signal));
            }
        },
        // The URI of a file by its path from the skill's directory, or its URI; undefined for one that
        // is not in the entry.
        resolve(entry, file) {
            const root = rootOf(entry.uri);
            const path = String(file || '').trim().replace(/^(\.\/)+/, '');
            const wanted = [path, root + path, root + encodeURI(path)];
            const r = entry.resources.find(x => wanted.includes(x.uri));
            return r && r.uri;
        },
        async file(entry, uri, signal) {
            if (!entry.resources.some(r => r.uri === uri)) throw mismatch('the skill has no file ' + uri);
            return verifiedText(entry, uri, await raw.read(uri, signal));
        }
    };
}

// The other files of a skill, as paths from its directory.
function filesOf(entry) {
    const root = rootOf(entry.uri);
    return entry.resources.filter(r => r.uri !== entry.uri).map(r => r.uri.slice(root.length));
}

module.exports = { createSkillReader, entryProblem, filesOf };
