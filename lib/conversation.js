'use strict';
// The conversation layer, channel-neutral: what the Conversation config node runs, free of Node-RED
// so it can be tested on its own. Ported from node-red-contrib-spectrum 0.1 (sessions.js, turns.js),
// which had it from spectrum-gateway, and from the agents' own memory (lib/memory.js).
//
// Per caller and thread — a chat, an MCP caller's session, whatever the flow says belongs together;
// the caller is who asks (the Conversation config node says where to read it, by default
// msg.jwtClaims.sub), so two people in the same thread never wait for or share each other's turns:
//   - lines in a burst are batched into one turn (window > 0), or each message is its own turn;
//   - one turn at a time: while an agent works on a turn, new lines wait for the next one, so two
//     runs never write the same conversation at once;
//   - a session: a new one after silence or at the day's change, if configured, or by reset;
//   - memory: the turn goes out with the session's history, and Conversation Out writes the turn
//     once, whoever answered — one agent, another behind a dispatcher, or one summing up after a
//     Join. Dispatchers and agents only read it, from msg.conversation;
//   - notes: what was sent to the person without the agent (a notification), laid in front of the
//     next turn, so that "what?" has an answer.
//
// msg.conversation, as a turn leaves: { id, thread, caller, key, turn, isNew, reason, input, history,
// tools, pending, notes, memory, language }. Dispatchers and agents may change pending and notes and input
// (see nodes/agent.js); everything else is read only.

const { createSessionStore } = require('./memory');

const SHARED_PREFIX = 'ftb-agents:conversation:';
const SESSION_PREFIX = 'ftb-agents:session:';
const MAX_NOTES = 5;

function dayIn(ms, timeZone) {
    try {
        return new Date(ms).toLocaleDateString('sv-SE', { timeZone: timeZone || undefined });
    } catch {
        return new Date(ms).toLocaleDateString('sv-SE');
    }
}

// Empty when nobody is named (0.38.0; "anonymous" before): whoever reads it only has to ask if it is set.
const callerOf = entry => String((entry && (entry.caller || entry.sub)) || '');
// One key for what belongs to a caller in a thread: the queue of turns and the session.
const sessionKey = (caller, thread) => (caller || '') + ':' + thread;

// How long a thread is one session. idleMs 0 and dayBoundary false: as long as the thread lives.
function createSessions(store, o) {
    const idleMs = o.idleMs || 0;
    const byDay = !!o.dayBoundary;
    const now = o.now || Date.now;
    const rotates = idleMs > 0 || byDay;

    function expired(e, t) {
        if (!e || typeof e.startedAt !== 'number') return 'none';
        if (idleMs > 0 && t - e.lastAt > idleMs) return 'idle';
        if (byDay && e.day !== dayIn(t, o.timeZone)) return 'day';
        return null;
    }

    return {
        // { id, isNew, reason }: reason says why a new one started (none, idle, day). Without
        // rotation the id is the thread itself, so the memory key stays the caller's own session.
        // Kept per caller and thread; the id is the thread's, since the memory key adds the caller.
        async touch(thread, caller) {
            const t = now();
            const k = SESSION_PREFIX + sessionKey(caller, thread);
            const e = await store.get(k);
            const why = expired(e, t);
            const entry = why ? { startedAt: t, lastAt: t, day: dayIn(t, o.timeZone) }
                : Object.assign({}, e, { lastAt: t, day: dayIn(t, o.timeZone) });
            await store.set(k, entry);
            return { id: rotates ? thread + ':' + entry.startedAt : thread, isNew: !!why, reason: why };
        },
        async current(thread, caller) {
            const e = await store.get(SESSION_PREFIX + sessionKey(caller, thread));
            return e && typeof e.startedAt === 'number' ? (rotates ? thread + ':' + e.startedAt : thread) : (rotates ? null : thread);
        },
        end: (thread, caller) => store.set(SESSION_PREFIX + sessionKey(caller, thread), undefined),
        async prune(ttlMs) {
            const t = now();
            let removed = 0;
            for (const k of await store.keys()) {
                if (!k.startsWith(SESSION_PREFIX)) continue;
                const e = await store.get(k);
                if (!e || t - (e.lastAt || 0) > Math.max(idleMs, ttlMs || 0) + 2 * 24 * 3600 * 1000) {
                    await store.set(k, undefined);
                    removed++;
                }
            }
            return removed;
        }
    };
}

