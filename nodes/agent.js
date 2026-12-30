'use strict';
// The agent node: a message in, the agent loop (lib/agent-loop.js) over the configured tool
// sources, the answer out. msg is passed through, so a flow from MCP In through this node to
// MCP Out answers the tool call with msg._mcpCallId intact.
//
// Tools, skills and knowledge come from the nodes chosen in the agent's lists (MCP Client, Skill and
// Knowledge; lib/resources.js), looked up on every run, so a tool node redeployed on its own is picked
// up without restarting the agent.
//
// Memory: the agent keeps none of its own. A turn from Conversation In (nodes/agent-conversation-in.js)
// carries the session's history in msg.conversation, which the agent reads; Conversation Out writes
// the turn, whoever answered. Without msg.conversation the agent runs without history — a scheduled
// flow can call it directly.
//
// Behind a dispatcher (nodes/agent-dispatcher.js) the message carries msg.dispatch and _dispatchId: the
// agent answers as any question, with the history it is given (none for a task) but without writing it,
// and its answer goes to Dispatcher Out; the other Out nodes pass such a message over. From an
// orchestrator (msg.dispatch.mode 'orchestrator') it also gets report_back (lib/report-back.js) to hand
// the question back; msg.dispatchReport is then set. (Another agent reached through MCP In on a local MCP
// server is still a tool like any other.)
//
// Confirmation (lib/confirm.js): a call to a tool its MCP Client marks "confirm" waits for a person.
// With the approval output (3) wired the request goes out there, and the run waits a while for
// msg.approval = { id, approved } on the input; otherwise, or when nobody answered in time, the
// agent answers with the waiting call written out by this node and puts it in msg.conversation.pending,
// which Conversation Out keeps, and the caller's next message approves it ("yes") or cancels it
// (anything else). An agent with neither a conversation with memory nor the output wired refuses such
// calls: nobody could approve them.

const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { whoAsks } = require('../lib/identity');
const { runAgent, SEARCH_TOOL, toolSearchPrompt } = require('../lib/agent-loop');
const { buildToolset } = require('../lib/tools');
const { chosenNodes } = require('../lib/resources');
const { collectSkills, skillsPrompt, skillSource } = require('../lib/skills');
const { collectKnowledge, knowledgePrompt } = require('../lib/knowledge');
const { fromServers } = require('../lib/server-instructions');
const { buildSystemPrompt } = require('../lib/template');
const { approvePattern, renderRequest, notMadeNote, isApprovalAnswer } = require('../lib/confirm');
const { ownedPrompt, reportBackSource } = require('../lib/report-back');
const logins = require('../lib/logins');
const { READ_TOOL } = require('../lib/result-store');
const trace = require('../lib/trace');

const APPROVAL_PORT = 2;
const OUTPUTS = 3;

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

// Progress for the channel (output 2): the turn's own message — msg.spectrum and whatever else says
// where it came from — without the turn itself, so a channel's Out node can show it in the right
// place, as Conversation In's events do.
const NOT_CHANNEL = new Set(['payload', 'conversation', 'context', 'parts', 'agent', 'approval', 'dispatch', 'topic', '_msgid']);
function channelFields(msg, clone) {
    const out = {};
    for (const k of Object.keys(msg)) if (!NOT_CHANNEL.has(k)) out[k] = msg[k];
    return clone(out);
}

// The line a person waiting sees: the model's own words beside the calls when it wrote some (the
// channel's instruction asks for them), else which tool runs. Tool search alone says nothing.
const QUIET = new Set(['Searching for tools', 'Reading a saved result']);
const FALLBACK = { sv: tool => 'Använder ' + tool, en: tool => 'Using ' + tool };
function progressLine(p, lang) {
    if (p.note) return p.note;
    if (!p.tool || QUIET.has(p.label)) return null;
    return (lang === 'sv' ? FALLBACK.sv : FALLBACK.en)(p.tool);
}

