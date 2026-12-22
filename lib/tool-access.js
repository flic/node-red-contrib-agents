'use strict';
// Which of a server's tools an agent may use. Stored on the tool node as
//   { mode: 'approved' | 'all', allow: [names], known: [names], always: [names], confirm: [names] }
// "approved" (the default) offers only the names in `allow`; `known` is every name the list
// showed when it was last saved, so a tool the server added since can be told apart from one
// that was seen and left unchecked — both are blocked, but the new one is worth a mention.
// "all" offers everything, tools added later included. `always` are the offered tools the model
// sees even when the agent uses tool search; the others are found with search_tools. `confirm` are
// the offered tools a person must approve before each call (nodes/agent.js): a node saved before
// 0.7.0 has none, and the editor suggests the tools that may change or remove something.

const { mayDestroy } = require('./tool-source');

function normalize(access) {
    const a = access && typeof access === 'object' ? access : {};
    const names = v => Array.isArray(v) ? v.filter(n => typeof n === 'string' && n) : [];
    return { mode: a.mode === 'all' ? 'all' : 'approved', allow: names(a.allow), known: names(a.known),
        always: names(a.always), confirm: names(a.confirm) };
}

function createAccess(access) {
    const a = normalize(access);
    const allow = new Set(a.allow);
    const known = new Set(a.known);
    const always = new Set(a.always);
    const confirm = new Set(a.confirm);
    const allows = name => a.mode === 'all' || allow.has(name);
    return {
        mode: a.mode,
        allows,
        always: name => allows(name) && always.has(name),
        confirm: name => allows(name) && confirm.has(name),
        // tools: what the server offers now. Counts for the node's status.
        summarize(tools) {
            const names = (tools || []).map(t => t.name);
            const offered = names.filter(n => a.mode === 'all' || allow.has(n));
            const unreviewed = a.mode === 'all' ? [] : names.filter(n => !known.has(n));
            const pinned = offered.filter(n => always.has(n)).length;
            const confirmed = offered.filter(n => confirm.has(n)).length;
            return { total: names.length, offered: offered.length, unreviewed, always: pinned, confirm: confirmed };
        }
    };
}

// What a list shown for the first time starts with checked: the tools that say they only read.
// Everything else — writes, and tools that say nothing about it — waits for someone to check it.
function defaultAllow(tools) {
    return (tools || []).filter(t => t && t.readOnly === true).map(t => t.name);
}

// What the editor suggests for confirmation: the tools that may change or remove what is there —
// not those that say they only read, nor (0.20.0) those that say they only add (destructiveHint
// false). A tool that says nothing is suggested.
function defaultConfirm(tools) {
    return (tools || []).filter(mayDestroy).map(t => t.name);
}

// Whether the editor shows Always checked for a tool: the server's mark (upfront) in a list shown
// for the first time and for a tool added since, otherwise what was saved — so unchecking a marked
// tool holds, and nothing changes until the node is saved.
function alwaysChecked(tool, access) {
    const a = normalize(access);
    return a.known.includes(tool.name) ? a.always.includes(tool.name) : tool.upfront === true;
}

function statusText(summary) {
    let text = summary.offered + ' of ' + summary.total + ' tools';
    if (summary.always) text += ', ' + summary.always + ' always';
    if (summary.confirm) text += ', ' + summary.confirm + ' confirmed';
    if (summary.unreviewed.length) text += ', ' + summary.unreviewed.length + ' new not approved';
    return text;
}

module.exports = { normalize, createAccess, defaultAllow, defaultConfirm, alwaysChecked, statusText };
