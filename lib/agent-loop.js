'use strict';
// The agent loop: model → tool calls → results → model, until the model answers without calling
// a tool or the step limit is reached. At the limit one more call is made with tools switched off,
// so the caller always gets an answer built from what was found rather than an error.
//
// Tool calls of one step run in parallel. A tool that fails, times out or gets arguments that are
// not JSON answers the model with the reason, so the model can correct itself; only the model
// endpoint failing ends the run.

const { toModelContent, capText, roundCaps } = require('./tools');

// Tool search: with it on, the model starts with the tools marked always and this one, and the
// tools it finds are loaded — sent with every later model call of the run. A run that starts
// from a session gets the tools loaded in its earlier turns.
const SEARCH_TOOL = 'search_tools';
const SEARCH_DEFINITION = {
    type: 'function',
    function: {
        name: SEARCH_TOOL,
        description: 'Find more tools and load them. Describe what you need in English, with words likely to '
            + 'be in the tool names (list, get, container, logs, …), or give the exact names. The tools found are '
            + 'added to your tools, and you call them directly by name.',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'What the tools should do, in English keywords' },
                names: { type: 'array', items: { type: 'string' }, description: 'Exact tool names to load' },
                limit: { type: 'integer', minimum: 1, maximum: 10, description: 'At most this many (default 5)' }
            }
        }
    }
};

// The section after the instructions when tool search is on. With listNames the names the model
// can load are listed per source, without descriptions.
function toolSearchPrompt(toolset, listNames) {
    let text = '\n\n## More tools\n'
        + 'You have more tools than the ones you see. Find them with ' + SEARCH_TOOL + ' — describe what you '
        + 'need in English, with words likely to be in the tool names, or give exact names — and call the tools '
        + 'it loads directly by name. Search for several at once when you know what you need.';
    if (listNames) {
        const pinned = toolset.pinned || new Set();
        const lines = (toolset.catalog || []).map(c => ({ label: c.label, names: c.names.filter(n => !pinned.has(n)) }))
            .filter(c => c.names.length)
            .map(c => '- ' + c.label + ': ' + c.names.join(', '));
        if (lines.length) text += '\nTools you can load:\n' + lines.join('\n');
    }
    return text;
}

function firstSentence(text) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    const m = t.match(/^(.{20,}?[.!?])\s/);
    const s = m ? m[1] : t;
    return s.length > 160 ? s.slice(0, 157) + '…' : s;
}

// A short, argument-free description of a tool call, for progress output. Through LiteLLM's tool
// search the real tool is an argument of mcp_tool_call, and its name is "<server>-<tool>".
function progressLabel(name, args) {
    if (name === 'mcp_tool_search' || name === SEARCH_TOOL) return { label: 'Searching for tools', tool: name };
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
    // Prompt-cache hits (OpenAI-compatible): shows whether a tool list that changes mid-run
    // costs the cache.
    const cached = usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens;
    if (typeof cached === 'number') total.cached_tokens = (total.cached_tokens || 0) + cached;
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
//         user, metadata, ctx, toolSearch: { active, loaded: [names] } }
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
    const all = toolset.definitions || [];
    const hasTools = all.length > 0;
    const search = opts.toolSearch && opts.toolSearch.active && hasTools ? opts.toolSearch : null;
    const pinned = toolset.pinned || new Set();
    const known = name => typeof toolset.resolve === 'function' ? !!toolset.resolve(name) : all.some(d => d.function.name === name);
    const loaded = new Set(search ? (search.loaded || []).filter(n => known(n) && !pinned.has(n)) : []);
    // Without tool search every definition, as before; with it what is pinned or loaded, and search_tools.
    const currentTools = () => {
        if (!hasTools) return undefined;
        if (!search) return all;
        return all.filter(d => pinned.has(d.function.name) || loaded.has(d.function.name)).concat(SEARCH_DEFINITION);
    };
    const searchTools = args => {
        const names = Array.isArray(args.names) ? args.names.map(String) : [];
        const found = typeof toolset.search === 'function' ? toolset.search(String(args.query || ''), names, args.limit) : [];
        if (!found.length) {
            return 'No tools matched. Try other words — in English, as they would appear in tool names — or exact names.';
        }
        const lines = found.map(n => {
            const was = pinned.has(n) || loaded.has(n);
            if (!pinned.has(n)) loaded.add(n);
            const d = all.find(x => x.function.name === n);
            return '- ' + n + (was ? ' (already loaded)' : '') + ': ' + firstSentence(d && d.function.description);
        });
        return 'Loaded ' + found.length + ' tool' + (found.length === 1 ? '' : 's') + '. Call them directly by name:\n' + lines.join('\n');
    };
    const call = async (toolChoice) => {
        if (signal && signal.aborted) throw signal.reason || new Error('aborted');
        modelCalls++;
        const tools = currentTools();
        const res = await chat({ messages, tools, toolChoice, user: opts.user, metadata: opts.metadata, signal });
        addUsage(usage, res.usage);
        return res;
    };

    for (let step = 0; step < maxSteps; step++) {
        const res = await call();
        const message = res.message || {};
        messages.push(assistantMessage(message));
        const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
        if (!calls.length || !hasTools) {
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
            if (parsed.error) {
                content = parsed.error; isError = true;
            } else if (search && name === SEARCH_TOOL) {
                content = searchTools(parsed.args);
            } else {
                // A tool the model calls without searching first is loaded too, if the agent has it.
                if (search && !pinned.has(name) && known(name)) loaded.add(name);
                try {
                    const result = await toolset.invoke(name, parsed.args, ctx, signal);
                    ({ text: content, isError } = toModelContent(result, 0));
                } catch (e) {
                    if (signal && signal.aborted) throw e;
                    content = 'Tool error: ' + (e && e.message ? e.message : String(e));
                    isError = true;
                }
            }
            return { id: c.id, tool: p.tool, content, isError, ms: Date.now() - started };
        }));
        // The cap is shared by all results of the round (lib/tools roundCaps).
        const caps = roundCaps(results.map(r => r.content.length), capChars);
        results.forEach((r, i) => {
            const { text, truncated } = capText(r.content, caps[i], { capChars, count: results.length });
            toolCalls.push({ step: step + 1, tool: r.tool, ok: !r.isError, truncated, chars: text.length, ms: r.ms });
            messages.push({ role: 'tool', tool_call_id: r.id, content: text });
        });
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
            loadedTools: [...loaded],
            modelCalls,
            toolCalls,
            usage,
            stepLimitReached
        };
    }
}

module.exports = { runAgent, progressLabel, parseArgs, SEARCH_TOOL, toolSearchPrompt };
