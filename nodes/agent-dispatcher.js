'use strict';
// The dispatcher: a switch whose rules are a model's choice. It only routes; it never answers.
// Output 1 is "other" — the question as asked, for whatever answers the rest (a general agent), as a
// switch node's "otherwise" — and every route has an output of its own, wired to the agent that
// handles it. The message itself goes on, carrying what it needs (msg.dispatch), and the agent's
// answer goes on in the flow.
//   handoff:  the same msg on one route's output (or on "other"); the agent answers the question.
//   delegate: one copy per task, with msg.parts as a split node sets them, so a Join (automatic
//             mode) collects the answers into { route: answer } for an agent that sums them up.
// When routing fails (a timeout, a model error, a choice that names no route) the question goes to
// "other" with a warning: the general agent answering beats an error. The conversation comes with
// the message from Conversation In (msg.conversation): the dispatcher reads its history to route a
// follow-up question, and Conversation Out writes the turn, whoever answered.
//
// A call waiting for approval in the conversation (nodes/agent.js) belongs to the agent that asked:
// a message that approves it goes straight to that agent's route, without asking the model; any
// other message cancels it, and is routed as usual.
//
// Owning the question (0.21.0, "Owns the question"): the dispatcher keeps the message it got — and with
// it every reply address: _mcpCallId, msg.spectrum, the conversation's turn — and sends each specialist a
// new message with only what it needs (the task, who asks, msg.dispatch with mode 'owned', and
// _dispatchId). The specialists' answers and status lines come back through Dispatcher Out
// (lib/dispatch-calls.js). One answer that was not handed back goes on as it is, without a model call;
// several answers are summed up by an agent (other, by default); a question handed back (report_back)
// makes another round first, where the model gives the missing part to a specialist or has it summed up. The answer leaves on
// the output after the routes' with the message as it came in; status lines on the last one. Limits:
// rounds, and a time budget after which what has come in is the answer.

const crypto = require('node:crypto');
const { whoAsks } = require('../lib/identity');
const { routingTools, routingPrompt, decide, joinedInput, coordinatorTools, coordinatorPrompt, roundsText, decideNext } = require('../lib/dispatch');
const { buildSystemPrompt } = require('../lib/template');
const { inputText, channelFields } = require('./agent');
const dispatchCalls = require('../lib/dispatch-calls');
const { approvePattern, notMadeNote } = require('../lib/confirm');
const { wiredNodes } = require('../lib/wiring');

