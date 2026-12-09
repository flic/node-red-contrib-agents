'use strict';
// A fetch that answers from a handler and records every request, with real Response objects so
// headers and streams behave as they do from undici.

function streamOf(chunks) {
    const enc = new TextEncoder();
    return new ReadableStream({
        start(controller) {
            for (const c of chunks) controller.enqueue(enc.encode(c));
            controller.close();
        }
    });
}

function json(body, init) {
    const i = init || {};
    return new Response(JSON.stringify(body), {
        status: i.status || 200,
        headers: Object.assign({ 'content-type': 'application/json' }, i.headers || {})
    });
}

function sse(events, init) {
    const i = init || {};
    const chunks = i.chunks || [events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('')];
    return new Response(streamOf(chunks), {
        status: i.status || 200,
        headers: Object.assign({ 'content-type': 'text/event-stream' }, i.headers || {})
    });
}

function fakeFetch(handler) {
    const calls = [];
    const fn = async (url, init) => {
        const raw = init && init.body;
        let body;
        if (raw) { try { body = JSON.parse(raw); } catch { body = undefined; } }
        const headers = Object.assign({}, init && init.headers);
        const call = { url, method: (init && init.method) || 'GET', headers, body, raw };
        calls.push(call);
        return handler(call, calls.length);
    };
    fn.calls = calls;
    return fn;
}

module.exports = { fakeFetch, json, sse, streamOf };
