'use strict';
// Logins an answer has to carry. A tool source that found a login missing during a run notes it
// here by the run's correlation id (lib/user-auth.js loginSource); the agent that answers the
// person takes the notes and adds one line each to its answer. The line is written by the node,
// not the model, so the link reaches the person whole in any channel — the one the question came
// from. A delegated task leaves its notes for the agent that sums the answers up, which carries
// the same correlation id (nodes/agent.js).

const TTL_MS = 30 * 60000;
const notes = new Map();   // correlationId → { at, items: Map(key → item) }

function prune(now) {
    for (const [id, n] of notes) if (now - n.at > TTL_MS) notes.delete(id);
}

function register(correlationId, item, now) {
    const t = now === undefined ? Date.now() : now;
    prune(t);
    if (!correlationId) return;
    let n = notes.get(correlationId);
    if (!n) {
        n = { at: t, items: new Map() };
        notes.set(correlationId, n);
    }
    // One line per server: a later note for it (a link after a refusal) replaces the earlier.
    const prev = n.items.get(item.key);
    if (!prev || item.url || !prev.url) n.items.set(item.key, item);
}

function take(correlationId) {
    const n = correlationId ? notes.get(correlationId) : null;
    if (!n) return [];
    notes.delete(correlationId);
    return [...n.items.values()];
}

const capital = s => { const t = String(s || ''); return t.charAt(0).toUpperCase() + t.slice(1); };

function clock(ms, timeZone) {
    const opts = { hour: '2-digit', minute: '2-digit' };
    try {
        return new Date(ms).toLocaleTimeString('sv-SE', Object.assign({ timeZone: timeZone || undefined }, opts));
    } catch {
        return new Date(ms).toLocaleTimeString('sv-SE', opts);
    }
}

const TEXT = {
    sv: {
        link: (i, tz) => 'Logga in för ' + i.label + ': ' + i.url + ' (kod ' + i.code + ', gäller till ' + clock(i.expiresAt, tz) + ')',
        other: i => capital(i.person) + ' behöver logga in för ' + i.label + ' innan den kan användas.',
        failed: i => 'Inloggningen för ' + i.label + ' kunde inte startas: ' + i.error
    },
    en: {
        link: (i, tz) => 'Log in for ' + i.label + ': ' + i.url + ' (code ' + i.code + ', valid until ' + clock(i.expiresAt, tz) + ')',
        other: i => capital(i.person) + ' needs to log in for ' + i.label + ' before it can be used.',
        failed: i => 'The login for ' + i.label + ' could not be started: ' + i.error
    }
};

function lines(items, lang, timeZone) {
    const t = TEXT[lang === 'en' ? 'en' : 'sv'];
    return items.map(i => (i.url ? t.link(i, timeZone) : i.error ? t.failed(i) : t.other(i)));
}

// For the flow: what was offered, without the link.
const summary = items => items.map(i => ({ server: i.label, person: i.person,
    offered: !!i.url, ...(i.expiresAt ? { expiresAt: i.expiresAt } : {}), ...(i.error ? { error: i.error } : {}) }));

module.exports = { register, take, lines, summary, TTL_MS, _notes: notes };
