'use strict';
// The agent node: a message in, the agent loop (lib/agent-loop.js) over the configured tool
// sources, the answer out. msg is passed through, so a flow from MCP In through this node to
// MCP Out answers the tool call with msg._mcpCallId intact.
//
// Tools and skills come from the nodes wired to the agent's third output (MCP Client and Skill,
// lib/wiring.js), looked up on every run, so a tool node redeployed on its own is picked up
// without restarting the agent.
//
// Behind a dispatcher (nodes/agent-dispatcher.js) the message carries msg.dispatch: a handoff is
// answered as any question; a delegated task (msg.parts set) is run without history and writes
// nothing; and after a Join, a payload of { route: answer } with msg.dispatch.question is summed up
// and written as the question's turn. With memory "shared" every agent and dispatcher in a
// conversation reads and writes the same session. (Another agent reached through MCP In on a local
// MCP server is still a tool like any other.)
//
// Confirmation (lib/confirm.js): a call to a tool its MCP Client marks "confirm" waits for a person.
// With the approval output (4) wired the request goes out there, and the run waits a while for
// msg.approval = { id, approved } on the input; otherwise, or when nobody answered in time, the
// agent answers with the waiting call written out by this node, keeps it in the session, and the
// caller's next message approves it ("yes") or cancels it (anything else). A delegated task, or an
// agent with neither a session nor the output wired, refuses such calls: nobody could approve them.

const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { runAgent, SEARCH_TOOL, toolSearchPrompt } = require('../lib/agent-loop');
const { buildToolset } = require('../lib/tools');
const { wiredNodes } = require('../lib/wiring');
const { collectSkills, skillsPrompt, skillSource } = require('../lib/skills');
const { createSessionStore } = require('../lib/memory');
const { buildSystemPrompt } = require('../lib/template');
const { contextStore, SHARED_PREFIX } = require('../lib/context-store');
const { joinedInput } = require('../lib/dispatch');
const { approvePattern, renderRequest, notMadeNote, isApprovalAnswer } = require('../lib/confirm');

const APPROVAL_PORT = 3;

// Which agents a run is nested in. An agent that is reached again through a local tool would
// otherwise call itself until something times out.
const chain = new AsyncLocalStorage();
const MAX_DEPTH = 5;

const TEXT_FIELDS = ['text', 'question', 'input', 'message', 'prompt', 'query'];

function inputText(value) {
    if (value === undefined || value === null) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'object' && !Array.isArray(value)) {
        for (const k of TEXT_FIELDS) if (typeof value[k] === 'string') return value[k];
    }
    return JSON.stringify(value);
}

// What a dispatcher's message asks of this agent.
function dispatchRole(msg) {
    const d = msg.dispatch;
    if (!d || typeof d !== 'object') return null;
    if (d.mode === 'delegate' && msg.parts) return 'task';
    if (d.mode === 'delegate' && typeof d.question === 'string' && msg.payload
        && typeof msg.payload === 'object' && !Array.isArray(msg.payload)) return 'summary';
    return d.mode === 'handoff' ? 'handoff' : null;
}

