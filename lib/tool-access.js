'use strict';
// Which of a server's tools an agent may use. Stored on the tool node as
//   { mode: 'approved' | 'all', allow: [names], known: [names] }
// "approved" (the default) offers only the names in `allow`; `known` is every name the list
// showed when it was last saved, so a tool the server added since can be told apart from one
// that was seen and left unchecked — both are blocked, but the new one is worth a mention.
// "all" offers everything, tools added later included.

function normalize(access) {
    const a = access && typeof access === 'object' ? access : {};
    const names = v => Array.isArray(v) ? v.filter(n => typeof n === 'string' && n) : [];
    return { mode: a.mode === 'all' ? 'all' : 'approved', allow: names(a.allow), known: names(a.known) };
}

function createAccess(access) {
    const a = normalize(access);
    const allow = new Set(a.allow);
    const known = new Set(a.known);
    return {
        mode: a.mode,
        allows: name => a.mode === 'all' || allow.has(name),
        // tools: what the server offers now. Counts for the node's status.
        summarize(tools) {
            const names = (tools || []).map(t => t.name);
            const offered = names.filter(n => a.mode === 'all' || allow.has(n));
            const unreviewed = a.mode === 'all' ? [] : names.filter(n => !known.has(n));
            return { total: names.length, offered: offered.length, unreviewed };
        }
    };
}

// What a list shown for the first time starts with checked: the tools that say they only read.
// Everything else — writes, and tools that say nothing about it — waits for someone to check it.
function defaultAllow(tools) {
    return (tools || []).filter(t => t && t.readOnly === true).map(t => t.name);
}

function statusText(summary) {
    let text = summary.offered + ' of ' + summary.total + ' tools';
    if (summary.unreviewed.length) text += ', ' + summary.unreviewed.length + ' new not approved';
    return text;
}

module.exports = { normalize, createAccess, defaultAllow, statusText };
