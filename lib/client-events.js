'use strict';
// What an MCP Client tells the flow, on its output:
//   server — the server stopped answering, needs a login, or works again
//            { client, server, state: 'ok'|'login'|'error', previous, reason?, person?, agent? }
//   tools  — the server has tools nobody has approved or left out  { client, server, unreviewed: [names] }
//   call   — an agent called a tool
//            { client, server, agent, caller, tool, args, ok, error?, chars, ms }
// Only changes are told for the first two. A tool's answer is never in an event, only its length, as
// in the trace (lib/trace.js), except when it is an error: `error` is why the call failed, whether the
// tool said so or no answer came, on one line and cut at ERROR_CHARS.

const { resultToText } = require('./tools');

const ERROR_CHARS = 200;

// By MCP Client and identity, for as long as Node-RED runs: a deploy restarts the node, and the same
// server being down is not news again.
const known = new Map();

function createEvents(send, id) {
    const entry = identity => {
        const key = id + '|' + (identity || '');
        if (!known.has(key)) known.set(key, { state: undefined, unreviewed: new Set() });
        return known.get(key);
    };
    return {
        server(identity, state, about) {
            const k = entry(identity);
            if (k.state === state) return;
            const previous = k.state;
            k.state = state;
            // Working from the start is not news.
            if (previous === undefined && state === 'ok') return;
            send({ topic: 'server', payload: { ...about, state, ...(previous ? { previous } : {}) } });
        },
        tools(identity, unreviewed, about) {
            const k = entry(identity);
            const news = unreviewed.some(n => !k.unreviewed.has(n));
            k.unreviewed = new Set(unreviewed);
            if (news) send({ topic: 'tools', payload: { ...about, unreviewed } });
        },
        call(payload, correlationId) {
            send({ topic: 'call', payload, ...(correlationId ? { correlationId } : {}) });
        }
    };
}

const charsOf = r => (r && Array.isArray(r.content) ? r.content : [])
    .reduce((n, c) => n + (c && typeof c.text === 'string' ? c.text.length : 0), 0);

function reasonOf(text) {
    const line = String(text || '').replace(/\s+/g, ' ').trim();
    return line.length > ERROR_CHARS ? line.slice(0, ERROR_CHARS - 1) + '…' : line;
}

// The source with its lists and calls seen: on = { listed(tools), failed(error), begin(tool) → end,
// called({ tool, args, ok, error, chars, ms }, ctx) }. Passes everything through as it was.
function watched(source, on) {
    return Object.assign({}, source, {
        list: async (signal, opts) => {
            let tools;
            try {
                tools = await source.list(signal, opts);
            } catch (e) {
                // A run that was stopped says nothing about the server.
                if (!(signal && signal.aborted)) on.failed(e);
                throw e;
            }
            on.listed(tools);
            return tools;
        },
        call: async (name, args, ctx, signal) => {
            const end = on.begin(name);
            const started = Date.now();
            // Copied before the call: what was asked, whatever is done with the object after.
            const asked = args === undefined ? {} : JSON.parse(JSON.stringify(args));
            const tell = r => on.called({ tool: name, args: asked, ...r, ms: Date.now() - started }, ctx);
            try {
                const r = await source.call(name, args, ctx, signal);
                const failed = !!(r && r.isError);
                const error = failed ? reasonOf(resultToText(r)) : '';
                tell({ ok: !failed, ...(error ? { error } : {}), chars: charsOf(r) });
                return r;
            } catch (e) {
                tell({ ok: false, error: reasonOf((e && e.message) || e), chars: 0 });
                throw e;
            } finally {
                end();
            }
        }
    });
}

module.exports = { createEvents, watched };
