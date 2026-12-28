'use strict';
// The dispatcher: a switch whose rules are a model's choice. It never writes an answer itself: every route
// has an output of its own, wired to the agent that handles it, and the generalist — a switch node's
// "otherwise" — is the agent for whatever the specialists do not cover.
//
// It keeps the message it got until the question is answered — and with it every reply address:
// _mcpCallId, msg.spectrum, the conversation's turn — and sends the agent a new message with only what it
// needs (the question or a task, who asks, msg.dispatch with the mode, and _dispatchId). The agents'
// answers and progress come back through Dispatcher Out (lib/dispatch-calls.js); the other Out nodes pass
// such messages over. Outputs as an agent's: 1 the answer (the message as it came in), 2 progress (status
// lines), then the generalist and the routes.
//
// Two modes (0.23.0):
//   router        the model hands the question to one route; its answer leaves as it is.
//   orchestrator  the model asks one route or several. One answer that was not handed back leaves as it is,
//                 without another model call; several are summed up by an agent (the generalist, by default); a
//                 question handed back (report_back, offered to the agents only in this mode) makes another
//                 round first, where the model gives the missing part to a route or has it summed up.
//                 Rounds limit it.
// In both a time budget ends the question: what has come in is the answer. When routing fails (a timeout,
// a model error, a choice that names no route) the question goes to the generalist with a warning.
//
// A call waiting for approval in the conversation (nodes/agent.js) belongs to the agent that asked: a
// message that approves it goes straight to that agent's route, without asking the model; any other
// message cancels it, and is routed as usual. The conversation comes with the message from Conversation In
// (msg.conversation): the dispatcher reads its history to route a follow-up question, and Conversation Out
// after the answer output writes the turn.

const crypto = require('node:crypto');
const { whoAsks } = require('../lib/identity');
const { routingTools, routingPrompt, decide, joinedInput, coordinatorTools, coordinatorPrompt, roundsText, decideNext, OTHER_TOOL } = require('../lib/dispatch');
const { buildSystemPrompt } = require('../lib/template');
const { inputText, channelFields } = require('./agent');
const dispatchCalls = require('../lib/dispatch-calls');
const { approvePattern, notMadeNote } = require('../lib/confirm');
const { wiredNodes } = require('../lib/wiring');
const trace = require('../lib/trace');

