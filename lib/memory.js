'use strict';
// Conversation memory per session, kept in whatever store the caller hands in (the Conversation
// nodes use Node-RED's context store, so a persistent one survives restarts).
//
// What is kept: the user's turns and the final answers only, so follow-up questions work and the
// history stays small. Tool calls and results are not kept: whoever answers a turn — one agent or
// another behind a dispatcher — writes it, and another agent's tool calls do not belong in the
// next one's history. Alongside the messages: the tools tool search loaded, per agent, and at most
// one call waiting for a person's approval.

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

// Only what is worth keeping from one turn's new messages.
function keep(newMessages) {
    return newMessages.filter(m => m.role === 'user' || (m.role === 'assistant' && !m.tool_calls && m.content));
}

// The tools loaded per agent: { agentId: [names] }. An entry from before 0.9.0 held one list for
// the session's only agent; it is dropped, and tool search loads again what it needs.
function toolsOf(entry) {
    const t = entry && entry.tools;
    if (!t || typeof t !== 'object' || Array.isArray(t)) return {};
    const out = {};
    for (const [k, v] of Object.entries(t)) if (Array.isArray(v)) out[k] = v.filter(n => typeof n === 'string');
    return out;
}

const MAX_TOOLS = 30;

// store: { get(key) → Promise<value>, set(key, value) → Promise, keys() → Promise<string[]> }
function createSessionStore(store, opts) {
    const options  = opts || {};
    const maxTurns = options.maxTurns === undefined ? 20 : options.maxTurns;
    const ttlMs    = options.ttlMs === undefined ? 7 * 24 * 3600 * 1000 : options.ttlMs;
    const now      = options.now || Date.now;
    const prefix   = options.prefix || 'session:';

    const keyOf = id => prefix + id;

    // The session's messages, and the tools tool search loaded in it, per agent.
    async function loadState(sessionId) {
        const empty = { messages: [], tools: {} };
        if (!sessionId) return empty;
        const entry = await store.get(keyOf(sessionId));
        if (!entry || !Array.isArray(entry.messages)) return empty;
        if (ttlMs && typeof entry.updated === 'number' && now() - entry.updated > ttlMs) return empty;
        return {
            messages: repair(windowTurns(entry.messages, maxTurns)),
            tools: toolsOf(entry)
        };
    }

    async function load(sessionId) {
        return (await loadState(sessionId)).messages;
    }

    // tools: { agentId: names loaded so far } for the agents that answered, merged into the others';
    // the latest MAX_TOOLS kept per agent. A call waiting for approval in the session stays: it may
    // be another agent's.
    async function append(sessionId, history, newMessages, tools) {
        if (!sessionId) return;
        const messages = windowTurns(history.concat(keep(newMessages)), maxTurns);
        const entry = { updated: now(), messages };
        const before = await store.get(keyOf(sessionId));
        const merged = toolsOf(before);
        for (const [agent, names] of Object.entries(tools || {})) {
            if (Array.isArray(names) && names.length) merged[agent] = [...new Set(names)].slice(-MAX_TOOLS);
        }
        if (Object.keys(merged).length) entry.tools = merged;
        if (before && before.pending) entry.pending = before.pending;
        await store.set(keyOf(sessionId), entry);
    }

    // The call waiting for a person's approval in the session (nodes/agent.js), at most one. It is
    // answered also when it has expired, so the agent can say so instead of the user's "yes"
    // arriving without context; expired tells which.
    async function getPending(sessionId) {
        if (!sessionId) return null;
        const entry = await store.get(keyOf(sessionId));
        const p = entry && entry.pending;
        if (!p || typeof p !== 'object') return null;
        return Object.assign({}, p, { expired: typeof p.expiresAt === 'number' && now() > p.expiresAt });
    }

    async function setPending(sessionId, pending) {
        if (!sessionId) return;
        const entry = Object.assign({ messages: [] }, await store.get(keyOf(sessionId)), { updated: now() });
        if (pending) entry.pending = pending;
        else delete entry.pending;
        await store.set(keyOf(sessionId), entry);
    }

    const clearPending = sessionId => setPending(sessionId, null);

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

    return { load, loadState, append, clear, prune, getPending, setPending, clearPending };
}

module.exports = { windowTurns, repair, keep, createSessionStore };
