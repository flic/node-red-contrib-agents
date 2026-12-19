'use strict';
// Server instructions: the text an MCP server gives in its initialize answer (`instructions`), about
// how its tools go together, and the MCP Client's own text about the same tools. They belong to the
// tools, so they come with them instead of as a Skill or Knowledge node of their own. The protocol
// calls the server's text a hint that "MAY be added to the system prompt", and clients such as
// Claude Code do so; so does an MCP Client unless it says otherwise (0.19.0):
//   prompt — always in the system prompt, as a knowledge block (the default, also for a node saved
//            before the choice existed);
//   skill  — a skill, loaded with load_skill when a task needs the tools;
//   off    — nothing.
// The text is the server's (unless the node leaves it out) followed by the node's own.
// An MCP Client offers it through node.agentServerInstructions(signal, agentCtx), which answers a
// promise of { mode, name, description, text, warning? }

const MODES = new Set(['off', 'skill', 'prompt']);
const MAX_CHARS = 20000;

function modeOf(value) {
    return MODES.has(value) ? value : 'prompt';
}

function defaultDescription(label) {
    return 'How the tools of ' + label + ' are used: load it before you use them.';
}

// The server's text and the node's own, as one; either may be empty.
function combine(served, own) {
    return [served, own].map(t => String(t || '').trim()).filter(Boolean).join('\n\n');
}

// The instructions as skills and knowledge blocks, for lib/skills.js and lib/knowledge.js to collect
// with the nodes' own. Empty text gives nothing: a server without instructions is common.
function fromServers(list) {
    const skills = [];
    const knowledge = [];
    const warnings = [];
    for (const s of list) {
        if (!s) continue;
        if (s.warning) warnings.push(s.warning);
        const full = String(s.text || '').trim();
        if (!full || !s.name) continue;
        const text = full.length > MAX_CHARS ? full.slice(0, MAX_CHARS) : full;
        if (text !== full) warnings.push('The instructions of ' + s.name + ' are ' + full.length + ' characters; the agent gets the first ' + MAX_CHARS);
        if (s.mode === 'prompt') knowledge.push({ name: s.name, text });
        else if (s.mode === 'skill') skills.push({ name: s.name, description: s.description || defaultDescription(s.name), instructions: text });
    }
    return { skills, knowledge, warnings };
}

module.exports = { MODES, MAX_CHARS, modeOf, defaultDescription, combine, fromServers };