module.exports = function (RED) {
    function Dispatcher(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const model = RED.nodes.getNode(config.model);
        const name = config.name || 'dispatcher';
        const timeoutMs = (Number(config.timeout) || 60) * 1000;
        const mode = dispatcherMode(config);
        const orchestrates = mode === 'orchestrator';
        const routing = routingTools(config.routes || [], orchestrates ? 'auto' : 'one', config.other);
        // 1 answer, 2 progress, as on an agent; the generalist and the routes after them.
        const answerPort = 0;
        const progressPort = 1;
        const base = 2;
        const ports = base + 1 + (config.routes || []).length;
        const maxRounds = Math.max(1, Number(config.rounds) || 3);
        const budgetMs = (Number(config.budget) || 240) * 1000;
        const otherRoute = routing.otherRoute || routing.offered.find(r => r.name === OTHER_TOOL) || { name: OTHER_TOOL, output: 0, isOther: true };
        const summarizer = (config.sumUp && routing.offered.find(r => r.name === config.sumUp)) || otherRoute;

        for (const s of routing.skipped) {
            node.warn('Route ' + (s.index + 1) + (s.name ? ' "' + s.name + '"' : '') + ' ' + s.reason + ' and is not offered to the model.');
        }
        const idleStatus = () => {
            if (!model) return { fill: 'red', shape: 'ring', text: 'no model' };
            if (!routing.offered.length) return { fill: 'red', shape: 'ring', text: 'no route with a description' };
            const text = routing.offered.length + ' route' + (routing.offered.length === 1 ? '' : 's')
                + (routing.skipped.length ? ', ' + routing.skipped.length + ' without description' : '');
            return routing.skipped.length ? { fill: 'yellow', shape: 'ring', text } : { text };
        };
        node.status(idleStatus());

        node.on('input', function (msg, send, done) {
            const claims = msg.jwtClaims || null;
            const prior = (msg.dispatch && Array.isArray(msg.dispatch.chain)) ? msg.dispatch.chain : [];
            if (prior.includes(node.id)) {
                node.status({ fill: 'red', shape: 'dot', text: 'routes to itself' });
                return done(new Error('Dispatcher "' + name + '" is already part of this call chain and would route to itself.'));
            }
            // Who asks (lib/identity.js): the conversation's caller, else the token's name.
            const asking = whoAsks(msg.conversation && typeof msg.conversation === 'object' ? msg.conversation.caller : undefined, claims);
            const correlationId = msg.correlationId || msg._msgid;
            msg.correlationId = correlationId;
            take(msg, { started: Date.now(), claims, asking, correlationId, chain: prior.concat(node.id) }, done);
        });

        // ── The questions in flight ─────────────────────────────────────────────────────────────
        const questions = new Map();
        const totalUsage = (q, u) => {
            for (const [k, v] of Object.entries(u || {})) if (typeof v === 'number') q.usage[k] = (q.usage[k] || 0) + v;
        };
        const lang = q => (q.conv && q.conv.language === 'sv' ? 'sv' : 'en');
        const T = {
            asking: { sv: names => 'Frågar ' + names.join(' och '), en: names => 'Asking ' + names.join(' and ') },
            summing: { sv: () => 'Sammanfattar', en: () => 'Summing up' },
            late: { sv: names => 'Inget svar i tid från ' + names.join(', ') + '.', en: names => 'No answer in time from ' + names.join(', ') + '.' },
            none: { sv: () => 'Ingen av specialisterna svarade i tid.', en: () => 'None of the specialists answered in time.' }
        };
        const say = (q, key, ...a) => T[key][lang(q)](...a);
        const idle = () => node.status(questions.size ? { fill: 'blue', shape: 'dot', text: questions.size + ' open' } : idleStatus());
        const portsOut = (port, m) => { const out = new Array(ports).fill(null); out[port] = m; return out; };

        // A status line for the person waiting, with the reply addresses of the message that came in.
        function line(q, text, source) {
            const t = String(text || '').trim();
            if (!t || q.lines.has(t)) return;
            q.lines.add(t);
            const o = q.msg;
            node.send(portsOut(progressPort, Object.assign(channelFields(o, RED.util.cloneMessage), {
                topic: 'progress', payload: t, progress: { step: q.round, label: t, tool: source || '', source: source || '', note: t },
                agent: name, sessionId: q.conv ? q.conv.id : undefined, correlationId: q.correlationId, _mcpCallId: o._mcpCallId
            })));
        }

        // The message a specialist gets: the task and who asks, nothing that says where to answer.
        // A task gets no history and no channel instruction: its answer comes back here, not to the person.
        function taskMessage(q, t, id) {
            const o = q.msg;
            const c = q.conv;
            const full = t.kind !== 'task';
            const m = {
                _msgid: crypto.randomUUID(), payload: t.task, _dispatchId: id, correlationId: q.correlationId,
                dispatch: { from: name, route: t.route.name, mode, kind: t.kind, question: q.input, chain: q.chain,
                    session: c ? c.id : undefined, round: q.round }
            };
            if (o.jwtClaims !== undefined) m.jwtClaims = o.jwtClaims;
            if (o.caller !== undefined) m.caller = o.caller;
            if (full && o.context !== undefined) m.context = o.context;
            if (c) {
                m.conversation = { id: c.id, caller: c.caller, memory: c.memory, history: full && Array.isArray(c.history) ? c.history : [],
                    tools: c.tools, notes: [], ...(c.language ? { language: c.language } : {}), ...(t.pending ? { pending: t.pending } : {}) };
            }
            return RED.util.cloneMessage(m);
        }

        function sendTasks(q, tasks) {
            const out = new Array(ports).fill(null);
            for (const t of tasks) {
                const id = crypto.randomUUID();
                dispatchCalls.add(id, { node, question: q.id });
                q.outstanding.set(id, { route: t.route.name, task: t.task, kind: t.kind });
                q.ids.add(id);
                q.routedTo.push(t.route.name);
                const m = taskMessage(q, t, id);
                const at = base + t.route.output;
                out[at] = out[at] ? [].concat(out[at], m) : m;
            }
            node.send(out);
            if (tasks.some(t => t.kind !== 'summary')) line(q, say(q, 'asking', [...new Set(tasks.map(t => t.route.name))]));
            idle();
        }

        function cleanup(q) {
            clearTimeout(q.timer);
            q.ctrl.abort(new Error('The question is answered'));
            for (const id of q.ids) dispatchCalls.remove(id);
            questions.delete(q.id);
        }

        // The answer: the message as it came in, with an answer's payload or a text of the dispatcher's.
        function finish(q, a, text, extra) {
            if (!questions.has(q.id)) return;
            cleanup(q);
            const o = q.msg;
            o.payload = a ? a.msg.payload : text;
            trace.emit('answer', () => ({ question: q.correlationId, session: q.conv ? q.conv.id : undefined, dispatcher: name, mode,
                caller: q.asking, route: a ? a.route : undefined, rounds: q.round, routedTo: q.routedTo, input: q.input, answer: a ? a.text : text,
                usage: q.usage, ms: Date.now() - q.started, ...(extra || {}) }));
            o.agent = a && a.agent ? Object.assign({}, a.agent) : { name, error: extra && extra.error };
            if (a && a.pending && o.conversation && typeof o.conversation === 'object') o.conversation.pending = a.pending;
            o.dispatch = { from: name, route: a ? a.route : undefined, mode, chain: q.chain, session: q.conv ? q.conv.id : undefined,
                agent: { name, model: model && model.model, sessionId: q.conv ? q.conv.id : undefined, usage: q.usage, rounds: q.round,
                    routedTo: q.routedTo, durationMs: Date.now() - q.started, ...(extra || {}) } };
            node.send(portsOut(answerPort, o));
            node.status({ fill: 'green', shape: 'dot', text: (a ? '← ' + a.route : '← own text')
                + (orchestrates ? ', ' + q.round + ' round' + (q.round === 1 ? '' : 's') : '')
                + ', ' + ((Date.now() - q.started) / 1000).toFixed(1) + ' s' });
        }

        function expire(q) {
            if (!questions.has(q.id)) return;
            const parts = q.answers.filter(a => a.kind !== 'summary');
            const missing = [...new Set([...q.outstanding.values()].map(t => t.route))];
            if (parts.length === 1 && !missing.length) return finish(q, parts[0], null, { expired: true });
            const text = !parts.length ? say(q, 'none')
                : parts.map(a => '## ' + a.route + '\n' + a.text).join('\n\n') + (missing.length ? '\n\n' + say(q, 'late', missing) : '');
            node.warn('The question took longer than ' + budgetMs / 1000 + ' s' + (missing.length ? '; no answer from ' + missing.join(', ') : '') + '.');
            finish(q, null, text, { expired: true });
        }

        // A choice of the model's, or what stood in for one, for the trace.
        const chose = (q, from, kind, tasks, reason, usage) => trace.emit('route', () => ({ question: q.correlationId,
            session: q.conv ? q.conv.id : undefined, dispatcher: name, model: model && model.model, mode, round: q.round, input: q.input, kind,
            tasks: tasks.map(t => ({ route: t.route.name, ...(t.task ? { task: t.task } : {}) })), reason,
            offered: (routing.taskRoutes || routing.offered).map(r => r.name), usage, modelRun: q.run, ms: Date.now() - from }));

        // A model call of this question, with the dispatcher's time limit, aborted when the question ends.
        async function chat(q, args) {
            const ctrl = new AbortController();
            const onEnd = () => ctrl.abort(q.ctrl.signal.reason);
            q.ctrl.signal.addEventListener('abort', onEnd, { once: true });
            const timer = setTimeout(() => ctrl.abort(new Error('The dispatcher timed out after ' + timeoutMs / 1000 + ' s')), timeoutMs);
            try {
                const res = await trace.timed(model.model, () => model.chat(Object.assign({ toolChoice: 'required', user: q.asking,
                    metadata: { agent: name, correlation_id: String(q.correlationId || ''),
                        ...(q.claims && q.claims.client_id ? { client: String(q.claims.client_id) } : {}) },
                    signal: ctrl.signal }, args)), r => { q.run = r; });
                totalUsage(q, res.usage);
                return res;
            } catch (e) {
                throw ctrl.signal.aborted && ctrl.signal.reason ? ctrl.signal.reason : e;
            } finally {
                clearTimeout(timer);
                q.ctrl.signal.removeEventListener('abort', onEnd);
            }
        }

        function systemFor(q, extra) {
            return buildSystemPrompt(config.instructions || '', {
                user: q.asking, context: q.msg.context, prefixTime: config.prefixTime !== false
            }) + extra;
        }

        function sumUp(q) {
            const parts = q.answers.filter(a => a.kind !== 'summary');
            const summaries = q.answers.filter(a => a.kind === 'summary');
            if (parts.length === 1 && !parts[0].report) return finish(q, parts[0]);
            if (summaries.length >= 2) return finish(q, summaries[summaries.length - 1]);
            const answers = {};
            for (const a of parts) {
                let key = a.route;
                for (let i = 2; key in answers; i++) key = a.route + ' (' + i + ')';
                answers[key] = (a.text || '') + (a.report ? '\n\n(Missing: ' + a.report.missing + ')' : '');
            }
            line(q, say(q, 'summing'));
            sendTasks(q, [{ route: summarizer, kind: 'summary', task: joinedInput(q.input, answers)
                + '\n\nWrite the answer to the person who asked, from these answers, in the language of the question. '
                + 'If something is still missing, say so plainly; otherwise do not mention it.' }]);
        }

        async function coordinate(q) {
            const from = Date.now();
            q.run = undefined;
            try {
                const res = await chat(q, {
                    messages: [{ role: 'system', content: systemFor(q, coordinatorPrompt()) },
                        ...(q.conv && Array.isArray(q.conv.history) ? q.conv.history : []),
                        { role: 'user', content: roundsText(q.input, q.answers.filter(a => a.kind !== 'summary' || a.report)) }],
                    tools: coordinatorTools(routing)
                });
                if (!questions.has(q.id)) return;
                const d = decideNext(res.message || {}, routing, q.answers);
                chose(q, from, d.kind, d.tasks || [], d.reason, res.usage);
                if (d.kind === 'delegate') {
                    q.round += 1;
                    return sendTasks(q, d.tasks.map(t => ({ route: t.route, task: t.task, kind: 'task' })));
                }
                sumUp(q);
            } catch (e) {
                if (!questions.has(q.id)) return;
                chose(q, from, 'sum_up', [], e.message);
                node.warn('Choosing the next round failed (' + e.message + '); the answers are summed up.');
                sumUp(q);
            }
        }

        // After every answer of a round has come in.
        function next(q) {
            const latest = q.answers[q.answers.length - 1];
            if (!orchestrates || latest.kind === 'approval') return finish(q, latest);
            if (latest.kind === 'summary') {
                if (!latest.report || q.round >= maxRounds) return finish(q, latest);
                return coordinate(q);
            }
            if (q.answers.length === 1 && !latest.report) return finish(q, latest);
            // Nobody in this round handed anything back: there is nothing to choose, only to sum up.
            const handedBack = q.answers.some(a => a.round === q.round && a.report);
            if (!handedBack || q.round >= maxRounds) return sumUp(q);
            return coordinate(q);
        }

        // Dispatcher Out hands back what a specialist sent: a status line, or its answer.
        node.dispatchReturn = function (id, m) {
            const entry = dispatchCalls.get(id);
            const q = entry && questions.get(entry.question);
            const t = q && q.outstanding.get(id);
            if (!t) { dispatchCalls.remove(id); return false; }
            if (m && m.topic === 'progress' && m.progress) {
                line(q, t.route + ': ' + (typeof m.payload === 'string' ? m.payload : ''), t.route);
                return true;
            }
            q.outstanding.delete(id);
            dispatchCalls.remove(id);
            const report = m.dispatchReport && typeof m.dispatchReport === 'object' ? m.dispatchReport : null;
            const pending = m.agent && m.agent.pending && m.conversation && m.conversation.pending ? m.conversation.pending : null;
            const a = { route: t.route, task: t.task, kind: t.kind, round: q.round, msg: m, agent: m.agent, report, pending,
                text: typeof m.payload === 'string' ? m.payload : JSON.stringify(m.payload) };
            q.answers.push(a);
            if (m.agent && m.agent.usage) totalUsage(q, m.agent.usage);
            // A call waiting for the person's approval: the request is the answer for now.
            if (pending) return finish(q, a), true;
            if (report) line(q, t.route + ': ' + report.missing.replace(/\s+/g, ' ').slice(0, 160), t.route);
            if (!q.outstanding.size) next(q);
            return true;
        };

        async function take(msg, o, done) {
            const conv = msg.conversation && typeof msg.conversation === 'object' ? msg.conversation : null;
            const q = { id: crypto.randomUUID(), msg, conv, chain: o.chain, asking: o.asking, claims: o.claims, correlationId: o.correlationId,
                started: o.started, round: 1, answers: [], outstanding: new Map(), ids: new Set(), lines: new Set(), routedTo: [],
                usage: {}, ctrl: new AbortController(), input: '' };
            q.timer = setTimeout(() => expire(q), budgetMs);
            if (q.timer.unref) q.timer.unref();
            questions.set(q.id, q);
            node.status({ fill: 'blue', shape: 'dot', text: 'routing' });
            let from = Date.now();
            const asQuestion = route => [{ route, task: q.input, kind: 'question' }];
            try {
                if (!model) throw new Error('No model configured');
                q.input = inputText(RED.util.evaluateNodeProperty(config.input || 'payload', config.inputType || 'msg', node, msg));
                if (!q.input.trim()) throw new Error('The input is empty');
                let history = conv && Array.isArray(conv.history) ? conv.history : [];

                const waiting = conv && conv.pending && typeof conv.pending === 'object' ? conv.pending : null;
                if (waiting && waiting.agentId !== node.id) {
                    if (!waiting.expired && approvePattern(waiting.approveWith).re.test(q.input)) {
                        const route = routing.offered.find(r => wiredNodes(RED, node, base + r.output).some(n => n.id === waiting.agentId))
                            || (wiredNodes(RED, node, base).some(n => n.id === waiting.agentId) ? otherRoute : null);
                        if (route) {
                            // The turn is the question that asked for the call, not the "yes".
                            conv.pending = null;
                            conv.input = waiting.input;
                            sendTasks(q, [{ route, task: q.input, kind: 'approval', pending: waiting }]);
                            return done();
                        }
                        node.warn('The call waiting for approval belongs to "' + waiting.agent + '", which no route of this dispatcher reaches.');
                    }
                    const note = [{ role: 'user', content: waiting.input },
                        { role: 'assistant', content: notMadeNote(waiting.calls, waiting.expired ? 'expired' : 'declined') }];
                    conv.pending = null;
                    conv.notes = (Array.isArray(conv.notes) ? conv.notes : []).concat(note);
                    history = history.concat(note);
                    conv.history = history;
                }

                from = Date.now();
                const res = await chat(q, {
                    messages: [{ role: 'system', content: systemFor(q, routingPrompt(routing)) }, ...history, { role: 'user', content: q.input }],
                    tools: routing.tools.length ? routing.tools : undefined
                });
                const decision = decide(res.message || {}, routing);
                chose(q, from, decision.kind, decision.kind === 'delegate' ? decision.tasks : [{ route: decision.route || otherRoute }],
                    decision.reason, res.usage);
                if (decision.kind === 'other') {
                    if (decision.reason) node.warn(decision.reason + ' The question goes to the generalist.');
                    sendTasks(q, asQuestion(otherRoute));
                } else if (decision.kind === 'handoff') {
                    sendTasks(q, asQuestion(decision.route));
                } else {
                    sendTasks(q, decision.tasks.map(t => ({ route: t.route, task: t.task, kind: 'task' })));
                }
                done();
            } catch (e) {
                if (config.onError === 'catch' || !q.input.trim()) {
                    cleanup(q);
                    node.status({ fill: 'red', shape: 'dot', text: e.message.slice(0, 40) });
                    return done(e);
                }
                chose(q, from, 'other', [{ route: otherRoute }], e.message);
                node.warn(e.message + ' The question goes to the generalist.');
                sendTasks(q, asQuestion(otherRoute));
                done();
            }
        }

        node.on('close', function () {
            for (const q of [...questions.values()]) cleanup(q);
        });
    }

    RED.nodes.registerType('ftb-agent-dispatcher', Dispatcher);
};

// router or orchestrator. A node saved before 0.23.0 is an orchestrator if it owned the question.
function dispatcherMode(config) {
    if (config.mode === 'router' || config.mode === 'orchestrator') return config.mode;
    return config.owns === true ? 'orchestrator' : 'router';
}
module.exports.dispatcherMode = dispatcherMode;
