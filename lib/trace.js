'use strict';
// The trace (0.27.0): what the nodes tell about a question, for whoever listens — the Trace node, which
// sends it on to a flow. Events and not an assembled record: each is told when it happens, with the id
// of the question it belongs to (msg.correlationId), so nothing is held in memory here, a question that
// never finished is still seen, and what the person says next is one more event in the same session.
//
//   turn    Conversation In: what the person said           { conversation, session, turn, caller, isNew, input }
//   route   Dispatcher: each choice its model made          { dispatcher, model, round, kind, tasks, reason, offered, usage, modelRun, ms }
//   agent   LLM-Agent: a run                                { agent, model, from, route, kind, round, input, answer, modelRuns, toolCalls, … }
//   answer  Dispatcher: the answer to the question          { dispatcher, route, rounds, routedTo, answer, usage, ms }
//   end     Conversation Out: the turn is written           { conversation, session, turn, answer }
//
// One emitter for every node of the package in this Node-RED, as the dispatcher's calls are.

const listeners = new Set();

// What a model call used, flat, whichever way the endpoint nests it.
function tokens(usage) {
    if (!usage || typeof usage !== 'object') return undefined;
    const p = usage.prompt_tokens_details || {};
    const c = usage.completion_tokens_details || {};
    const out = { prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens, cached_tokens: p.cached_tokens,
        cache_write_tokens: p.cache_write_tokens === undefined ? p.cache_creation_tokens : p.cache_write_tokens, reasoning_tokens: c.reasoning_tokens };
    for (const k of Object.keys(out)) if (typeof out[k] !== 'number') delete out[k];
    return out;
}

// One model call, made by call(), and told as { start, ms, model, ok, usage, finishReason, error }:
// a failed one too, since those are what someone looks for.
async function timed(model, call, tell) {
    const from = Date.now();
    const run = extra => tell({ start: new Date(from).toISOString(), ms: Date.now() - from, model, ...extra });
    try {
        const res = await call();
        run({ ok: true, usage: tokens(res && res.usage), finishReason: (res && res.finishReason) || undefined });
        return res;
    } catch (e) {
        run({ ok: false, error: e && e.message ? e.message : String(e) });
        throw e;
    }
}

module.exports = {
    timed,
    listen(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
    },
    // build is called only when someone listens. Telling never fails the node that tells: a trace that
    // cannot be written must not cost anyone their answer.
    emit(type, build) {
        if (!listeners.size) return;
        let event;
        try {
            event = Object.assign({ time: new Date().toISOString(), type }, build());
        } catch { return; }
        for (const fn of listeners) {
            try { fn(event); } catch { /* the listener's own fault */ }
        }
    }
};