module.exports = function (RED) {
    function Dispatcher(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const model = RED.nodes.getNode(config.model);
        const name = config.name || 'dispatcher';
        const timeoutMs = (Number(config.timeout) || 60) * 1000;
        const routing = routingTools(config.routes || [], config.mode, config.other);
        const outputs = 1 + (config.routes || []).length;
        const owns = config.owns === true;
        const answerPort = outputs;
        const statusPort = outputs + 1;
        const ports = owns ? outputs + 2 : outputs;
        const maxRounds = Math.max(1, Number(config.rounds) || 3);
        const budgetMs = (Number(config.budget) || 240) * 1000;
        const otherRoute = routing.otherRoute || routing.offered.find(r => r.name === 'other') || { name: 'other', output: 0, isOther: true };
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

        const running = new Set();

        node.on('input', async function (msg, send, done) {
            const started = Date.now();
            const claims = msg.jwtClaims || null;
            // Who asks (lib/identity.js): the conversation's caller, else the token's name.
            const asking = whoAsks(msg.conversation && typeof msg.conversation === 'object' ? msg.conversation.caller : undefined, claims);
            const correlationId = msg.correlationId || msg._msgid;
            msg.correlationId = correlationId;
            const out = new Array(outputs).fill(null);
            const prior = (msg.dispatch && Array.isArray(msg.dispatch.chain)) ? msg.dispatch.chain : [];
            const chain = prior.concat(node.id);
            let sessionId;
            // The question goes on, untouched, to the general agent on output 1.
            const toOther = (info, reason) => {
                msg.dispatch = { from: name, route: 'other', mode: 'handoff', chain, session: sessionId,
                    agent: Object.assign({ name, sessionId, usage: {}, durationMs: Date.now() - started }, info,
                        { routedTo: ['other'], mode: 'handoff' }, reason ? { fallback: reason } : {}) };
                out[0] = msg;
                send(out);
                node.status(reason ? { fill: 'yellow', shape: 'dot', text: '→ other (' + reason.slice(0, 30) + ')' }
                    : { fill: 'green', shape: 'dot', text: '→ other' });
            };

            if (prior.includes(node.id)) {
                node.status({ fill: 'red', shape: 'dot', text: 'routes to itself' });
                return done(new Error('Dispatcher "' + name + '" is already part of this call chain and would route to itself.'));
            }
            if (owns) return ownedInput(msg, { started, claims, asking, correlationId, chain }, done);

            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(new Error('The dispatcher timed out after ' + timeoutMs / 1000 + ' s')), timeoutMs);
            running.add(ctrl);
            node.status({ fill: 'blue', shape: 'dot', text: 'routing' });
            try {
                if (!model) throw new Error('No model configured');
                const input = inputText(RED.util.evaluateNodeProperty(config.input || 'payload', config.inputType || 'msg', node, msg));
                if (!input.trim()) throw new Error('The input is empty');
                const conv = msg.conversation && typeof msg.conversation === 'object' ? msg.conversation : null;
                sessionId = conv ? conv.id : undefined;
                let history = conv && Array.isArray(conv.history) ? conv.history : [];
                const session = sessionId;

                const waiting = conv && conv.pending && typeof conv.pending === 'object' ? conv.pending : null;
                if (waiting && waiting.agentId !== node.id) {
                    if (!waiting.expired && approvePattern(waiting.approveWith).re.test(input)) {
                        const route = routing.offered.find(r => wiredNodes(RED, node, r.output).some(n => n.id === waiting.agentId));
                        const info = { name, sessionId, usage: {}, durationMs: Date.now() - started, approval: waiting.id };
                        if (!route) {
                            node.warn('The call waiting for approval belongs to "' + waiting.agent + '", which no route of this dispatcher reaches.');
                            toOther(info, 'approval for an agent no route reaches');
                        } else {
                            msg.dispatch = { from: name, route: route.name, mode: 'handoff', chain, session,
                                agent: Object.assign(info, { routedTo: [route.name], mode: 'handoff' }) };
                            out[route.output] = msg;
                            send(out);
                            node.status({ fill: 'green', shape: 'dot', text: '→ ' + route.name + ' (approval)' });
                        }
                        return done();
                    }
                    // Any other message cancels the waiting call: Conversation Out writes the note.
                    const note = [{ role: 'user', content: waiting.input },
                        { role: 'assistant', content: notMadeNote(waiting.calls, waiting.expired ? 'expired' : 'declined') }];
                    conv.pending = null;
                    conv.notes = (Array.isArray(conv.notes) ? conv.notes : []).concat(note);
                    history = history.concat(note);
                }

                const system = buildSystemPrompt(config.instructions || '', {
                    user: asking, context: msg.context, prefixTime: config.prefixTime !== false
                }) + routingPrompt(routing);
                const messages = [{ role: 'system', content: system }, ...history, { role: 'user', content: input }];
                const res = await model.chat({
                    messages,
                    tools: routing.tools.length ? routing.tools : undefined,
                    toolChoice: 'required',
                    user: asking,
                    metadata: { agent: name, correlation_id: String(correlationId || ''),
                        ...(claims && claims.client_id ? { client: String(claims.client_id) } : {}) },
                    signal: ctrl.signal
                });
                const decision = decide(res.message || {}, routing);
                const info = { name, model: model.model, sessionId, usage: res.usage || {}, durationMs: Date.now() - started };

                if (decision.kind === 'other') {
                    if (decision.reason) node.warn(decision.reason + ' The question goes to "other".');
                    toOther(info, decision.reason);
                } else if (decision.kind === 'handoff') {
                    // The specialist answers the question as asked and writes the turn.
                    msg.dispatch = { from: name, route: decision.route.name, mode: 'handoff', chain, session,
                        agent: Object.assign(info, { routedTo: [decision.route.name], mode: 'handoff' },
                            decision.fromTask ? { fromTask: true } : {}) };
                    out[decision.route.output] = msg;
                    send(out);
                    node.status({ fill: 'green', shape: 'dot', text: '→ ' + decision.route.name });
                } else {
                    const id = crypto.randomUUID();
                    const routedTo = decision.tasks.map(t => t.route.name);
                    const agent = Object.assign(info, { routedTo, mode: 'delegate' });
                    decision.tasks.forEach((t, index) => {
                        const m = RED.util.cloneMessage(msg);
                        m.payload = t.task;
                        // As a split node sets them, so a Join in automatic mode builds { route: answer };
                        // parts the message already had are kept underneath, as nested splits do.
                        m.parts = Object.assign({ id, index, count: decision.tasks.length, type: 'object', key: t.route.name },
                            msg.parts ? { parts: msg.parts } : {});
                        m.dispatch = { from: name, route: t.route.name, mode: 'delegate', question: input, chain, session, agent };
                        out[t.route.output] = m;
                    });
                    send(out);
                    node.status({ fill: 'green', shape: 'dot', text: '→ ' + routedTo.join(', ') });
                }
                done();
            } catch (e) {
                const reason = ctrl.signal.aborted && ctrl.signal.reason ? ctrl.signal.reason.message : e.message;
                if (config.onError === 'catch') {
                    node.status({ fill: 'red', shape: 'dot', text: reason.slice(0, 40) });
                    done(new Error(reason));
                } else {
                    node.warn(reason + ' The question goes to "other".');
                    toOther({ error: reason }, reason);
                    done();
                }
            } finally {
                clearTimeout(timer);
                running.delete(ctrl);
            }
        });

        // ── Owning the question ─────────────────────────────────────────────────────────────────
        const questions = new Map();
        const totalUsage = (q, u) => {
            for (const [k, v] of Object.entries(u || {})) if (typeof v === 'number') q.usage[k] = (q.usage[k] || 0) + v;
        };
        const lang = q => (q.conv && q.conv.language === 'en' ? 'en' : 'sv');
        const T = {
            asking: { sv: names => 'Frågar ' + names.join(' och '), en: names => 'Asking ' + names.join(' and ') },
            summing: { sv: () => 'Sammanfattar', en: () => 'Summing up' },
            late: { sv: names => 'Inget svar i tid från ' + names.join(', ') + '.', en: names => 'No answer in time from ' + names.join(', ') + '.' },
            none: { sv: () => 'Ingen av specialisterna svarade i tid.', en: () => 'None of the specialists answered in time.' }
        };
        const say = (q, key, ...a) => T[key][lang(q)](...a);
        const idleOwned = () => node.status(questions.size ? { fill: 'blue', shape: 'dot', text: questions.size + ' open' } : idleStatus());
        const portsOut = (port, m) => { const out = new Array(ports).fill(null); out[port] = m; return out; };

        // A status line for the person waiting, with the reply addresses of the message that came in.
        function line(q, text, source) {
            const t = String(text || '').trim();
            if (!t || q.lines.has(t)) return;
            q.lines.add(t);
            const o = q.msg;
            node.send(portsOut(statusPort, Object.assign(channelFields(o, RED.util.cloneMessage), {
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
                dispatch: { from: name, route: t.route.name, mode: 'owned', kind: t.kind, question: q.input, chain: q.chain,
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
                const at = t.route.output;
                out[at] = out[at] ? [].concat(out[at], m) : m;
            }
            node.send(out);
            if (tasks.some(t => t.kind !== 'summary')) line(q, say(q, 'asking', [...new Set(tasks.map(t => t.route.name))]));
            idleOwned();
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
            o.agent = a && a.agent ? Object.assign({}, a.agent) : { name, error: extra && extra.error };
            if (a && a.pending && o.conversation && typeof o.conversation === 'object') o.conversation.pending = a.pending;
            o.dispatch = { from: name, route: a ? a.route : undefined, mode: 'owned', chain: q.chain, session: q.conv ? q.conv.id : undefined,
                agent: { name, model: model && model.model, sessionId: q.conv ? q.conv.id : undefined, usage: q.usage, rounds: q.round,
                    routedTo: q.routedTo, durationMs: Date.now() - q.started, ...(extra || {}) } };
            node.send(portsOut(answerPort, o));
            node.status({ fill: 'green', shape: 'dot', text: (a ? '← ' + a.route : '← own text') + ', ' + q.round + ' round'
                + (q.round === 1 ? '' : 's') + ', ' + ((Date.now() - q.started) / 1000).toFixed(1) + ' s' });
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

        // A model call of this question, with the dispatcher's time limit, aborted when the question ends.
        async function chat(q, args) {
            const ctrl = new AbortController();
            const onEnd = () => ctrl.abort(q.ctrl.signal.reason);
            q.ctrl.signal.addEventListener('abort', onEnd, { once: true });
            const timer = setTimeout(() => ctrl.abort(new Error('The dispatcher timed out after ' + timeoutMs / 1000 + ' s')), timeoutMs);
            try {
                const res = await model.chat(Object.assign({ toolChoice: 'required', user: q.asking,
                    metadata: { agent: name, correlation_id: String(q.correlationId || ''),
                        ...(q.claims && q.claims.client_id ? { client: String(q.claims.client_id) } : {}) },
                    signal: ctrl.signal }, args));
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
                + '\n\nWrite the answer to the person who asked, from these answers. If something is still missing, say so plainly; '
                + 'otherwise do not mention it.' }]);
        }

        async function coordinate(q) {
            try {
                const res = await chat(q, {
                    messages: [{ role: 'system', content: systemFor(q, coordinatorPrompt()) },
                        ...(q.conv && Array.isArray(q.conv.history) ? q.conv.history : []),
                        { role: 'user', content: roundsText(q.input, q.answers.filter(a => a.kind !== 'summary' || a.report)) }],
                    tools: coordinatorTools(routing)
                });
                if (!questions.has(q.id)) return;
                const d = decideNext(res.message || {}, routing, q.answers);
                if (d.kind === 'delegate') {
                    q.round += 1;
                    return sendTasks(q, d.tasks.map(t => ({ route: t.route, task: t.task, kind: 'task' })));
                }
                sumUp(q);
            } catch (e) {
                if (!questions.has(q.id)) return;
                node.warn('Choosing the next round failed (' + e.message + '); the answers are summed up.');
                sumUp(q);
            }
        }

        // After every answer of a round has come in.
        function next(q) {
            const latest = q.answers[q.answers.length - 1];
            if (latest.kind === 'approval') return finish(q, latest);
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

        async function ownedInput(msg, o, done) {
            const conv = msg.conversation && typeof msg.conversation === 'object' ? msg.conversation : null;
            const q = { id: crypto.randomUUID(), msg, conv, chain: o.chain, asking: o.asking, claims: o.claims, correlationId: o.correlationId,
                started: o.started, round: 1, answers: [], outstanding: new Map(), ids: new Set(), lines: new Set(), routedTo: [],
                usage: {}, ctrl: new AbortController(), input: '' };
            q.timer = setTimeout(() => expire(q), budgetMs);
            if (q.timer.unref) q.timer.unref();
            questions.set(q.id, q);
            node.status({ fill: 'blue', shape: 'dot', text: 'routing' });
            const asQuestion = route => [{ route, task: q.input, kind: 'question' }];
            try {
                if (!model) throw new Error('No model configured');
                q.input = inputText(RED.util.evaluateNodeProperty(config.input || 'payload', config.inputType || 'msg', node, msg));
                if (!q.input.trim()) throw new Error('The input is empty');
                let history = conv && Array.isArray(conv.history) ? conv.history : [];

                const waiting = conv && conv.pending && typeof conv.pending === 'object' ? conv.pending : null;
                if (waiting && waiting.agentId !== node.id) {
                    if (!waiting.expired && approvePattern(waiting.approveWith).re.test(q.input)) {
                        const route = routing.offered.find(r => wiredNodes(RED, node, r.output).some(n => n.id === waiting.agentId))
                            || (wiredNodes(RED, node, 0).some(n => n.id === waiting.agentId) ? otherRoute : null);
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

                const res = await chat(q, {
                    messages: [{ role: 'system', content: systemFor(q, routingPrompt(routing)) }, ...history, { role: 'user', content: q.input }],
                    tools: routing.tools.length ? routing.tools : undefined
                });
                const decision = decide(res.message || {}, routing);
                if (decision.kind === 'other') {
                    if (decision.reason) node.warn(decision.reason + ' The question goes to "other".');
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
                node.warn(e.message + ' The question goes to "other".');
                sendTasks(q, asQuestion(otherRoute));
                done();
            }
        }

        node.on('close', function () {
            for (const c of running) c.abort(new Error('Node-RED is stopping the dispatcher'));
            running.clear();
            for (const q of [...questions.values()]) cleanup(q);
        });
    }

    RED.nodes.registerType('ftb-agent-dispatcher', Dispatcher);
};
