'use strict';
// The trace's events (lib/trace.js) as spans: one trace per question, for OpenTelemetry (lib/otel.js).
//
//   the question      Conversation In to Conversation Out; without them the dispatcher or the agent
//     a choice        the dispatcher, with its model call
//     an agent's run  with its model calls and tool calls
//
// Free of the OpenTelemetry libraries, so it can be tested on its own. The attributes are OpenInference's
// (Phoenix, and others read them), with the names of OpenTelemetry's GenAI conventions beside them.
//
// The ids of the trace and of its root come from the question's id: what a question does can then be sent
// as it happens, before the root is known to have ended, and nothing has to be kept but when it began.

const crypto = require('node:crypto');

const KEEP_MS = 3600000;
const digest = text => crypto.createHash('sha256').update(String(text)).digest('hex');
const traceIdOf = question => digest(question).slice(0, 32);
const rootIdOf = question => digest(question + '|root').slice(0, 16);
const newId = () => crypto.randomBytes(8).toString('hex');
const json = v => (typeof v === 'string' ? v : JSON.stringify(v));

function clean(o) {
    const out = {};
    for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') out[k] = v;
    return out;
}
const metadata = o => { const c = clean(o); return Object.keys(c).length ? JSON.stringify(c) : undefined; };

function createTranslator() {
    // question → { start, turn, ended, error }: when it began, and — an hour after — that it has ended,
    // so that a late approval's run joins its question instead of starting a new one.
    const known = new Map();

    const span = (question, o) => ({ traceId: traceIdOf(question), spanId: o.spanId || newId(), parentId: o.parentId, name: o.name || o.kind,
        kind: o.kind, start: o.start, end: Math.max(o.start, o.end), error: o.error, attributes: clean(o.attributes) });

    function modelSpan(question, parentId, r) {
        const start = Date.parse(r.start);
        const u = r.usage || {};
        const total = u.prompt_tokens === undefined ? undefined : u.prompt_tokens + (u.completion_tokens || 0);
        return span(question, { parentId, name: r.model, kind: 'LLM', start, end: start + (r.ms || 0), error: r.ok ? undefined : r.error || 'failed',
            attributes: {
                'llm.model_name': r.model,
                'llm.token_count.prompt': u.prompt_tokens,
                'llm.token_count.completion': u.completion_tokens,
                'llm.token_count.total': total,
                'llm.token_count.prompt_details.cache_read': u.cached_tokens,
                'llm.token_count.prompt_details.cache_write': u.cache_write_tokens,
                'llm.token_count.completion_details.reasoning': u.reasoning_tokens,
                'gen_ai.operation.name': 'chat',
                'gen_ai.request.model': r.model,
                'gen_ai.usage.input_tokens': u.prompt_tokens,
                'gen_ai.usage.output_tokens': u.completion_tokens,
                metadata: metadata({ finishReason: r.finishReason })
            } });
    }

    function root(question, o) {
        return span(question, { spanId: rootIdOf(question), name: o.name, kind: 'CHAIN', start: o.start, end: o.end, error: o.error, attributes: {
            'input.value': o.input, 'output.value': o.answer, 'user.id': o.caller,
            'session.id': o.session ? (o.caller || '?') + ':' + o.session : undefined,
            metadata: metadata({ question, turn: o.turnNo })
        } });
    }
    const rootOfTurn = (question, q, end, more) => root(question, { name: q.turn.conversation, start: q.start, end, input: q.turn.input,
        caller: q.turn.caller, session: q.turn.session, turnNo: q.turn.turn, error: q.error, ...more });

    // Questions an hour old: forgotten, and sent as failed if they never got an answer.
    function sweep(now) {
        const out = [];
        for (const [question, q] of known) {
            if (now - q.start <= KEEP_MS) continue;
            known.delete(question);
            if (!q.ended && q.turn) out.push(rootOfTurn(question, q, q.last, { error: q.error || 'No answer was given.' }));
        }
        return out;
    }

    function spans(e) {
        if (!e || !e.question) return [];
        const question = e.question;
        const now = Date.parse(e.time);
        const start = now - (e.ms || 0);
        const out = sweep(now);
        let q = known.get(question);
        if (!q) known.set(question, q = { start, ended: false });
        q.last = now;

        if (e.type === 'turn') {
            q.turn = e;
        } else if (e.type === 'route') {
            const to = (e.tasks || []).map(t => t.route).join(', ') || e.kind;
            const s = span(question, { parentId: rootIdOf(question), name: e.dispatcher + ' → ' + to, kind: 'CHAIN', start, end: now, attributes: {
                'input.value': e.input,
                'output.value': JSON.stringify(clean({ kind: e.kind, tasks: e.tasks, reason: e.reason })),
                'output.mime_type': 'application/json',
                metadata: metadata({ round: e.round, mode: e.mode, offered: e.offered })
            } });
            out.push(s);
            if (e.modelRun) out.push(modelSpan(question, s.spanId, e.modelRun));
        } else if (e.type === 'agent') {
            // Nobody asked it in a conversation or through a dispatcher: the run is the question.
            const alone = !q.turn && !q.ended && !e.from;
            const s = span(question, { spanId: alone ? rootIdOf(question) : undefined, parentId: alone ? undefined : rootIdOf(question),
                name: e.agent, kind: 'AGENT', start, end: now, error: e.error, attributes: {
                    'agent.name': e.agent, 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': e.agent,
                    'input.value': e.input, 'output.value': e.answer, 'user.id': alone ? e.caller : undefined,
                    metadata: metadata({ question: alone ? question : undefined, from: e.from, route: e.route, kind: e.kind, round: e.round,
                        stepLimitReached: e.stepLimitReached, repeatedCall: e.repeatedCall, reported: e.reported, report: e.report,
                        pending: e.pending, approved: e.approved })
                } });
            out.push(s);
            if (alone) q.ended = true;
            else if (!e.from) q.error = e.error;
            for (const r of e.modelRuns || []) out.push(modelSpan(question, s.spanId, r));
            for (const t of e.toolCalls || []) {
                const from = t.start ? Date.parse(t.start) : start;
                out.push(span(question, { parentId: s.spanId, name: t.tool, kind: 'TOOL', start: from, end: from + (t.ms || 0),
                    error: t.ok === false ? 'The tool answered with an error.' : undefined, attributes: {
                        'tool.name': t.tool, 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': t.tool,
                        'input.value': t.args === undefined ? undefined : json(t.args),
                        'input.mime_type': t.args === undefined ? undefined : 'application/json',
                        metadata: metadata({ step: t.step, chars: t.chars, fullChars: t.fullChars, truncated: t.truncated })
                    } }));
            }
        } else if (e.type === 'answer') {
            q.error = e.error;
            if (!q.turn && !q.ended) {
                q.ended = true;
                out.push(root(question, { name: e.dispatcher, start, end: now, input: e.input, answer: e.answer, caller: e.caller, session: e.session, error: e.error }));
            }
        } else if (e.type === 'end') {
            if (q.turn && !q.ended) out.push(rootOfTurn(question, q, now, { answer: e.answer }));
            q.ended = true;
        }
        return out;
    }

    return { spans };
}

module.exports = { createTranslator, traceIdOf, rootIdOf };
