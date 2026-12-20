'use strict';
// The dispatcher's routing: the tools the model chooses a route with, and what its answer means.
// One model call, no tool loop, and a call it must make — the tools only say where the question goes:
//   transfer_to_<route>       hand the question over to one specialist, who answers it (handoff);
//   delegate({ route, task }) give specialists one task each; their answers are summed up (an
//                             orchestrator only);
//   generalist                no specialist: the question goes to the generalist, the agent that answers
//                             the rest, as a switch node's "otherwise".
// Other is a route as well (0.12.0): it has a description, so delegate can give it a task beside the
// specialists — a general agent with web search, say. It stays the default: what names no route, a
// timeout or an error goes there.
// The dispatcher never answers itself: what answers is an agent, with tools, skills and progress.
// A route without a description is never offered: the LibreChat lab showed that a model routes a
// target it knows only by name wrongly.

const { sanitizeName } = require('./tools');

const DELEGATE_TOOL = 'delegate';
// The built-in route ("other" before 0.24.0; the config field is still called other).
const OTHER_TOOL = 'generalist';
const OTHER_DEFAULT = 'General questions, explanations, arithmetic, writing help, and anything none of the specialists covers.';
const MAX_TASKS = 10;
const MODES = ['one', 'many', 'auto'];

// routes: [{ name, description }] in output order; other: what the generalist handles (OTHER_DEFAULT
// when empty). Returns what the model gets and how to read its calls back. Outputs here count from the
// generalist (0), so route i is i + 1; the dispatcher puts its answer and progress outputs before them.
function routingTools(routes, mode, other) {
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
            for (let i = 2; transfers.has(tool) || tool === DELEGATE_TOOL || tool === OTHER_TOOL; i++) tool = tool.replace(/_\d+$/, '') + '_' + i;
            transfers.set(tool, r);
            tools.push({ type: 'function', function: {
                name: tool,
                description: 'Hand the question over to ' + r.name + ', who answers it: ' + r.description,
                parameters: { type: 'object', properties: {} }
            } });
        }
    }
    const otherDescription = String(other || '').trim() || OTHER_DEFAULT;
    // The generalist as a route for delegate: after the specialists, named as the default it is. A route
    // the user named "generalist" keeps the name, and the generalist is then not offered as a task.
    const otherRoute = offered.some(r => r.name === OTHER_TOOL) ? null
        : { name: OTHER_TOOL, description: otherDescription, output: 0, isOther: true };
    const taskRoutes = otherRoute ? offered.concat(otherRoute) : offered;
    if (m !== 'one' && offered.length) {
        tools.push({ type: 'function', function: {
            name: DELEGATE_TOOL,
            description: 'Give one specialist a task. Call it once per specialist the question needs, in the same '
                + 'answer; the answers are summed up afterwards. Write each task so that it stands on its own: the '
                + 'specialist sees nothing else. The specialists:\n'
                + offered.map(r => '- ' + r.name + ': ' + r.description).join('\n')
                + (otherRoute ? '\n- ' + OTHER_TOOL + ' (the default, for a part none of the others covers): ' + otherDescription : ''),
            parameters: {
                type: 'object',
                properties: {
                    route: { type: 'string', enum: taskRoutes.map(r => r.name), description: 'The specialist' },
                    task: { type: 'string', description: 'What this specialist should find out or do' }
                },
                required: ['route', 'task']
            }
        } });
    }
    tools.push({ type: 'function', function: {
        name: OTHER_TOOL,
        description: 'No specialist is needed: the question goes, as asked, to the one who answers the rest. '
            + 'It handles: ' + otherDescription,
        parameters: { type: 'object', properties: {} }
    } });
    return { mode: m, offered, skipped, tools, transfers, other: otherDescription, otherRoute, taskRoutes };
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
            + ' once per specialist in the same answer.'
            + (routing.otherRoute ? ' A part none of them covers can be a task for ' + OTHER_TOOL + ', the default; give it one only for such a part.' : ''));
    }
    lines.push('When no specialist is needed, call ' + OTHER_TOOL + '. You never answer the question yourself: always call a tool, and write nothing else.');
    return lines.join('\n');
}

function parseArgs(raw) {
    if (raw && typeof raw === 'object') return raw;
    try { return JSON.parse(raw || '{}') || {}; } catch { return {}; }
}

// message: the model's answer. Returns one of
//   { kind: 'handoff', route }
//   { kind: 'delegate', tasks: [{ route, task }] }   one per route; two tasks for one route are joined
//   { kind: 'other', reason? }                       reason when it is a fallback, not the model's choice
// A task for the generalist goes beside the specialists'; the generalist alone in auto is the question
// as asked, as a handoff is. Tasks win over the generalist tool when the model calls both.
function decide(message, routing) {
    const calls = Array.isArray(message && message.tool_calls) ? message.tool_calls : [];
    if (!calls.length) return { kind: 'other', reason: 'The model chose no route.' };

    const byName = new Map((routing.taskRoutes || routing.offered).map(r => [r.name, r]));
    const tasks = new Map();
    let handoff = null;
    let other = false;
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
        } else if (name === OTHER_TOOL) {
            other = true;
        }
    }
    if (tasks.size) {
        if (tasks.size > MAX_TASKS) {
            return { kind: 'other', reason: 'The model asked for ' + tasks.size + ' specialists; at most ' + MAX_TASKS + ' are sent.' };
        }
        // In auto, one task is a handoff: the specialist gets the question and the conversation instead
        // of a task alone, and the answer skips the Join and the summing up. In 'many' the flow may have
        // no path for a handoff answer, so it stays a task.
        if (tasks.size === 1 && routing.mode === 'auto') {
            const only = [...tasks.values()][0].route;
            return only.isOther ? { kind: 'other' } : { kind: 'handoff', route: only, fromTask: true };
        }
        return { kind: 'delegate', tasks: [...tasks.values()] };
    }
    if (handoff) return { kind: 'handoff', route: handoff };
    if (other) return { kind: 'other' };
    // Calls, but none that names a route this dispatcher offers.
    return { kind: 'other', reason: 'The model called no route this dispatcher offers.' };
}

