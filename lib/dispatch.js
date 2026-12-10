'use strict';
// The dispatcher's routing: the tools the model chooses a route with, and what its answer means.
// One model call, no tool loop — the tools only say where the question goes:
//   transfer_to_<route>       hand the question over to one specialist, who answers it (handoff);
//   delegate({ route, task }) give specialists one task each; their answers are joined and summed up.
// A route without a description is never offered: the LibreChat lab showed that a model routes a
// target it knows only by name wrongly.

const { sanitizeName } = require('./tools');

const DELEGATE_TOOL = 'delegate';
const MAX_TASKS = 10;
const MODES = ['one', 'many', 'auto'];

// routes: [{ name, description }] in output order. Returns what the model gets and how to read
// its calls back. Output 0 is the dispatcher's own answer, so route i leaves on output i + 1.
function routingTools(routes, mode) {
    const m = MODES.includes(mode) ? mode : 'auto';
    const offered = [];
    const skipped = [];
    (routes || []).forEach((r, i) => {
        const name = String((r && r.name) || '').trim();
        const description = String((r && r.description) || '').trim();
        if (!name) skipped.push({ index: i, reason: 'has no name' });
        else if (!description) skipped.push({ index: i, name, reason: 'has no description' });
        else offered.push({ name, description, output: i + 1 });
    });
    const tools = [];
    const transfers = new Map();
    if (m !== 'many') {
        for (const r of offered) {
            let tool = sanitizeName('transfer_to_' + r.name.toLowerCase()).slice(0, 60);
            for (let i = 2; transfers.has(tool) || tool === DELEGATE_TOOL; i++) tool = tool.replace(/_\d+$/, '') + '_' + i;
            transfers.set(tool, r);
            tools.push({ type: 'function', function: {
                name: tool,
                description: 'Hand the question over to ' + r.name + ', who answers it: ' + r.description,
                parameters: { type: 'object', properties: {} }
            } });
        }
    }
    if (m !== 'one' && offered.length) {
        tools.push({ type: 'function', function: {
            name: DELEGATE_TOOL,
            description: 'Give one specialist a task. Call it once per specialist the question needs, in the same '
                + 'answer; the answers are summed up afterwards. Write each task so that it stands on its own: the '
                + 'specialist sees nothing else. The specialists:\n'
                + offered.map(r => '- ' + r.name + ': ' + r.description).join('\n'),
            parameters: {
                type: 'object',
                properties: {
                    route: { type: 'string', enum: offered.map(r => r.name), description: 'The specialist' },
                    task: { type: 'string', description: 'What this specialist should find out or do' }
                },
                required: ['route', 'task']
            }
        } });
    }
    return { mode: m, offered, skipped, tools, transfers };
}

// After the routing section the instructions end with.
function routingPrompt(routing) {
    if (!routing.offered.length) return '';
    const lines = ['', '', '## Routing'];
    if (routing.mode !== 'many') {
        lines.push('When one specialist can answer the question, hand it over with its transfer_to_ tool. Write no answer of your own first.');
    }
    if (routing.mode !== 'one') {
        lines.push('When the question needs several specialists, or it is unclear which one, call ' + DELEGATE_TOOL
            + ' once per specialist in the same answer.');
    }
    lines.push('Answer yourself only when no specialist is needed. Never say that you hand over without calling the tool.');
    return lines.join('\n');
}

function parseArgs(raw) {
    if (raw && typeof raw === 'object') return raw;
    try { return JSON.parse(raw || '{}') || {}; } catch { return {}; }
}

// message: the model's answer. Returns one of
//   { kind: 'answer', text }
//   { kind: 'handoff', route }
//   { kind: 'delegate', tasks: [{ route, task }] }   one per route; two tasks for one route are joined
//   { kind: 'refused', reason }
function decide(message, routing) {
    const calls = Array.isArray(message && message.tool_calls) ? message.tool_calls : [];
    const text = typeof (message && message.content) === 'string' ? message.content : '';
    if (!calls.length) return { kind: 'answer', text };

    const byName = new Map(routing.offered.map(r => [r.name, r]));
    const tasks = new Map();
    let handoff = null;
    for (const c of calls) {
        const name = c && c.function && c.function.name;
        if (name === DELEGATE_TOOL && routing.mode !== 'one') {
            const a = parseArgs(c.function.arguments);
            const r = byName.get(String(a.route || ''));
            const task = String(a.task || '').trim();
            if (!r || !task) continue;
            const earlier = tasks.get(r.name);
            tasks.set(r.name, { route: r, task: earlier ? earlier.task + '\n\n' + task : task });
        } else if (!handoff && routing.transfers.has(name)) {
            handoff = routing.transfers.get(name);
        }
    }
    if (tasks.size) {
        if (tasks.size > MAX_TASKS) {
            return { kind: 'refused', reason: 'The model asked for ' + tasks.size + ' specialists; at most ' + MAX_TASKS + ' are sent.' };
        }
        // In auto, one task is a handoff: the specialist gets the question and the conversation instead
        // of a task alone, and the answer skips the Join and the summing up. In 'many' the flow may have
        // no path for a handoff answer, so it stays a task.
        if (tasks.size === 1 && routing.mode === 'auto') {
            return { kind: 'handoff', route: [...tasks.values()][0].route, fromTask: true };
        }
        return { kind: 'delegate', tasks: [...tasks.values()] };
    }
    if (handoff) return { kind: 'handoff', route: handoff };
    // Calls, but none that names a route this dispatcher offers.
    return text ? { kind: 'answer', text } : { kind: 'refused', reason: 'The model called no route this dispatcher offers.' };
}

// What the summing-up agent gets after a Join: the question and each specialist's answer.
function joinedInput(question, answers) {
    const parts = Object.keys(answers).map(k => '## ' + k + '\n' + (typeof answers[k] === 'string'
        ? answers[k] : JSON.stringify(answers[k])));
    return 'The question: ' + question + '\n\nThe specialists answered:\n\n' + parts.join('\n\n');
}

module.exports = { routingTools, routingPrompt, decide, joinedInput, DELEGATE_TOOL, MAX_TASKS, MODES };
