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

const { AsyncLocalStorage } = require('node:async_hooks');
const { runAgent, SEARCH_TOOL, toolSearchPrompt } = require('../lib/agent-loop');
const { buildToolset } = require('../lib/tools');
const { wiredNodes } = require('../lib/wiring');
const { collectSkills, skillsPrompt, skillSource } = require('../lib/skills');
const { createSessionStore } = require('../lib/memory');
const { buildSystemPrompt } = require('../lib/template');
const { contextStore, SHARED_PREFIX } = require('../lib/context-store');
const { joinedInput } = require('../lib/dispatch');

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

        node.on('input', async function (msg, send, done) {
            const started = Date.now();
            const claims = msg.jwtClaims || null;
            const correlationId = msg.correlationId || msg._msgid;
            msg.correlationId = correlationId;

            // Calls nested in-process (chain) and messages routed by dispatchers (msg.dispatch.chain).
            const outer = (chain.getStore() || []).concat(
                msg.dispatch && Array.isArray(msg.dispatch.chain) ? msg.dispatch.chain : []);
            const role = dispatchRole(msg);
            if (outer.includes(node.id) || outer.length >= MAX_DEPTH) {
                msg.payload = outer.includes(node.id)
                    ? 'Refused: agent "' + name + '" is already part of this call chain and would call itself.'
                    : 'Refused: agents are nested ' + outer.length + ' deep, the limit is ' + MAX_DEPTH + '.';
                msg.agent = { error: msg.payload, durationMs: 0 };
                send([msg, null, null]);
                return done();
            }

            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(new Error('The agent timed out after ' + timeoutMs / 1000 + ' s')), timeoutMs);
            running.add(ctrl);
            idle();

            let sessionId;
            try {
                if (!model) throw new Error('No model configured');
                // A summary's turn is the question that was asked, not the specialists' answers.
                const input = role === 'summary' ? joinedInput(msg.dispatch.question, msg.payload)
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
                const memoryKey = sessionId && role !== 'task' ? ((claims && claims.sub) || 'anonymous') + ':' + sessionId : undefined;

                const state = sessions && memoryKey ? await sessions.loadState(memoryKey) : { messages: [], tools: [] };
                const history = state.messages;
                const { sources, skills, warnings: skillWarnings } = wired();

                const toolset = await buildToolset(skills.length ? sources.concat(skillSource(skills)) : sources,
                    ctrl.signal, { reserved: [SEARCH_TOOL] });
                toolset.warnings.unshift(...skillWarnings);
                for (const w of toolset.warnings) node.warn(w);

                // Tool search: on, or auto when the definitions the model would get are longer than the
                // limit — and only when there is something to search for besides the pinned tools.
                const deferred = toolset.definitions.filter(d => !toolset.pinned.has(d.function.name));
                const searchActive = deferred.length > 0 && (toolSearchMode === 'on'
                    || (toolSearchMode === 'auto' && JSON.stringify(toolset.definitions).length > toolSearchChars));

                const system = buildSystemPrompt(config.instructions || '', {
                    user: claims && claims.sub,
                    context: msg.context,
                    prefixTime: config.prefixTime !== false
                }) + skillsPrompt(skills) + (searchActive ? toolSearchPrompt(toolset, toolSearchNames) : '');

                const result = await chain.run(outer.concat(node.id), () => runAgent({
                    chat: args => model.chat(args),
                    toolset,
                    system,
                    history,
                    input,
                    maxSteps,
                    capChars,
                    signal: ctrl.signal,
                    user: claims && claims.sub,
                    metadata: { agent: name, correlation_id: String(correlationId || ''),
                        ...(claims && claims.client_id ? { client: String(claims.client_id) } : {}) },
                    ctx: { claims, correlationId },
                    toolSearch: { active: searchActive, loaded: state.tools },
                    onProgress: p => {
                        node.status({ fill: 'blue', shape: 'dot', text: p.label });
                        send([null, {
                            topic: 'progress', payload: p, agent: name,
                            sessionId, correlationId, _mcpCallId: msg._mcpCallId
                        }, null]);
                    }
                }));

                if (sessions && memoryKey) {
                    const turn = role === 'summary' && result.newMessages[0] && result.newMessages[0].role === 'user'
                        ? [{ role: 'user', content: msg.dispatch.question }].concat(result.newMessages.slice(1))
                        : result.newMessages;
                    await sessions.append(memoryKey, history, turn, result.loadedTools);
                }

                msg.payload = result.text;
                msg.agent = {
                    name, model: model.model, sessionId,
                    modelCalls: result.modelCalls, toolCalls: result.toolCalls, usage: result.usage,
                    stepLimitReached: result.stepLimitReached, warnings: toolset.warnings,
                    toolSearch: { active: searchActive, offered: toolset.definitions.length, loaded: result.loadedTools },
                    ...(role ? { dispatch: role } : {}),
                    durationMs: Date.now() - started
                };
                send([msg, null, null]);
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
                    send([msg, null, null]);
                    done();
                }
            } finally {
                clearTimeout(timer);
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