// What the summing-up agent gets after a Join: the question and each specialist's answer.
function joinedInput(question, answers) {
    const parts = Object.keys(answers).map(k => '## ' + k + '\n' + (typeof answers[k] === 'string'
        ? answers[k] : JSON.stringify(answers[k])));
    return 'The question: ' + question + '\n\nThe specialists answered:\n\n' + parts.join('\n\n');
}

// ── The orchestrator's later rounds (0.21.0) ──────────────────────────────────────────────
// After the first round, when a specialist handed the question back (report_back) or several answered,
// the dispatcher's model chooses again: more tasks (delegate, as in the first round) or sum_up — the
// answers go as one task to the route that sums up, an agent with the persona. The dispatcher still
// never writes an answer of its own.
const SUM_UP_TOOL = 'sum_up';

function coordinatorTools(routing) {
    const routes = routing.taskRoutes || routing.offered;
    return [
        { type: 'function', function: {
            name: DELEGATE_TOOL,
            description: 'Give one specialist a task: what is still missing. Call it once per specialist, in the same '
                + 'answer. Write each task so that it stands on its own, with what is already known that it needs: '
                + 'the specialist sees nothing else. The specialists:\n'
                + routes.map(r => '- ' + r.name + ': ' + r.description).join('\n'),
            parameters: {
                type: 'object',
                properties: {
                    route: { type: 'string', enum: routes.map(r => r.name), description: 'The specialist' },
                    task: { type: 'string', description: 'What this specialist should find out or do' }
                },
                required: ['route', 'task']
            }
        } },
        { type: 'function', function: {
            name: SUM_UP_TOOL,
            description: 'The answers are enough, or nothing more can be found with these specialists: they are '
                + 'summed up into the answer, with what is still missing said plainly.',
            parameters: { type: 'object', properties: {} }
        } }
    ];
}

// The rounds so far, for the model: each task, its answer, and what the specialist said is missing.
function roundsText(question, answers) {
    const parts = answers.map(a => '## ' + a.route + (a.task && a.task !== question ? ' (task: ' + oneLine(a.task) + ')' : '')
        + '\n' + (a.text || '(no answer)') + (a.report ? '\n\nHanded back. Missing: ' + a.report.missing : ''));
    return 'The question: ' + question + '\n\nThe specialists so far:\n\n' + parts.join('\n\n');
}

function coordinatorPrompt() {
    return '\n\n## Coordinating\n'
        + 'You own this question until it is answered. Below are the specialists\' answers so far. When one handed '
        + 'the question back, give what is missing to the specialist that can do it, with ' + DELEGATE_TOOL + '. '
        + 'Never give a specialist the same task again, nor a task it handed back. When the answers are enough, or '
        + 'no specialist can do what is missing, call ' + SUM_UP_TOOL + '. Always call a tool, and write nothing else.';
}

function oneLine(text) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    return t.length > 200 ? t.slice(0, 197) + '…' : t;
}

// message: the model's answer in a later round. Returns { kind: 'delegate', tasks } or { kind: 'sum_up', reason? }.
// A task the question already had (same route, same text) is dropped, so a round cannot repeat itself.
function decideNext(message, routing, earlier) {
    const calls = Array.isArray(message && message.tool_calls) ? message.tool_calls : [];
    const byName = new Map((routing.taskRoutes || routing.offered).map(r => [r.name, r]));
    const seen = new Set((earlier || []).map(a => a.route + '\u0000' + String(a.task || '').trim()));
    const tasks = new Map();
    let sumUp = false;
    for (const c of calls) {
        const name = c && c.function && c.function.name;
        if (name === SUM_UP_TOOL) { sumUp = true; continue; }
        if (name !== DELEGATE_TOOL) continue;
        const a = parseArgs(c.function.arguments);
        const r = byName.get(String(a.route || ''));
        const task = String(a.task || '').trim();
        if (!r || !task || seen.has(r.name + '\u0000' + task)) continue;
        const prev = tasks.get(r.name);
        tasks.set(r.name, { route: r, task: prev ? prev.task + '\n\n' + task : task });
    }
    if (tasks.size && tasks.size <= MAX_TASKS) return { kind: 'delegate', tasks: [...tasks.values()] };
    if (sumUp) return { kind: 'sum_up' };
    return { kind: 'sum_up', reason: tasks.size ? 'too many tasks' : 'no new task' };
}

module.exports = { routingTools, routingPrompt, decide, joinedInput, coordinatorTools, coordinatorPrompt, roundsText, decideNext,
    DELEGATE_TOOL, OTHER_TOOL, SUM_UP_TOOL, OTHER_DEFAULT, MAX_TASKS, MODES };
