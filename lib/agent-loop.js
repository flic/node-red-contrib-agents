'use strict';
// The agent loop: model → tool calls → results → model, until the model answers without calling
// a tool or the step limit is reached. At the limit one more call is made with tools switched off,
// so the caller always gets an answer built from what was found rather than an error.
//
// Tool calls of one step run in parallel. A tool that fails, times out or gets arguments that are
// not JSON answers the model with the reason, so the model can correct itself; only the model
// endpoint failing ends the run.

const { toModelContent } = require('./tools');

// A short, argument-free description of a tool call, for progress output. Through LiteLLM's tool
// search the real tool is an argument of mcp_tool_call, and its name is "<server>-<tool>".
function progressLabel(name, args) {
    if (name === 'mcp_tool_search') return { label: 'Searching for tools', tool: name };
    let tool = name;
    if (name === 'mcp_tool_call' && args && typeof args === 'object') {
        tool = String(args.tool_name || args.name || name);
    }
    const dash = tool.indexOf('-');
    const source = dash > 0 ? tool.slice(0, dash) : '';
    return { label: 'Calling ' + tool, tool, source };
}

function addUsage(total, usage) {
    if (!usage) return;
    for (const k of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
        if (typeof usage[k] === 'number') total[k] = (total[k] || 0) + usage[k];
    }
}

function parseArgs(raw) {
    if (raw === undefined || raw === null || raw === '') return { args: {} };
    if (typeof raw === 'object') return { args: raw };
    try {
        const args = JSON.parse(raw);
        return { args: args && typeof args === 'object' ? args : {} };
    } catch (e) {
        return { error: 'The arguments were not valid JSON (' + e.message + '). Call the tool again with a JSON object.' };
    }
}

function assistantMessage(message) {
    const m = { role: 'assistant', content: message.content === undefined ? null : message.content };
    if (Array.isArray(message.tool_calls) && message.tool_calls.length) m.tool_calls = message.tool_calls;
    return m;
}

// opts: { chat, toolset, system, history, input, maxSteps, capChars, onProgress, signal,
//         user, metadata, ctx }
async function runAgent(opts) {
    const chat      = opts.chat;
    const toolset   = opts.toolset || { definitions: [], invoke: async () => ({}) };
    const maxSteps  = opts.maxSteps || 10;
    const capChars  = opts.capChars === undefined ? 40000 : opts.capChars;
    const onProgress = opts.onProgress || (() => {});
    const signal    = opts.signal;
    const ctx       = opts.ctx || {};

    const messages = [];
    if (opts.system) messages.push({ role: 'system', content: opts.system });
    for (const m of opts.history || []) messages.push(m);
    const firstNew = messages.length;
    messages.push({ role: 'user', content: opts.input });

    const usage = {};
    const toolCalls = [];
    let modelCalls = 0;
    const tools = toolset.definitions && toolset.definitions.length ? toolset.definitions : undefined;
    const call = async (toolChoice) => {
        if (signal && signal.aborted) throw signal.reason || new Error('aborted');
        modelCalls++;
        const res = await chat({ messages, tools, toolChoice, user: opts.user, metadata: opts.metadata, signal });
        addUsage(usage, res.usage);
        return res;
    };

    for (let step = 0; step < maxSteps; step++) {
        const res = await call();
        const message = res.message || {};
        messages.push(assistantMessage(message));
        const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
        if (!calls.length || !tools) {
            return finish(message.content, false);
        }
        const results = await Promise.all(calls.map(async c => {
            const name = (c.function && c.function.name) || '';
            const parsed = parseArgs(c.function && c.function.arguments);
            const started = Date.now();
            const p = progressLabel(name, parsed.args);
            onProgress(Object.assign({ step: step + 1 }, p));
            let content;
            let isError = false;
            let truncated = false;
            if (parsed.error) {
                content = parsed.error; isError = true;
            } else {
                try {
                    const result = await toolset.invoke(name, parsed.args, ctx, signal);
                    ({ text: content, isError, truncated } = toModelContent(result, capChars));
                } catch (e) {
                    if (signal && signal.aborted) throw e;
                    content = 'Tool error: ' + (e && e.message ? e.message : String(e));
                    isError = true;
                }
            }
            toolCalls.push({ step: step + 1, tool: p.tool, ok: !isError, truncated, chars: content.length, ms: Date.now() - started });
            return { role: 'tool', tool_call_id: c.id, content };
        }));
        for (const r of results) messages.push(r);
    }

    // Step limit: answer from what has been gathered, without calling more tools.
    const last = await call('none');
    const message = last.message || {};
    messages.push(assistantMessage(Object.assign({}, message, { tool_calls: undefined })));
    return finish(message.content, true);

    function finish(text, stepLimitReached) {
        return {
            text: typeof text === 'string' ? text : (text === null || text === undefined ? '' : JSON.stringify(text)),
            newMessages: messages.slice(firstNew),
            modelCalls,
            toolCalls,
            usage,
            stepLimitReached
        };
    }
}

module.exports = { runAgent, progressLabel, parseArgs };
