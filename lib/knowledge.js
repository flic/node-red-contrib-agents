'use strict';
// Knowledge: text an agent always has in its system prompt — facts about the household, the
// platform, the people it serves — the always-loaded counterpart of a skill, which the model loads
// only when a task needs it (lib/skills.js). A Knowledge node offers one through
// node.agentKnowledge(), which answers a promise of { name, text, warning? }.
//
// Read-only for the agent: it is a view of knowledge kept elsewhere, not a notebook the model
// writes in.

function stringify(value) {
    if (value === undefined || value === null) return '';
    if (typeof value === 'string') return value;
    return JSON.stringify(value, null, 2);
}

// The text to give the model, and what to say about it: { text, chars, empty, truncated }.
function readKnowledge(value, maxChars) {
    const full = stringify(value).trim();
    const truncated = maxChars > 0 && full.length > maxChars;
    return { text: truncated ? full.slice(0, maxChars) : full, chars: full.length, empty: !full, truncated };
}

// The blocks that are not empty, first one kept when two share a name, in the order the agent lists them.
function collectKnowledge(list) {
    const blocks = [];
    const warnings = [];
    const names = new Set();
    for (const k of list) {
        if (!k || !k.name) continue;
        if (k.warning) warnings.push(k.warning);
        if (names.has(k.name)) {
            warnings.push('Two knowledge nodes are named "' + k.name + '"; the agent gets the first one');
            continue;
        }
        names.add(k.name);
        if (k.text) blocks.push(k);
    }
    return { blocks, warnings };
}

// Added right after the instructions, before the flow's context and the list of skills.
function knowledgePrompt(blocks) {
    return blocks.map(b => '\n\n## ' + b.name + '\n\n' + b.text).join('');
}

module.exports = { readKnowledge, collectKnowledge, knowledgePrompt };