module.exports = function (RED) {
    function Agent(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const model = RED.nodes.getNode(config.model);
        const name = config.name || 'agent';

        const maxSteps  = Number(config.maxSteps) || 10;
        const capChars  = config.capChars === '' || config.capChars === undefined ? 40000 : Number(config.capChars);
        const timeoutMs = (Number(config.timeout) || 120) * 1000;
        const shared = config.memoryScope === 'shared';
        let memoryMode = config.memory || 'answers';
        if (shared && memoryMode === 'full') {
            // Another agent's tool calls do not belong in this one's history.
            node.warn('Memory "full" cannot be shared between agents; this agent keeps questions and answers.');
            memoryMode = 'answers';
        }
        const toolSearchMode = ['off', 'on'].includes(config.toolSearch) ? config.toolSearch : 'auto';
        const toolSearchChars = config.toolSearchChars === '' || config.toolSearchChars === undefined
            ? 12000 : Number(config.toolSearchChars);
        const toolSearchNames = config.toolSearchNames === true;
        const approve = approvePattern(config.approveWith);
        if (approve.error) node.warn('"Approve with" is not a valid pattern (' + approve.error + '); the default is used.');
        const approvalMinutes = config.approvalMinutes === '' || config.approvalMinutes === undefined ? 15 : Number(config.approvalMinutes);
        const approvalWaitMs = (config.approvalWait === '' || config.approvalWait === undefined ? 60 : Number(config.approvalWait)) * 1000;
        const approvalWired = () => Array.isArray(config.wires) && Array.isArray(config.wires[APPROVAL_PORT])
            && config.wires[APPROVAL_PORT].length > 0;
        // Runs waiting for a flow's answer, by request id; and requests answered in the conversation,
        // which a flow may still approve later (in memory only: lost on restart).
        const waiters = new Map();
        const late = new Map();
        const sessions = memoryMode === 'off' ? null : createSessionStore(
            contextStore(shared ? node.context().global : node.context(), config.memoryStore), {
            mode: memoryMode,
            ...(shared ? { prefix: SHARED_PREFIX } : {}),
            maxTurns: config.maxTurns === '' || config.maxTurns === undefined ? 20 : Number(config.maxTurns),
            ttlMs: (config.ttlHours === '' || config.ttlHours === undefined ? 168 : Number(config.ttlHours)) * 3600 * 1000
        });

        // What the tools & skills output is wired to, now: tool sources and skills.
        const wired = () => {
            const sources = [];
            const skills = [];
            for (const n of wiredNodes(RED, node)) {
                if (typeof n.agentToolSource === 'function') sources.push(n.agentToolSource());
                if (typeof n.agentSkill === 'function') skills.push(n.agentSkill());
            }
            return { sources, ...collectSkills(skills) };
        };

        if (!model) {
            node.status({ fill: 'red', shape: 'ring', text: 'no model' });
        } else {
            node.status({});
        }

        const running = new Set();
        const idle = () => node.status(running.size ? { fill: 'blue', shape: 'dot', text: running.size + ' running' } : {});

        let pruneTimer = null;
        if (sessions) {
            const prune = () => sessions.prune().catch(e => node.debug('Session prune failed: ' + e.message));
            pruneTimer = setInterval(prune, 6 * 3600 * 1000);
            if (pruneTimer.unref) pruneTimer.unref();
            setTimeout(prune, 60000).unref?.();
        }

        const waitForFlow = (id, signal) => new Promise((resolve, reject) => {
            const onAbort = () => { clearTimeout(t); waiters.delete(id); reject(signal.reason || new Error('aborted')); };
            const t = setTimeout(() => { waiters.delete(id); signal.removeEventListener('abort', onAbort); resolve(undefined); }, approvalWaitMs);
            signal.addEventListener('abort', onAbort, { once: true });
            waiters.set(id, approved => {
                clearTimeout(t); signal.removeEventListener('abort', onAbort); waiters.delete(id); resolve(approved);
            });
        });

        // A turn of the conversation: the loop, and — while it stops for calls that wait for a person —
        // asking the flow, and going on with its answer. Answers { result, toolset, searchActive,
        // pending } where pending is set when the conversation has to answer the request.
        async function converse(c) {
            const { sources, skills, warnings: skillWarnings } = wired();
            const toolset = await buildToolset(skills.length ? sources.concat(skillSource(skills)) : sources,
                c.signal, { reserved: [SEARCH_TOOL] });
            toolset.warnings.unshift(...skillWarnings);
            for (const w of toolset.warnings) node.warn(w);

            // Tool search: on, or auto when the definitions the model would get are longer than the
            // limit — and only when there is something to search for besides the pinned tools.
            const deferred = toolset.definitions.filter(d => !toolset.pinned.has(d.function.name));
            const searchActive = deferred.length > 0 && (toolSearchMode === 'on'
                || (toolSearchMode === 'auto' && JSON.stringify(toolset.definitions).length > toolSearchChars));

            const system = buildSystemPrompt(config.instructions || '', {
                user: c.claims && c.claims.sub,
                context: c.msg.context,
                prefixTime: config.prefixTime !== false
            }) + skillsPrompt(skills) + (searchActive ? toolSearchPrompt(toolset, toolSearchNames) : '');

            const flow = approvalWired();
            const confirm = c.role === 'task' || (!c.memoryKey && !flow) ? 'refuse' : 'pause';
            const total = { modelCalls: 0, toolCalls: [], usage: {} };
            const add = r => {
                total.modelCalls += r.modelCalls || 0;
                total.toolCalls.push(...(r.toolCalls || []));
                for (const [k, v] of Object.entries(r.usage || {})) total.usage[k] = (total.usage[k] || 0) + v;
            };
            let resume = c.resume;
            for (;;) {
                const result = await chain.run(c.outer.concat(node.id), () => runAgent({
                    chat: args => model.chat(args),
                    toolset,
                    system,
                    history: c.history,
                    input: c.input,
                    maxSteps,
                    capChars,
                    signal: c.signal,
                    user: c.claims && c.claims.sub,
                    metadata: { agent: name, correlation_id: String(c.correlationId || ''),
                        ...(c.claims && c.claims.client_id ? { client: String(c.claims.client_id) } : {}) },
                    ctx: { claims: c.claims, correlationId: c.correlationId },
                    toolSearch: { active: searchActive, loaded: c.loadedTools },
                    confirm,
                    resume,
                    onProgress: p => {
                        node.status({ fill: 'blue', shape: 'dot', text: p.label });
                        c.send([null, {
                            topic: 'progress', payload: p, agent: name,
                            sessionId: c.sessionId, correlationId: c.correlationId, _mcpCallId: c.msg._mcpCallId
                        }, null, null]);
                    }
                }));
                add(result);
                Object.assign(result, total);
                if (!result.paused) return { result, toolset, searchActive };

                const calls = result.paused.calls.map(w => {
                    const entry = toolset.resolve(w.name);
                    return { tool: entry ? entry.originalName : w.name, source: entry ? entry.source.label : '', args: w.args };
                });
                const id = crypto.randomUUID();
                const expiresAt = Date.now() + approvalMinutes * 60000;
                const text = renderRequest(config.confirmText, { agent: name, calls, minutes: approvalMinutes });
                const pending = { id, agentId: node.id, agent: name, approveWith: approve.source, input: result.paused.messages[0].content,
                    correlationId: c.correlationId, calls, text, paused: result.paused, expiresAt, created: Date.now() };
                if (c.memoryKey) {
                    await sessions.setPending(c.memoryKey, pending);
                    late.set(id, { memoryKey: c.memoryKey, sessionId: c.sessionId, claims: c.claims, expiresAt });
                }
                let approved;
                if (flow) {
                    const request = { id, agent: name, agentId: node.id, user: c.claims && c.claims.sub, session: c.sessionId,
                        calls, text, expiresAt };
                    c.send([null, null, null, { topic: 'approval', payload: request, approval: request, agent: name,
                        sessionId: c.sessionId, correlationId: c.correlationId }]);
                    node.status({ fill: 'yellow', shape: 'ring', text: 'waiting for approval' });
                    c.timer.pause();
                    try {
                        approved = await waitForFlow(id, c.signal);
                    } finally {
                        c.timer.resume();
                    }
                }
                if (approved === undefined && c.memoryKey) return { result, toolset, searchActive, pending };
                if (c.memoryKey) { await sessions.clearPending(c.memoryKey); late.delete(id); }
                resume = { paused: result.paused, approved: approved === true };
            }
        }

        node.on('input', async function (msg, send, done) {
            const started = Date.now();

            // A flow's answer to an approval request: to the run waiting for it, or — after the
            // conversation answered — a late approval, which goes on from the session.
            let lateApproval = null;
            if (!isApprovalAnswer(msg) && msg.approval && typeof msg.approval === 'object' && typeof msg.approval.id === 'string') {
                // An approval request sent back unanswered is not a question.
                node.warn('msg.approval needs approved: true or false; nothing was done for ' + msg.approval.id + '.');
                return done();
            }
            if (isApprovalAnswer(msg)) {
                const waiter = waiters.get(msg.approval.id);
                if (waiter) { waiter(msg.approval.approved); return done(); }
                const info = late.get(msg.approval.id);
                if (!info) {
                    node.warn('No call is waiting for approval ' + msg.approval.id + '.');
                    return done();
                }
                late.delete(msg.approval.id);
                lateApproval = Object.assign({ approved: msg.approval.approved }, info);
            }

            const claims = lateApproval ? lateApproval.claims : (msg.jwtClaims || null);
            const correlationId = msg.correlationId || msg._msgid;
            msg.correlationId = correlationId;

            // Calls nested in-process (chain) and messages routed by dispatchers (msg.dispatch.chain).
            const outer = (chain.getStore() || []).concat(
                msg.dispatch && Array.isArray(msg.dispatch.chain) ? msg.dispatch.chain : []);
            const role = lateApproval ? null : dispatchRole(msg);
            if (outer.includes(node.id) || outer.length >= MAX_DEPTH) {
                msg.payload = outer.includes(node.id)
                    ? 'Refused: agent "' + name + '" is already part of this call chain and would call itself.'
                    : 'Refused: agents are nested ' + outer.length + ' deep, the limit is ' + MAX_DEPTH + '.';
                msg.agent = { error: msg.payload, durationMs: 0 };
                send([msg, null, null, null]);
                return done();
            }

            const ctrl = new AbortController();
            // The run's time limit, paused while it waits for a person.
            let remaining = timeoutMs;
            let armedAt = 0;
            let timerId = null;
            const timer = {
                resume() {
                    armedAt = Date.now();
                    timerId = setTimeout(() => ctrl.abort(new Error('The agent timed out after ' + timeoutMs / 1000 + ' s')), Math.max(0, remaining));
                },
                pause() { clearTimeout(timerId); remaining -= Date.now() - armedAt; }
            };
            timer.resume();
            running.add(ctrl);
            idle();

            let sessionId;
            try {
                if (!model) throw new Error('No model configured');
                let input;
                let memoryKey;
                if (lateApproval) {
                    sessionId = lateApproval.sessionId;
                    memoryKey = lateApproval.memoryKey;
                } else {
                    // A summary's turn is the question that was asked, not the specialists' answers.
                    input = role === 'summary' ? joinedInput(msg.dispatch.question, msg.payload)
                        : inputText(RED.util.evaluateNodeProperty(config.input || 'payload', config.inputType || 'msg', node, msg));
                    if (!input.trim()) throw new Error('The input is empty');
                    const rawSession = config.sessionType === 'none' ? undefined
                        : RED.util.evaluateNodeProperty(config.session || 'sessionId', config.sessionType || 'msg', node, msg);
                    // Sessions are per caller: a session id guessed or reused by someone else opens
                    // that someone's own, empty history rather than the other person's.
                    sessionId = rawSession === undefined || rawSession === null || rawSession === ''
                        ? undefined : String(rawSession);
                    // Behind a dispatcher the payload may be a task or a Join's answers: its session goes along.
                    if (!sessionId && msg.dispatch && typeof msg.dispatch.session === 'string' && msg.dispatch.session) {
                        sessionId = msg.dispatch.session;
                    }
                    // A delegated task stands on its own: no history, and nothing written.
                    memoryKey = sessionId && role !== 'task' ? ((claims && claims.sub) || 'anonymous') + ':' + sessionId : undefined;
                }

                let state = sessions && memoryKey ? await sessions.loadState(memoryKey) : { messages: [], tools: [] };

                // A call of this agent waiting in the session: this message approves it, cancels it, or
                // finds it expired. Either way it is no longer waiting.
                let resume = null;
                const waiting = sessions && memoryKey && role !== 'summary' ? await sessions.getPending(memoryKey) : null;
                if (lateApproval && (!waiting || waiting.id !== msg.approval.id)) {
                    node.warn('No call is waiting for approval ' + msg.approval.id + '.');
                    return done();
                }
                if (waiting && waiting.agentId === node.id) {
                    await sessions.clearPending(memoryKey);
                    late.delete(waiting.id);
                    const approved = lateApproval ? lateApproval.approved : approve.re.test(input);
                    if (!waiting.expired && (approved || lateApproval)) {
                        resume = { paused: waiting.paused, approved };
                    } else {
                        await sessions.append(memoryKey, state.messages, [{ role: 'user', content: waiting.input },
                            { role: 'assistant', content: notMadeNote(waiting.calls, waiting.expired ? 'expired' : 'declined') }]);
                        if (lateApproval) {
                            node.warn('The approval came after the request had expired; the call was not made.');
                            return done();
                        }
                        state = await sessions.loadState(memoryKey);
                    }
                }
                const history = state.messages;

                const { result, toolset, searchActive, pending } = await converse({
                    msg, send, input, history, claims, correlationId, sessionId, memoryKey, role, outer,
                    resume, signal: ctrl.signal, timer, loadedTools: state.tools
                });

                const info = {
                    name, model: model.model, sessionId,
                    modelCalls: result.modelCalls, toolCalls: result.toolCalls, usage: result.usage,
                    warnings: toolset.warnings,
                    toolSearch: { active: searchActive, offered: toolset.definitions.length, loaded: result.loadedTools },
                    ...(role ? { dispatch: role } : {}),
                    ...(resume ? { resumed: { id: msg.approval ? msg.approval.id : undefined, approved: resume.approved } } : {})
                };
                if (pending) {
                    // Nothing is written until the turn is done: the request is the answer for now.
                    msg.payload = (result.paused.text ? result.paused.text.trim() + '\n\n' : '') + pending.text;
                    msg.agent = Object.assign(info, { pending: { id: pending.id, expiresAt: pending.expiresAt },
                        durationMs: Date.now() - started });
                    send([msg, null, null, null]);
                    node.status({ fill: 'yellow', shape: 'ring', text: 'waiting for approval in the conversation' });
                    return done();
                }

                if (sessions && memoryKey) {
                    const turn = role === 'summary' && result.newMessages[0] && result.newMessages[0].role === 'user'
                        ? [{ role: 'user', content: msg.dispatch.question }].concat(result.newMessages.slice(1))
                        : result.newMessages;
                    await sessions.append(memoryKey, history, turn, result.loadedTools);
                }

                msg.payload = result.text;
                if (lateApproval) {
                    // A new message for the flow, not the approval answer: it has no caller waiting.
                    delete msg.approval;
                    msg.sessionId = sessionId;
                }
                msg.agent = Object.assign(info, { stepLimitReached: result.stepLimitReached, durationMs: Date.now() - started });
                send([msg, null, null, null]);
                node.status({ fill: 'green', shape: 'dot', text: ((Date.now() - started) / 1000).toFixed(1) + ' s, '
                    + result.modelCalls + ' calls' });
                done();
            } catch (e) {
                const reason = ctrl.signal.aborted && ctrl.signal.reason ? ctrl.signal.reason.message : e.message;
                node.status({ fill: 'red', shape: 'dot', text: reason.slice(0, 40) });
                if (config.onError === 'catch') {
                    done(new Error(reason));
                } else {
                    // Answered on the output, so an MCP caller hears the reason instead of a timeout.
                    node.warn(reason);
                    msg.payload = 'The agent could not answer: ' + reason;
                    msg.agent = { name, sessionId, error: reason, durationMs: Date.now() - started };
                    send([msg, null, null, null]);
                    done();
                }
            } finally {
                timer.pause();
                running.delete(ctrl);
                // The last run's result stays as the status; others still running show their count.
                if (running.size) idle();
            }
        });

        node.on('close', function () {
            for (const c of running) c.abort(new Error('Node-RED is stopping the agent'));
            running.clear();
            if (pruneTimer) clearInterval(pruneTimer);
        });
    }

    RED.nodes.registerType('ftb-agent', Agent);
};

module.exports.inputText = inputText;
module.exports.chain = chain;
module.exports.dispatchRole = dispatchRole;
module.exports.APPROVAL_PORT = APPROVAL_PORT;
