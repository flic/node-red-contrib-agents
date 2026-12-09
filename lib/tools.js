'use strict';
const { createToolIndex } = require('./tool-search');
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
function capText(text, capChars) {
    if (!capChars || text.length <= capChars) return { text, truncated: false };
    const note = '\n[Truncated by the agent: the result was ' + text.length + ' characters, the limit is '
        + capChars + '. Ask for less: filter (status, limit, compact) or split the question.]';
    return { text: text.slice(0, capChars) + note, truncated: true };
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
//   catalog — [{ label, names }], the model names per source;
//   search  — lib/tool-search over the definitions, built the first time it is asked.
// opts.reserved: names the agent uses itself (search_tools); a tool by that name is renamed.
// source.prefix: put before each of its tool names, with "__".
async function buildToolset(sources, signal, opts) {
    const definitions = [];
    const byName = new Map();
    const warnings = [];
    const pinned = new Set();
    const catalog = [];
    const reserved = new Set((opts && opts.reserved) || []);
    for (const source of sources) {
        let tools;
        try {
            tools = await source.list(signal);
        } catch (e) {
            // One unreachable server should not silence the others; the agent runs without it.
            warnings.push('Tool source "' + source.label + '" is unavailable: ' + e.message);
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
        pinned,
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

module.exports = { sanitizeName, compileFilter, resultToText, capText, toModelContent, toParameters, buildToolset };
