'use strict';
// Confirmation before a tool call that changes something (nodes/agent.js, lib/agent-loop.js).
// What the person sees is written here from the call itself — tool, server and arguments — never
// by the model, which may have been talked into the call by text it read.

// "yes" in the languages the household writes, at the start of the message. A lookahead rather
// than \b: in a JavaScript RegExp without the u flag, ö is not a word character. A thumbs up says
// yes too, with any skin tone after it (👍🏻): it needs no word boundary. A thumbs down, like any
// other answer, cancels.
const DEFAULT_APPROVE = '^\\s*((ja|japp|yes|ok|okej|kör|godkänn|godkänt|approve|approved)(?=$|[\\s.,!:;])|👍)';

const DEFAULT_TEXT = '{agent} is waiting for your approval before making this call:\n{calls}\n'
    + 'Answer yes to make it; anything else cancels it. The request is valid for {minutes} minutes.';

const MAX_ARGS = 1000;

// The pattern a reply must match to approve; an invalid one falls back to the default.
function approvePattern(spec) {
    const source = String(spec || '').trim() || DEFAULT_APPROVE;
    try {
        return { re: new RegExp(source, 'i'), source, error: null };
    } catch (e) {
        return { re: new RegExp(DEFAULT_APPROVE, 'i'), source: DEFAULT_APPROVE, error: e.message };
    }
}

function argsText(args) {
    const text = JSON.stringify(args === undefined ? {} : args);
    return text.length > MAX_ARGS ? text.slice(0, MAX_ARGS) + '…' : text;
}

// calls: [{ tool, source, args }]
function callLines(calls) {
    return calls.map(c => '- `' + c.tool + '`' + (c.source ? ' (' + c.source + ')' : '') + ': `' + argsText(c.args) + '`')
        .join('\n');
}

function callsShort(calls) {
    return calls.map(c => c.tool + (c.source ? ' (' + c.source + ')' : '') + ' ' + argsText(c.args)).join('; ');
}

function renderRequest(template, { agent, calls, minutes }) {
    const text = String(template || '').trim() || DEFAULT_TEXT;
    return text.replace(/\{agent\}/g, agent).replace(/\{calls\}/g, callLines(calls))
        .replace(/\{minutes\}/g, String(minutes));
}

// The note the history gets when a waiting call was not made, so a later turn knows.
function notMadeNote(calls, reason) {
    const why = reason === 'expired' ? 'the approval request expired' : 'the user did not approve it';
    return '[Not done: ' + callsShort(calls) + ' — ' + why + '.]';
}

// msg.approval as a flow answers it: the request's id, and approved true or false.
function isApprovalAnswer(msg) {
    const a = msg && msg.approval;
    return !!a && typeof a === 'object' && typeof a.id === 'string' && typeof a.approved === 'boolean';
}

module.exports = { DEFAULT_APPROVE, DEFAULT_TEXT, approvePattern, renderRequest, callLines, notMadeNote, isApprovalAnswer };
