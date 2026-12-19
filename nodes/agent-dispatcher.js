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

const crypto = require('node:crypto');
const { whoAsks } = require('../lib/identity');
const { routingTools, routingPrompt, decide } = require('../lib/dispatch');
const { buildSystemPrompt } = require('../lib/template');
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
        const routing = routingTools(config.routes || [], config.mode, config.other);
        const outputs = 1 + (config.routes || []).length;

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

        node.on('close', function () {
            for (const c of running) c.abort(new Error('Node-RED is stopping the dispatcher'));
            running.clear();
        });
    }

    RED.nodes.registerType('ftb-agent-dispatcher', Dispatcher);
};
