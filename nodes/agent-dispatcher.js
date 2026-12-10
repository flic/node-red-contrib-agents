'use strict';
// The dispatcher: a switch whose rules are a model's choice. Output 1 is its own answer; every
// route has an output of its own, wired to the agent that handles it. The message itself goes on
// to that agent, carrying what it needs (msg.dispatch), and the agent's answer goes on in the flow.
//   handoff:  the same msg on one route's output; the specialist answers the question itself.
//   delegate: one copy per task, with msg.parts as a split node sets them, so a Join (automatic
//             mode) collects the answers into { route: answer } for an agent that sums them up.
// The conversation lives in the shared memory (lib/context-store.js), so whoever answers writes
// the turn and the dispatcher sees it at the next question.
//
// A call waiting for approval in the conversation (nodes/agent.js) belongs to the agent that asked:
// a message that approves it goes straight to that agent's route, without asking the model; any
// other message cancels it, and is routed as usual.

const crypto = require('node:crypto');
const { routingTools, routingPrompt, decide } = require('../lib/dispatch');
const { createSessionStore } = require('../lib/memory');
const { buildSystemPrompt } = require('../lib/template');
const { contextStore, SHARED_PREFIX } = require('../lib/context-store');
const { inputText } = require('./agent');
const { approvePattern, notMadeNote } = require('../lib/confirm');
const { wiredNodes } = require('../lib/wiring');

module.exports = function (RED) {
    function Dispatcher(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const model = RED.nodes.getNode(config.model);
        const name = config.name || 'dispatcher';
        const timeoutMs = (Number(config.timeout) || 60) * 1000;
        const routing = routingTools(config.routes || [], config.mode);
        const outputs = 1 + (config.routes || []).length;
        const sessions = config.memory === 'off' ? null
            : createSessionStore(contextStore(node.context().global, config.memoryStore), {
                mode: 'answers',
                prefix: SHARED_PREFIX,
                maxTurns: config.maxTurns === '' || config.maxTurns === undefined ? 20 : Number(config.maxTurns),
                ttlMs: (config.ttlHours === '' || config.ttlHours === undefined ? 168 : Number(config.ttlHours)) * 3600 * 1000
            });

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
            const correlationId = msg.correlationId || msg._msgid;
            msg.correlationId = correlationId;
            const out = new Array(outputs).fill(null);
            const answer = (text, extra) => {
                msg.payload = text;
                msg.agent = Object.assign({ name, durationMs: Date.now() - started }, extra);
                out[0] = msg;
                send(out);
            };

            const prior = (msg.dispatch && Array.isArray(msg.dispatch.chain)) ? msg.dispatch.chain : [];
            if (prior.includes(node.id)) {
                answer('Refused: dispatcher "' + name + '" is already part of this call chain and would route to itself.',
                    { error: 'cycle' });
                return done();
            }

            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(new Error('The dispatcher timed out after ' + timeoutMs / 1000 + ' s')), timeoutMs);
            running.add(ctrl);
            node.status({ fill: 'blue', shape: 'dot', text: 'routing' });
            let sessionId;
            try {
                if (!model) throw new Error('No model configured');
                const input = inputText(RED.util.evaluateNodeProperty(config.input || 'payload', config.inputType || 'msg', node, msg));
                if (!input.trim()) throw new Error('The input is empty');
                const rawSession = config.sessionType === 'none' ? undefined
                    : RED.util.evaluateNodeProperty(config.session || 'sessionId', config.sessionType || 'msg', node, msg);
                sessionId = rawSession === undefined || rawSession === null || rawSession === '' ? undefined : String(rawSession);
                const memoryKey = sessionId ? ((claims && claims.sub) || 'anonymous') + ':' + sessionId : undefined;
                let history = sessions && memoryKey ? await sessions.load(memoryKey) : [];
                const chain = prior.concat(node.id);
                // The agents' Session property may read from a payload a task or a Join replaces.
                const session = sessionId;

                const waiting = sessions && memoryKey ? await sessions.getPending(memoryKey) : null;
                if (waiting && waiting.agentId !== node.id) {
                    if (!waiting.expired && approvePattern(waiting.approveWith).re.test(input)) {
                        const route = routing.offered.find(r => wiredNodes(RED, node, r.output).some(n => n.id === waiting.agentId));
                        const info = { name, sessionId, usage: {}, durationMs: Date.now() - started, approval: waiting.id };
                        if (!route) {
                            answer('The call waiting for approval belongs to "' + waiting.agent + '", which no route of this dispatcher reaches.',
                                Object.assign(info, { routedTo: [], mode: 'refused' }));
                        } else {
                            msg.dispatch = { from: name, route: route.name, mode: 'handoff', chain, session,
                                agent: Object.assign(info, { routedTo: [route.name], mode: 'handoff' }) };
                            out[route.output] = msg;
                            send(out);
                            node.status({ fill: 'green', shape: 'dot', text: '→ ' + route.name + ' (approval)' });
                        }
                        return done();
                    }
                    await sessions.clearPending(memoryKey);
                    await sessions.append(memoryKey, history, [{ role: 'user', content: waiting.input },
                        { role: 'assistant', content: notMadeNote(waiting.calls, waiting.expired ? 'expired' : 'declined') }]);
                    history = await sessions.load(memoryKey);
                }

                const system = buildSystemPrompt(config.instructions || '', {
                    user: claims && claims.sub, context: msg.context, prefixTime: config.prefixTime !== false
                }) + routingPrompt(routing);
                const messages = [{ role: 'system', content: system }, ...history, { role: 'user', content: input }];
                const res = await model.chat({
                    messages,
                    tools: routing.tools.length ? routing.tools : undefined,
                    toolChoice: routing.tools.length ? 'auto' : undefined,
                    user: claims && claims.sub,
                    metadata: { agent: name, correlation_id: String(correlationId || ''),
                        ...(claims && claims.client_id ? { client: String(claims.client_id) } : {}) },
                    signal: ctrl.signal
                });
                const decision = decide(res.message || {}, routing);
                const info = { name, model: model.model, sessionId, usage: res.usage || {}, durationMs: Date.now() - started };

                if (decision.kind === 'answer' || decision.kind === 'refused') {
                    const text = decision.kind === 'answer' ? decision.text : 'The dispatcher could not route the question: ' + decision.reason;
                    if (decision.kind === 'refused') node.warn(decision.reason);
                    if (sessions && memoryKey && decision.kind === 'answer') {
                        await sessions.append(memoryKey, history, [{ role: 'user', content: input }, { role: 'assistant', content: text }]);
                    }
                    answer(text, Object.assign(info, { routedTo: [], mode: decision.kind }));
                    node.status({ fill: 'green', shape: 'dot', text: 'answered itself' });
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
                node.status({ fill: 'red', shape: 'dot', text: reason.slice(0, 40) });
                if (config.onError === 'catch') {
                    done(new Error(reason));
                } else {
                    node.warn(reason);
                    answer('The dispatcher could not answer: ' + reason, { sessionId, error: reason });
                    done();
                }
            } finally {
                clearTimeout(timer);
                running.delete(ctrl);
            }
        });

        node.on('close', function () {
            for (const c of running) c.abort(new Error('Node-RED is stopping the dispatcher'));
            running.clear();
        });
    }

    RED.nodes.registerType('ftb-agent-dispatcher', Dispatcher);
};
