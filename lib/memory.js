'use strict';
// Conversation memory per session, kept in whatever store the caller hands in (the node uses
// Node-RED's context store, so a persistent one survives restarts).
//
// What is kept is a choice. "answers" keeps the user's turns and the agent's final answers only:
// follow-up questions work and the history stays small. "full" keeps tool calls and results too,
// as ADK and LibreChat do, at the price of resending every tool result with every later turn.

// From the start of the n-th last user message: a window of whole turns, never half a turn.
function windowTurns(messages, maxTurns) {
    if (!maxTurns || maxTurns <= 0) return messages.slice();
    let seen = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user' && ++seen === maxTurns) return messages.slice(i);
    }
    return messages.slice();
}

// A provider refuses a history where an assistant's tool call has no result, or a tool result
// answers no call — which is what a crash or timeout in the middle of a turn leaves behind.
// Such assistant messages lose their tool calls (or disappear if that was all they held), and
// orphaned results are dropped.
function repair(messages) {
    const out = [];
    for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
            const results = [];
            let j = i + 1;
            while (j < messages.length && messages[j].role === 'tool') { results.push(messages[j]); j++; }
            const answered = new Set(results.map(r => r.tool_call_id));
            const complete = m.tool_calls.every(c => answered.has(c.id));
            if (complete) {
                out.push(m);
                const ids = new Set(m.tool_calls.map(c => c.id));
                for (const r of results) if (ids.has(r.tool_call_id)) out.push(r);
            } else if (m.content) {
                out.push({ role: 'assistant', content: m.content });
            }
            i = j - 1;
            continue;
        }
        if (m.role === 'tool') continue;           // a result with no call before it
        out.push(m);
    }
    return out;
}

// Only what is worth keeping from one turn's new messages, per mode.
function keep(newMessages, mode) {
    if (mode === 'full') return newMessages.slice();
    return newMessages.filter(m => m.role === 'user' || (m.role === 'assistant' && !m.tool_calls && m.content));
}

// store: { get(key) → Promise<value>, set(key, value) → Promise, keys() → Promise<string[]> }
function createSessionStore(store, opts) {
    const options  = opts || {};
    const maxTurns = options.maxTurns === undefined ? 20 : options.maxTurns;
    const ttlMs    = options.ttlMs === undefined ? 7 * 24 * 3600 * 1000 : options.ttlMs;
    const mode     = options.mode === 'full' ? 'full' : 'answers';
    const now      = options.now || Date.now;
    const prefix   = options.prefix || 'session:';

    const keyOf = id => prefix + id;

    async function load(sessionId) {
        if (!sessionId) return [];
        const entry = await store.get(keyOf(sessionId));
        if (!entry || !Array.isArray(entry.messages)) return [];
        if (ttlMs && typeof entry.updated === 'number' && now() - entry.updated > ttlMs) return [];
        return repair(windowTurns(entry.messages, maxTurns));
    }

    async function append(sessionId, history, newMessages) {
        if (!sessionId) return;
        const messages = windowTurns(history.concat(keep(newMessages, mode)), maxTurns);
        await store.set(keyOf(sessionId), { updated: now(), messages });
    }

    async function clear(sessionId) {
        if (sessionId) await store.set(keyOf(sessionId), undefined);
    }

    // Sessions nobody has used within the TTL are removed; called now and then, not per turn.
    async function prune() {
        if (!ttlMs || typeof store.keys !== 'function') return 0;
        let removed = 0;
        for (const key of await store.keys()) {
            if (!key.startsWith(prefix)) continue;
            const entry = await store.get(key);
            if (!entry || typeof entry.updated !== 'number' || now() - entry.updated > ttlMs) {
                await store.set(key, undefined);
                removed++;
            }
        }
        return removed;
    }

    return { load, append, clear, prune, mode };
}

module.exports = { windowTurns, repair, keep, createSessionStore };