// opts: { store, memory, maxTurns, ttlMs, idleMs, dayBoundary, timeZone, windowMs, timeoutMs,
//         notesText(notes) → string, now, setTimeout, clearTimeout, log }
function createConversation(opts) {
    const o = opts || {};
    const memoryOn = o.memory !== false;
    const windowMs = o.windowMs || 0;
    const timeoutMs = o.timeoutMs === undefined ? 330000 : o.timeoutMs;
    // A turn waiting for its answer, or a batch window, never keeps the process alive on its own.
    const setT = o.setTimeout || ((fn, ms) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t; });
    const clearT = o.clearTimeout || clearTimeout;
    const log = o.log || { info() {}, warn() {} };
    const notesText = o.notesText || (list => list.join('\n'));
    const ttlMs = o.ttlMs === undefined ? 7 * 24 * 3600 * 1000 : o.ttlMs;

    const memory = createSessionStore(o.store, { prefix: SHARED_PREFIX, maxTurns: o.maxTurns, ttlMs, now: o.now });
    const sessions = createSessions(o.store, o);
    const threads = new Map();   // caller:thread → { items, window, open }
    const notes = new Map();     // thread → texts sent without the agent (the chat's, whoever is next)
    let nextTurn = 1;

    const stateOf = thread => {
        let s = threads.get(thread);
        if (!s) {
            s = { items: [], window: null, open: null };
            threads.set(thread, s);
        }
        return s;
    };

    // The turn as it leaves: the session, its memory and the notes, on the newest message of it.
    async function prepare(item, turn) {
        const session = await sessions.touch(item.thread, item.caller);
        const key = item.caller + ':' + session.id;
        const state = memoryOn ? await memory.loadState(key) : { messages: [], tools: {} };
        const pending = memoryOn ? await memory.getPending(key) : null;
        const sent = notes.get(item.thread);
        notes.delete(item.thread);
        const text = item.texts.join('\n');
        const input = sent && sent.length ? notesText(sent) + '\n\n' + text : text;
        const msg = item.msg;
        msg.payload = input;
        msg.conversation = {
            id: session.id, thread: item.thread, caller: item.caller, key, turn, isNew: session.isNew, reason: session.reason,
            input, history: state.messages, tools: state.tools, pending, notes: [], memory: memoryOn,
            ...(o.language ? { language: o.language } : {})
        };
        if (session.isNew && session.reason !== 'none') log.info('New session in ' + item.thread + ' (' + session.reason + ')');
        return msg;
    }

    function start(q, s) {
        const item = s.items.shift();
        const thread = item.thread;
        const turn = nextTurn++;
        s.open = { turn, item, timer: setT(() => {
            if (!s.open || s.open.turn !== turn) return;
            s.open = null;
            log.warn('Turn ' + turn + ' in ' + thread + ' got no answer in ' + Math.round(timeoutMs / 1000) + ' s');
            item.event('timeout', item.msg);
            next(q, s);
        }, timeoutMs) };
        prepare(item, turn).then(msg => item.emit(msg), e => {
            log.warn('Turn ' + turn + ' in ' + thread + ' failed: ' + e.message);
            close(q, turn);
            item.event('error', item.msg, e);
        });
    }

    function next(q, s) {
        if (s.open) return;
        const first = s.items[0];
        if (first && first.sealed) return start(q, s);
        if (!s.items.length && !s.window) threads.delete(q);
    }

    function seal(q, s) {
        s.window = null;
        const last = s.items[s.items.length - 1];
        if (last) last.sealed = true;
        next(q, s);
    }

    function close(q, turn) {
        const s = threads.get(q);
        if (!s || !s.open) return false;
        if (turn !== undefined && turn !== null && s.open.turn !== turn) return false;
        clearT(s.open.timer);
        s.open = null;
        next(q, s);
        return true;
    }

    return {
        // A message for the thread: { thread, text, msg, caller, emit(msg), event(kind, msg, err) }
        // (sub is still read where caller is missing). Without a thread the message is a turn of
        // its own at once: no lock, no memory, but still the caller (0.16.1: who asks is read from
        // msg.conversation.caller, and an MCP call without a session has no thread).
        submit(entry) {
            if (!entry.thread) {
                const msg = entry.msg;
                msg.payload = entry.text;
                msg.conversation = { thread: '', caller: callerOf(entry), memory: false, history: [] };
                entry.emit(msg);
                return;
            }
            const caller = callerOf(entry);
            const q = sessionKey(caller, entry.thread);
            const s = stateOf(q);
            const last = s.items[s.items.length - 1];
            if (windowMs > 0 && last && !last.sealed) {
                // In the window: one more line of the same turn, carried by the newest message.
                last.texts.push(entry.text);
                Object.assign(last, { msg: entry.msg, emit: entry.emit, event: entry.event });
            } else {
                s.items.push({ thread: entry.thread, caller, texts: [entry.text], msg: entry.msg, emit: entry.emit,
                    event: entry.event, sealed: windowMs <= 0 });
            }
            if (windowMs > 0) {
                if (s.window) clearT(s.window);
                s.window = setT(() => seal(q, s), windowMs);
            } else {
                next(q, s);
            }
        },

        note(thread, text) {
            if (!thread || !text) return;
            const list = notes.get(thread) || [];
            list.push(text);
            if (list.length > MAX_NOTES) list.splice(0, list.length - MAX_NOTES);
            notes.set(thread, list);
        },

        // Starts over: lines not yet sent, the notes, the session and its memory go.
        async reset(thread, caller) {
            caller = String(caller || '');
            const q = sessionKey(caller, thread);
            const s = threads.get(q);
            if (s) {
                s.items = [];
                if (s.window) { clearT(s.window); s.window = null; }
                if (!s.open && !s.items.length) threads.delete(q);
            }
            notes.delete(thread);
            const id = await sessions.current(thread, caller);
            if (id && memoryOn) await memory.clear(caller + ':' + id);
            await sessions.end(thread, caller);
        },

        // The answer to a turn: writes it once, keeps or clears the call waiting for approval, and
        // closes the turn so the next one can start. Answers { written, closed }.
        async complete(msg) {
            const c = msg && msg.conversation;
            if (!c || typeof c !== 'object' || !c.thread) return { written: false, closed: false };
            let written = false;
            let closed = false;
            try {
                if (memoryOn && c.key) {
                    const agent = msg.agent || {};
                    const paused = !!agent.pending;
                    const turn = Array.isArray(c.notes) ? c.notes.slice() : [];
                    // A turn that ends waiting for approval is not written yet: the request is the
                    // answer for now, and the turn is written when it has been made or cancelled.
                    if (!paused && typeof c.input === 'string' && c.input) {
                        turn.push({ role: 'user', content: c.input });
                        const answer = typeof msg.payload === 'string' ? msg.payload : JSON.stringify(msg.payload);
                        if (answer) turn.push({ role: 'assistant', content: answer });
                    }
                    const loaded = agent.id && agent.toolSearch && Array.isArray(agent.toolSearch.loaded)
                        ? { [agent.id]: agent.toolSearch.loaded } : {};
                    if (turn.length || Object.keys(loaded).length) {
                        await memory.append(c.key, await memory.load(c.key), turn, loaded);
                        written = true;
                    }
                    if (c.pending && typeof c.pending === 'object') {
                        const pending = Object.assign({}, c.pending);
                        delete pending.expired;
                        await memory.setPending(c.key, pending);
                    } else {
                        await memory.clearPending(c.key);
                    }
                }
            } finally {
                closed = close(sessionKey(callerOf(c), c.thread), c.turn);
            }
            return { written, closed };
        },

        isOpen: (thread, caller) => !!(threads.get(sessionKey(caller, thread)) && threads.get(sessionKey(caller, thread)).open),
        prune: async () => (await memory.prune()) + (await sessions.prune(ttlMs)),
        stop() {
            for (const s of threads.values()) {
                if (s.window) clearT(s.window);
                if (s.open) clearT(s.open.timer);
            }
            threads.clear();
            notes.clear();
        }
    };
}

module.exports = { createConversation, createSessions, dayIn, SESSION_PREFIX };