// What a dispatcher's message asks of this agent.
// router or orchestrator, from a dispatcher waiting for the answer at Dispatcher Out; null otherwise.
function dispatchRole(msg) {
    const d = msg.dispatch;
    if (!d || typeof d !== 'object' || typeof msg._dispatchId !== 'string') return null;
    return d.mode === 'router' || d.mode === 'orchestrator' ? d.mode : null;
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
        if (config.memory !== undefined && config.memory !== 'off') {
            node.warn('Memory now lives in the Conversation nodes (0.9.0): put Conversation In before this agent '
                + 'and Conversation Out after it. The agent\'s own memory settings are ignored.');
        }
        const toolSearchMode = ['off', 'on'].includes(config.toolSearch) ? config.toolSearch : 'auto';
        const toolSearchChars = config.toolSearchChars === '' || config.toolSearchChars === undefined
            ? 12000 : Number(config.toolSearchChars);
        const toolSearchNames = config.toolSearchNames === true;
        const approve = approvePattern(config.approveWith);
        if (approve.error) node.warn('"Approve with" is not a valid pattern (' + approve.error + '); the default is used.');
        const approvalMinutes = config.approvalMinutes === '' || config.approvalMinutes === undefined ? 15 : Number(config.approvalMinutes);
        const approvalWaitMs = (config.approvalWait === '' || config.approvalWait === undefined ? 60 : Number(config.approvalWait)) * 1000;
        // Saved before 0.30.0 the node had a fourth output, and the tools were wired to the third, which
        // now is approval: nothing goes out there until the node is saved anew.
        const old = Array.isArray(config.wires) && config.wires.length > OUTPUTS;
        if (old) {
            node.error('LLM-Agent "' + name + '" was saved before 0.30.0: choose its tools, skills and knowledge in '
                + 'the dialog, and deploy. Until then it runs without them.');
        }
        const approvalWired = () => !old && Array.isArray(config.wires) && Array.isArray(config.wires[APPROVAL_PORT])
            && config.wires[APPROVAL_PORT].length > 0;
        // Runs waiting for a flow's answer, by request id; and requests answered in the conversation,
        // which a flow may still approve later — with the message they came with, so the answer goes
        // on to Conversation Out and the channel (in memory only: lost on restart).
        const waiters = new Map();
        const late = new Map();

        // What the agent has chosen, as it is now: tool sources, skills and knowledge (the skill and
        // knowledge nodes' promises, read on every run).
        // MCP Clients that pass their server's instructions on (0.17.0) add a skill or a knowledge
        // block; the nodes' own skills and knowledge come first when two share a name. The skills the
        // servers themselves offer (0.29.0) come beside them, under a name of their own.
        const resources = async (signal, msg) => {
            const sources = [];
            const skills = [];
            const knowledge = [];
            const served = [];
            const offered = [];
            // Who the tools are asked for: an MCP Client on a server that uses the agent's identity
            // connects as this agent's Identity (0.18.0), and one with delegated access as the user
            // the message names.
            const agentCtx = { identity: config.identity || '', agent: name, msg };
            const chosen = chosenNodes(RED, node, config.tools);
            for (const n of chosen.nodes) {
                if (typeof n.agentToolSource === 'function') sources.push(n.agentToolSource(agentCtx));
                if (typeof n.agentSkill === 'function') skills.push(n.agentSkill(agentCtx));
                if (typeof n.agentKnowledge === 'function') knowledge.push(n.agentKnowledge(agentCtx));
                if (typeof n.agentServerInstructions === 'function') served.push(n.agentServerInstructions(signal, agentCtx));
                if (typeof n.agentServerSkills === 'function') offered.push(n.agentServerSkills(signal, agentCtx));
            }
            const [own, read, fromServer, offers] = await Promise.all([Promise.all(skills), Promise.all(knowledge), Promise.all(served), Promise.all(offered)]);
            const s = fromServers(fromServer);
            const sk = collectSkills(own.concat(s.skills), offers);
            const kn = collectKnowledge(read.concat(s.knowledge));
            return { sources, skills: sk.skills, skillServers: sk.servers, blocks: kn.blocks, warnings: [
                ...(chosen.missing.length ? [chosen.missing.length + ' of the chosen tools, skills or knowledge nodes are no longer in the flows'] : []),
                ...s.warnings, ...sk.warnings, ...kn.warnings] };
        };

        if (!model) {
            node.status({ fill: 'red', shape: 'ring', text: 'no model' });
        } else if (old) {
            node.status({ fill: 'red', shape: 'ring', text: 'choose its tools again (0.30.0)' });
        } else {
            node.status({});
        }

        const running = new Set();
        const idle = () => node.status(running.size ? { fill: 'blue', shape: 'dot', text: running.size + ' running' } : {});

        // The message a late approval goes on with: as it came, without the history it carried.
        const keepFor = m => {
            const copy = RED.util.cloneMessage(m);
            if (copy.conversation && typeof copy.conversation === 'object') copy.conversation.history = [];
            return copy;
        };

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
            c.shown = new Set();
            const { sources, skills, skillServers, blocks, warnings: chosenWarnings } = await resources(c.signal, c.msg);
            const all = sources.concat(skills.length || skillServers.size ? [skillSource(skills, skillServers)] : [],
                c.role === 'orchestrator' ? [reportBackSource()] : []);
            const toolset = await buildToolset(all, c.signal, { reserved: [SEARCH_TOOL, READ_TOOL], ctx: c.toolCtx });
            toolset.warnings.unshift(...chosenWarnings);
            for (const w of toolset.warnings) node.warn(w);

            // Tool search: on, or auto when the definitions the model would get are longer than the
            // limit — and only when there is something to search for besides the pinned tools.
            const deferred = toolset.definitions.filter(d => !toolset.pinned.has(d.function.name));
            const searchActive = deferred.length > 0 && (toolSearchMode === 'on'
                || (toolSearchMode === 'auto' && JSON.stringify(toolset.definitions).length > toolSearchChars));

            // Knowledge nodes come right after the instructions. The flow's context (a channel's
            // instruction, knowledge fetched before the run) goes where {{context}} stands, or after the
            // knowledge when the instructions have no place for it.
            const instructions = config.instructions || '';
            const context = typeof c.msg.context === 'string' ? c.msg.context.trim()
                : (c.msg.context === undefined || c.msg.context === null ? '' : JSON.stringify(c.msg.context));
            const system = buildSystemPrompt(instructions, {
                user: c.toolCtx && c.toolCtx.caller,
                context: c.msg.context,
                prefixTime: config.prefixTime !== false
            }) + knowledgePrompt(blocks)
                + (context && !/\{\{\s*context\s*\}\}/.test(instructions) ? '\n\n' + context : '')
                + skillsPrompt(skills, skillServers) + (c.role === 'orchestrator' ? ownedPrompt(c.msg.dispatch.from) : '')
                + (searchActive ? toolSearchPrompt(toolset, toolSearchNames) : '')
                + (toolset.unavailable.length ? '\n\n' + toolset.unavailable.join('\n') : '');

            const flow = approvalWired();
            const confirm = !c.canPause && !flow ? 'refuse' : 'pause';
            const total = { modelCalls: 0, toolCalls: [], usage: {} };
            const add = r => {
                total.modelCalls += r.modelCalls || 0;
                total.toolCalls.push(...(r.toolCalls || []));
                for (const [k, v] of Object.entries(r.usage || {})) total.usage[k] = (total.usage[k] || 0) + v;
            };
            let resume = c.resume;
            for (;;) {
                const result = await chain.run(c.outer.concat(node.id), () => runAgent({
                    chat: args => trace.timed(model.model, () => model.chat(args), r => c.runs.push(r)),
                    toolset,
                    system,
                    history: c.history,
                    input: c.input,
                    maxSteps,
                    capChars,
                    readResults: config.readResults !== false,
                    onToolCall: t => c.made.push(t),
                    signal: c.signal,
                    user: c.toolCtx && c.toolCtx.caller,
                    metadata: { agent: name, correlation_id: String(c.correlationId || ''),
                        ...(c.claims && c.claims.client_id ? { client: String(c.claims.client_id) } : {}) },
                    ctx: c.toolCtx,
                    toolSearch: { active: searchActive, loaded: c.loadedTools },
                    confirm,
                    resume,
                    onProgress: p => {
                        node.status({ fill: 'blue', shape: 'dot', text: p.label });
                        const line = progressLine(p, c.msg.conversation && c.msg.conversation.language);
                        if (!line || c.shown.has(line)) return;
                        c.shown.add(line);
                        c.send([null, Object.assign(channelFields(c.msg, RED.util.cloneMessage), {
                            topic: 'progress', payload: line, progress: p, agent: name,
                            sessionId: c.conversationId, correlationId: c.correlationId, _mcpCallId: c.msg._mcpCallId
                        }), null]);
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
                if (c.canPause) late.set(id, { msg: keepFor(c.msg), pending, expiresAt });
                let approved;
                if (flow) {
                    const request = { id, agent: name, agentId: node.id, user: c.toolCtx && c.toolCtx.caller, session: c.conversationId,
                        calls, text, expiresAt };
                    c.send([null, null, { topic: 'approval', payload: request, approval: request, agent: name,
                        sessionId: c.conversationId, correlationId: c.correlationId }]);
                    node.status({ fill: 'yellow', shape: 'ring', text: 'waiting for approval' });
                    c.timer.pause();
                    try {
                        approved = await waitForFlow(id, c.signal);
                    } finally {
                        c.timer.resume();
                    }
                }
                if (approved === undefined && c.canPause) return { result, toolset, searchActive, pending };
                late.delete(id);
                resume = { paused: result.paused, approved: approved === true };
            }
        }

        node.on('input', async function (msg, send, done) {
            const started = Date.now();

            // A flow's answer to an approval request: to the run waiting for it, or — after the
            // conversation answered — a late approval, which goes on with the message it came with.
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
                msg = info.msg;
                // Nobody waits for this answer any more: it goes on to Conversation Out and the channel.
                delete msg._mcpCallId;
            }

            const claims = msg.jwtClaims || null;
            const correlationId = msg.correlationId || msg._msgid || crypto.randomUUID();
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
                send([msg, null, null]);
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

            // The conversation the turn belongs to, from Conversation In (or the dispatcher's copy).
            const conv = msg.conversation && typeof msg.conversation === 'object' ? msg.conversation : null;
            const conversationId = conv ? conv.id : undefined;
            // Who asks (lib/identity.js), for the model endpoint's user, {{user}} and tools that answer
            // per person.
            const asked = msg.conversation && typeof msg.conversation === 'object' ? msg.conversation : {};
            // For the trace: the run as it went, told once however it ends.
            const made = [];
            const runs = [];
            let question = '';
            const d = msg.dispatch && typeof msg.dispatch === 'object' ? msg.dispatch : {};
            const tell = extra => trace.emit('agent', () => ({ question: correlationId, session: conversationId, agent: name,
                model: model && model.model, caller: toolCtx.caller, from: d.from, route: d.route, kind: d.kind, round: d.round,
                input: question, modelRuns: runs, toolCalls: made, ms: Date.now() - started, ...extra }));
            const toolCtx = { claims, correlationId, caller: whoAsks(asked.caller, claims) };
            // Logins the tools found missing (lib/logins.js), one line each at the end of the answer.
            // An orchestrator's task leaves them for the agent that sums up (the same correlation id).
            const withLogins = (text, out) => {
                if (role === 'orchestrator' && msg.dispatch.kind === 'task') return text;
                const items = logins.take(correlationId);
                if (!items.length) return text;
                out.logins = logins.summary(items);
                return (text ? String(text).trimEnd() + '\n\n' : '') + logins.lines(items, asked.language).join('\n');
            };
            try {
                if (!model) throw new Error('No model configured');
                const input = lateApproval ? lateApproval.pending.input
                    : inputText(RED.util.evaluateNodeProperty(config.input || 'payload', config.inputType || 'msg', node, msg));
                question = input;
                if (!input.trim()) throw new Error('The input is empty');
                let history = conv && Array.isArray(conv.history) ? conv.history : [];
                const loadedTools = conv && conv.tools && Array.isArray(conv.tools[node.id]) ? conv.tools[node.id] : [];
                // A call can wait for the caller's next message only where Conversation Out keeps it; a
                // flow may set msg.conversation.caller alone, which is no conversation.
                const canPause = !!conv && !!conv.id && conv.memory !== false;
                if (conv && !Array.isArray(conv.notes)) conv.notes = [];

                // A call of this agent waiting in the conversation: this message approves it, cancels
                // it, or finds it expired. Either way it is no longer waiting.
                let resume = null;
                if (lateApproval) {
                    const waiting = lateApproval.pending;
                    if (Date.now() > waiting.expiresAt) {
                        node.warn('The approval came after the request had expired; the call was not made.');
                        return done();
                    }
                    resume = { paused: waiting.paused, approved: lateApproval.approved };
                    if (conv) { conv.pending = null; conv.input = waiting.input; }
                } else if (conv && conv.pending && conv.pending.agentId === node.id) {
                    const waiting = conv.pending;
                    conv.pending = null;
                    late.delete(waiting.id);
                    if (!waiting.expired && approve.re.test(input)) {
                        resume = { paused: waiting.paused, approved: true };
                        // The turn is the question that asked for the call, not the "yes".
                        conv.input = waiting.input;
                    } else {
                        const note = [{ role: 'user', content: waiting.input },
                            { role: 'assistant', content: notMadeNote(waiting.calls, waiting.expired ? 'expired' : 'declined') }];
                        conv.notes.push(...note);
                        history = history.concat(note);
                    }
                }

                const { result, toolset, searchActive, pending } = await converse({
                    msg, send, input, history, claims, correlationId, conversationId, canPause, role, outer,
                    resume, signal: ctrl.signal, timer, loadedTools, toolCtx, made, runs
                });

                const info = {
                    id: node.id, name, model: model.model, sessionId: conversationId,
                    modelCalls: result.modelCalls, toolCalls: result.toolCalls, usage: result.usage,
                    warnings: toolset.warnings,
                    toolSearch: { active: searchActive, offered: toolset.definitions.length, loaded: result.loadedTools },
                    ...(role ? { dispatch: role } : {}),
                    ...(resume ? { resumed: { id: lateApproval ? lateApproval.pending.id : undefined, approved: resume.approved } } : {})
                };
                tell({ answer: pending ? pending.text : result.text, modelCalls: result.modelCalls, usage: result.usage,
                    ...(result.ended ? { report: result.ended } : {}), ...(pending ? { pending: true } : {}),
                    ...(resume ? { approved: resume.approved } : {}), ...(result.stepLimitReached ? { stepLimitReached: true } : {}),
                    ...(result.repeatedCall ? { repeatedCall: result.repeatedCall } : {}) });
                if (pending) {
                    // Conversation Out keeps the call; the request is the answer for now.
                    conv.pending = pending;
                    msg.payload = withLogins((result.paused.text ? result.paused.text.trim() + '\n\n' : '') + pending.text, info);
                    msg.agent = Object.assign(info, { pending: { id: pending.id, expiresAt: pending.expiresAt },
                        durationMs: Date.now() - started });
                    send([msg, null, null]);
                    node.status({ fill: 'yellow', shape: 'ring', text: 'waiting for approval in the conversation' });
                    return done();
                }

                if (result.ended) {
                    // Handed back to the dispatcher that owns the question.
                    msg.dispatchReport = result.ended;
                    info.reported = true;
                }
                msg.payload = withLogins(result.text, info);
                if (lateApproval) delete msg.approval;
                msg.agent = Object.assign(info, { stepLimitReached: result.stepLimitReached,
                    ...(result.repeatedCall ? { repeatedCall: result.repeatedCall } : {}), durationMs: Date.now() - started });
                send([msg, null, null]);
                node.status({ fill: result.repeatedCall ? 'yellow' : 'green', shape: 'dot',
                    text: ((Date.now() - started) / 1000).toFixed(1) + ' s, ' + result.modelCalls + ' calls'
                        + (result.repeatedCall ? ', stopped: ' + result.repeatedCall.tool + ' repeated' : '') });
                done();
            } catch (e) {
                const reason = ctrl.signal.aborted && ctrl.signal.reason ? ctrl.signal.reason.message : e.message;
                node.status({ fill: 'red', shape: 'dot', text: reason.slice(0, 40) });
                tell({ error: reason });
                if (config.onError === 'catch') {
                    done(new Error(reason));
                } else {
                    // Answered on the output, so an MCP caller hears the reason instead of a timeout.
                    node.warn(reason);
                    const failed = { id: node.id, name, sessionId: conversationId, error: reason, durationMs: Date.now() - started };
                    msg.payload = withLogins('The agent could not answer: ' + reason, failed);
                    msg.agent = failed;
                    send([msg, null, null]);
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
        });
    }

    RED.nodes.registerType('ftb-agent', Agent);
};

module.exports.inputText = inputText;
module.exports.progressLine = progressLine;
module.exports.channelFields = channelFields;
module.exports.chain = chain;
module.exports.dispatchRole = dispatchRole;
module.exports.APPROVAL_PORT = APPROVAL_PORT;
