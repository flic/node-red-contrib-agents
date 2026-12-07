'use strict';
// The agent node: a message in, the agent loop (lib/agent-loop.js) over the configured tool
// sources, the answer out. msg is passed through, so a flow from MCP In through this node to
// MCP Out answers the tool call with msg._mcpCallId intact.
//
// Tool sources are remote MCP servers (ftb-mcp-client) and the MCP tools deployed in this
// Node-RED (an ftb-mcp-server node, called in-process like MCP Call does). Another agent exposed
// through MCP In on such a server is a tool like any other — that is how a coordinator hands over
// to a specialist, which runs with its own model, instructions and tools whoever calls it.

const { AsyncLocalStorage } = require('node:async_hooks');
const { runAgent } = require('../lib/agent-loop');
const { buildToolset } = require('../lib/tools');
const { createSessionStore } = require('../lib/memory');
const { buildSystemPrompt } = require('../lib/template');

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

// An ftb-mcp-server node as a tool source. Its flow-side surface answers the envelope
// { ok, content | text } or { ok: false, message } (lib/tool-result.js in that package).
function localSource(server, filter, label) {
    return {
        label,
        filter,
        list: async () => (typeof server.listTools === 'function' ? server.listTools() : []),
        call: async (name, args, ctx) => {
            const r = await server.callTool(name, args, ctx.claims || null);
            if (!r || r.ok === false) {
                return { isError: true, content: [{ type: 'text', text: (r && r.message) || 'Tool failed' }] };
            }
            if (Array.isArray(r.content)) return { content: r.content };
            return { content: [{ type: 'text', text: r.text === undefined ? '' : String(r.text) }] };
        }
    };
}

function remoteSource(client, filter) {
    return {
        label: typeof client.label === 'function' ? client.label() : 'MCP',
        filter,
        list: signal => client.listTools(signal),
        call: (name, args, ctx, signal) => client.callTool(name, args, signal)
    };
}

module.exports = function (RED) {
    function contextStore(node, storeName) {
        const ctx = node.context();
        const store = storeName || undefined;
        return {
            get: key => new Promise((resolve, reject) =>
                ctx.get(key, store, (err, v) => err ? reject(err) : resolve(v))),
            set: (key, value) => new Promise((resolve, reject) =>
                ctx.set(key, value, store, err => err ? reject(err) : resolve())),
            keys: () => new Promise((resolve, reject) =>
                ctx.keys(store, (err, k) => err ? reject(err) : resolve(k || [])))
        };
    }

    function Agent(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const model = RED.nodes.getNode(config.model);
        const name = config.name || 'agent';

        const maxSteps  = Number(config.maxSteps) || 10;
        const capChars  = config.capChars === '' || config.capChars === undefined ? 40000 : Number(config.capChars);
        const timeoutMs = (Number(config.timeout) || 120) * 1000;
        const memoryMode = config.memory || 'answers';
        const sessions = memoryMode === 'off' ? null : createSessionStore(contextStore(node, config.memoryStore), {
            mode: memoryMode,
            maxTurns: config.maxTurns === '' || config.maxTurns === undefined ? 20 : Number(config.maxTurns),
            ttlMs: (config.ttlHours === '' || config.ttlHours === undefined ? 168 : Number(config.ttlHours)) * 3600 * 1000
        });

        // Two tool sources, each a config property of its own so that Node-RED counts the agent as a
        // user of the config node (a list of ids is invisible to it, and the editor offered the
        // client for deletion as unused).
        const sources = [];
        if (config.mcpClient) {
            const client = RED.nodes.getNode(config.mcpClient);
            if (!client || typeof client.listTools !== 'function') {
                node.warn('MCP client ' + config.mcpClient + ' is not deployed; the agent runs without it.');
            } else {
                sources.push(remoteSource(client, config.mcpFilter));
            }
        }
        if (config.localServer) {
            const server = RED.nodes.getNode(config.localServer);
            if (!server || typeof server.callTool !== 'function') {
                node.warn('MCP server ' + config.localServer + ' is not deployed; the agent runs without its tools.');
            } else {
                sources.push(localSource(server, config.localFilter, 'local:' + (server.name || config.localServer)));
            }
        }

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

            const outer = chain.getStore() || [];
            if (outer.includes(node.id) || outer.length >= MAX_DEPTH) {
                msg.payload = outer.includes(node.id)
                    ? 'Refused: agent "' + name + '" is already part of this call chain and would call itself.'
                    : 'Refused: agents are nested ' + outer.length + ' deep, the limit is ' + MAX_DEPTH + '.';
                msg.agent = { error: msg.payload, durationMs: 0 };
                send([msg, null]);
                return done();
            }

            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(new Error('The agent timed out after ' + timeoutMs / 1000 + ' s')), timeoutMs);
            running.add(ctrl);
            idle();

            let sessionId;
            try {
                if (!model) throw new Error('No model configured');
                const input = inputText(RED.util.evaluateNodeProperty(config.input || 'payload', config.inputType || 'msg', node, msg));
                if (!input.trim()) throw new Error('The input is empty');
                const rawSession = config.sessionType === 'none' ? undefined
                    : RED.util.evaluateNodeProperty(config.session || 'sessionId', config.sessionType || 'msg', node, msg);
                // Sessions are per caller: a session id guessed or reused by someone else opens
                // that someone's own, empty history rather than the other person's.
                sessionId = rawSession === undefined || rawSession === null || rawSession === ''
                    ? undefined : String(rawSession);
                const memoryKey = sessionId ? ((claims && claims.sub) || 'anonymous') + ':' + sessionId : undefined;

                const history = sessions && memoryKey ? await sessions.load(memoryKey) : [];
                const system = buildSystemPrompt(config.instructions || '', {
                    user: claims && claims.sub,
                    context: msg.context,
                    prefixTime: config.prefixTime !== false
                });

                const toolset = await buildToolset(sources, ctrl.signal);
                for (const w of toolset.warnings) node.warn(w);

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
                    onProgress: p => {
                        node.status({ fill: 'blue', shape: 'dot', text: p.label });
                        send([null, {
                            topic: 'progress', payload: p, agent: name,
                            sessionId, correlationId, _mcpCallId: msg._mcpCallId
                        }]);
                    }
                }));

                if (sessions && memoryKey) await sessions.append(memoryKey, history, result.newMessages);

                msg.payload = result.text;
                msg.agent = {
                    name, model: model.model, sessionId,
                    modelCalls: result.modelCalls, toolCalls: result.toolCalls, usage: result.usage,
                    stepLimitReached: result.stepLimitReached, warnings: toolset.warnings,
                    durationMs: Date.now() - started
                };
                send([msg, null]);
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
                    send([msg, null]);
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
module.exports.localSource = localSource;
module.exports.chain = chain;
