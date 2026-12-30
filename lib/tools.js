'use strict';
const { createToolIndex } = require('./tool-search');
const { opensWorld } = require('./tool-source');
// Tool sources → one toolset for the model. A source is anything that can list MCP-shaped tools
// ({ name, description, inputSchema }) and call one, answering an MCP tool result
// ({ content, isError, structuredContent }). Two kinds exist: a remote MCP server (lib/mcp-client)
// and the MCP tools deployed in this Node-RED (nodes/agent.js adapts the server node).

// OpenAI-compatible function names: letters, digits, _ and -, at most 64.
function sanitizeName(name) {
    const clean = String(name || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
    return clean || 'tool';
}

function globToRegExp(glob) {
    const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    return new RegExp('^' + escaped + '$');
}

// "a, b*, !b_secret": names or globs, comma- or newline-separated. Without an include pattern
// everything is included; a "!" pattern excludes and wins over an include.
function compileFilter(spec) {
    const parts = String(spec || '').split(/[,\n]/).map(s => s.trim()).filter(Boolean);
    const include = parts.filter(p => !p.startsWith('!')).map(globToRegExp);
    const exclude = parts.filter(p => p.startsWith('!')).map(p => globToRegExp(p.slice(1).trim()));
    return name => (include.length === 0 || include.some(r => r.test(name)))
        && !exclude.some(r => r.test(name));
}

// An MCP tool result as the text the model reads. Text parts are joined; other parts are named
// rather than dropped silently; structuredContent stands in when there is no text at all.
function resultToText(result) {
    if (result === null || result === undefined) return '';
    if (typeof result === 'string') return result;
    const parts = Array.isArray(result.content) ? result.content : [];
    const texts = [];
    for (const p of parts) {
        if (!p || typeof p !== 'object') continue;
        if (p.type === 'text') texts.push(String(p.text || ''));
        else if (p.type === 'resource' && p.resource && typeof p.resource.text === 'string') texts.push(p.resource.text);
        else if (p.type === 'resource_link') texts.push('[resource: ' + (p.uri || p.name || '') + ']');
        else texts.push('[' + (p.type || 'content') + ' omitted]');
    }
    if (!texts.length && result.structuredContent !== undefined) return JSON.stringify(result.structuredContent);
    return texts.join('\n');
}

// Long tool results are cut, with a note asking the model to narrow the call instead of guessing
// from a fragment. Measured in the A2A lab: an unfiltered container list was 217 000 tokens.
// round: { capChars, count } when the limit is a share of one round with several results.
// saved: the id the whole result is kept under for read_result (lib/result-store.js), when it is.
function capText(text, capChars, round, saved) {
    if (!capChars || text.length <= capChars) return { text, truncated: false };
    const limit = round && round.count > 1
        ? capChars + ' (' + round.capChars + ' for all ' + round.count + ' results of this round together)'
        : String(capChars);
    const note = '\n[Truncated by the agent: the result was ' + text.length + ' characters, the limit is '
        + limit + '. ' + (saved
            ? 'The whole result is saved as "' + saved + '": look for what you need with read_result, or ask for less.]'
            : 'Ask for less: filter (status, limit, compact), fewer calls at once, or split the question.]');
    return { text: text.slice(0, capChars) + note, truncated: true };
}

// The cap holds for one round of tool calls together: measured on haven (b5, 2026-12-09), no
// single result reached 40 000 characters, but twenty parallel calls in one round gave 84 700. The
// limit is shared out so that short results stay whole and the long ones split what is left.
// lengths: the characters of each result. Answers the limit for each, 0 where it stays whole.
function roundCaps(lengths, capChars) {
    const caps = lengths.map(() => 0);
    if (!capChars) return caps;
    const order = lengths.map((n, i) => i).sort((a, b) => lengths[a] - lengths[b]);
    let left = capChars;
    order.forEach((i, k) => {
        const share = Math.max(1, Math.floor(left / (order.length - k)));
        if (lengths[i] > share) caps[i] = share;
        left = Math.max(0, left - Math.min(lengths[i], share));
    });
    return caps;
}

function toModelContent(result, capChars) {
    const raw = resultToText(result);
    const isError = !!(result && typeof result === 'object' && result.isError);
    const { text, truncated } = capText(raw, capChars);
    return { text: (isError ? 'Tool error: ' : '') + (text || (isError ? 'unknown error' : '(empty result)')), isError, truncated };
}

function toParameters(schema) {
    if (schema && typeof schema === 'object' && !Array.isArray(schema)) {
        const s = Object.assign({}, schema);
        if (!s.type) s.type = 'object';
        if (s.type === 'object' && !s.properties) s.properties = {};
        return s;
    }
    return { type: 'object', properties: {} };
}

// sources: [{ label, list(signal) → tools[], call(name, args, ctx, signal) → result, filter }]
// Answers { definitions, invoke(modelName, args, ctx, signal), resolve(modelName), warnings,
//           pinned, catalog, search(query, names, limit) }:
//   pinned  — the model names of tools marked always (shown even with tool search);
//   confirm — the model names of tools a person must approve before each call;
//   catalog — [{ label, names }], the model names per source;
//   search  — lib/tool-search over the definitions, built the first time it is asked.
// opts.reserved: names the agent uses itself (search_tools); a tool by that name is renamed.
// opts.ctx: the run's caller and correlation id, for sources that answer per person (a login).
// source.prefix: put before each of its tool names, with "__".
// unavailable: what the model is told about sources that are missing for a reason it should
// pass on (a login the person has to make), not for a fault of the flow.
async function buildToolset(sources, signal, opts) {
    const definitions = [];
    const byName = new Map();
    const warnings = [];
    const pinned = new Set();
    const confirm = new Set();
    const openWorld = new Set();
    const catalog = [];
    const reserved = new Set((opts && opts.reserved) || []);
    const listOpts = opts && opts.ctx ? { ctx: opts.ctx } : undefined;
    const unavailable = [];
    for (const source of sources) {
        let tools;
        try {
            tools = await source.list(signal, listOpts);
        } catch (e) {
            // One unreachable server should not silence the others; the agent runs without it.
            // Without a person to act for (delegated access) nothing is wrong: the model is told, not the log.
            if (!e || e.code !== 'no_person') warnings.push('Tool source "' + source.label + '" is unavailable: ' + e.message);
            if (e && (e.code === 'login_required' || e.code === 'no_person')) unavailable.push(e.message);
            continue;
        }
        const allow = typeof source.filter === 'function' ? source.filter : compileFilter(source.filter);
        // A source's prefix tells the model which server a tool belongs to when several offer the
        // same names (three Node-RED Admin servers): nodered_hemma__list_flows. The server is
        // called with the tool's own name.
        const prefix = source.prefix ? sanitizeName(source.prefix).slice(0, 30) : '';
        const names = [];
        for (const t of tools || []) {
            if (!t || !t.name || !allow(t.name)) continue;
            let name = sanitizeName(prefix ? prefix + '__' + t.name : t.name);
            if (byName.has(name) || reserved.has(name)) {
                let i = 2;
                while (byName.has(name.slice(0, 60) + '_' + i) || reserved.has(name.slice(0, 60) + '_' + i)) i++;
                const renamed = name.slice(0, 60) + '_' + i;
                warnings.push('Tool "' + t.name + '" from "' + source.label + '" clashes with another source; offered as "' + renamed + '"');
                name = renamed;
            }
            byName.set(name, { source, originalName: t.name });
            names.push(name);
            if (t.always) pinned.add(name);
            if (t.confirm) confirm.add(name);
            if (opensWorld(t)) openWorld.add(name);
            definitions.push({
                type: 'function',
                function: {
                    name,
                    description: String(t.description || '').slice(0, 4000),
                    parameters: toParameters(t.inputSchema)
                }
            });
        }
        if (names.length) catalog.push({ label: source.label, names });
    }
    let index = null;
    return {
        definitions,
        warnings,
        unavailable,
        pinned,
        confirm,
        openWorld,
        catalog,
        search(query, names, limit) {
            if (!index) {
                index = createToolIndex(definitions.map(d => ({ name: d.function.name,
                    description: d.function.description, inputSchema: d.function.parameters })));
            }
            return index.search(query, { names, limit });
        },
        resolve: modelName => byName.get(modelName),
        async invoke(modelName, args, ctx, sig) {
            const entry = byName.get(modelName);
            if (!entry) return { isError: true, content: [{ type: 'text', text: 'Unknown tool: ' + modelName }] };
            return entry.source.call(entry.originalName, args, ctx, sig);
        }
    };
}

module.exports = { sanitizeName, compileFilter, resultToText, capText, roundCaps, toModelContent, toParameters, buildToolset };
