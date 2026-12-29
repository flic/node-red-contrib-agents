'use strict';
// Trace (0.27.0): sends what the package's nodes tell about each question (lib/trace.js), one message per
// event, for a flow to keep — a file node with one JSON object per line is enough. It has no input and
// nothing is kept here. Without a Trace node deployed nothing is told at all.
//
// The texts (questions, answers, tasks, tool arguments) are what the trace is for, but they are also what
// people wrote: with Texts off only their lengths go out. Tool results are never in the trace, only how
// long they were, and neither is anything from a node's credentials.
//
// With an endpoint (0.34.0) the same events also go out as OpenTelemetry spans, a tree per question
// (lib/spans.js, lib/otel.js). It is a setting and not an output: spans are sent in batches, in protobuf.
// Texts can be left out there alone (0.36.0), so that a log of one's own holds them and the tool does not.

const trace = require('../lib/trace');
const { parseHeaders } = require('../lib/remote-connection');
const { resolveEnv } = require('../lib/env');

// The fields that hold what people and models wrote.
const TEXTS = ['input', 'answer', 'task', 'reason'];

function clip(text, max) {
    const t = typeof text === 'string' ? text : JSON.stringify(text);
    if (t === undefined) return undefined;
    return max && t.length > max ? t.slice(0, max) + '… (' + t.length + ' characters)' : t;
}
const lengthOf = v => (typeof v === 'string' ? v : JSON.stringify(v) || '').length;

function shape(event, texts, max) {
    const one = o => {
        const out = {};
        for (const [k, v] of Object.entries(o)) {
            if (v === undefined) continue;
            if (TEXTS.includes(k)) {
                if (texts) out[k] = clip(v, max);
                else out[k + 'Chars'] = lengthOf(v);
            } else if (k === 'args') {
                // As the object it is when it is short, for whoever makes the call again.
                if (texts) out.args = max && lengthOf(v) > max ? clip(v, max) : v;
            } else if (k === 'report') {
                out.reported = true;
                if (texts) out.report = { done: clip(v.done, max), missing: clip(v.missing, max) };
            } else if (k === 'tasks' || k === 'toolCalls') out[k] = v.map(one);
            else out[k] = v;
        }
        return out;
    };
    return one(event);
}

module.exports = function (RED) {
    // Before 0.37.0 the node had one key: alone it was sent as a bearer token, with a scheme as it was.
    // It becomes the Authorization header it was sent as, once, and is written at the next deploy.
    function headersOf(node) {
        const c = node.credentials || {};
        const old = String(c.otelAuthorization || '').trim();
        if (old && !c.otelHeaders) {
            node.credentials = { otelHeaders: JSON.stringify({ Authorization: /\s/.test(old) ? old : 'Bearer ' + old }) };
            Promise.resolve(RED.nodes.addCredentials(node.id, node.credentials)).catch(e => node.warn('Could not keep the headers: ' + e.message));
        }
        const headers = parseHeaders(node.credentials && node.credentials.otelHeaders);
        for (const k of Object.keys(headers)) headers[k] = resolveEnv(RED, node, headers[k]);
        return headers;
    }

    function Trace(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const texts = config.texts !== false;
        const otelTexts = texts && config.otelTexts !== false;
        const max = config.maxChars === '' || config.maxChars === undefined ? 4000 : Number(config.maxChars) || 0;
        let told = 0;
        let sender = null;
        let trouble = null;
        const show = () => node.status(trouble ? { fill: 'yellow', shape: 'ring', text: 'OpenTelemetry: ' + trouble.slice(0, 60) }
            : { fill: 'green', shape: 'dot', text: told + ' events' });
        const url = config.otel ? String(config.otelUrl || '').trim() : '';
        if (config.otel && !url) node.warn('OpenTelemetry is on but has no endpoint; nothing is sent to it.');
        if (url) {
            try {
                sender = require('../lib/otel').createSender({ url, project: config.otelProject,
                    headers: headersOf(node),
                    // Said once when it stops working and once when it works again, not for every batch.
                    onResult: r => {
                        if (r.error && !trouble) node.warn('OpenTelemetry could not send to ' + url + ': ' + r.error);
                        if (!r.error && trouble) node.log('OpenTelemetry sends again to ' + url);
                        if ((r.error || null) === trouble) return;
                        trouble = r.error || null;
                        show();
                    } });
            } catch (e) { node.error('OpenTelemetry could not start: ' + e.message); }
        }
        const off = trace.listen(event => {
            const payload = shape(event, texts, max);
            told++;
            show();
            if (sender) sender.send(otelTexts === texts ? payload : shape(event, otelTexts, max));
            node.send({ topic: event.type, payload, correlationId: event.question });
        });
        node.on('close', function (done) {
            off();
            const end = typeof done === 'function' ? done : () => {};
            if (sender) sender.close().then(end, end);
            else end();
        });
    }

    RED.nodes.registerType('ftb-agent-trace', Trace, { credentials: {
        otelHeaders: { type: 'text' },
        // Not used since 0.37.0 (headersOf); kept so that Node-RED does not drop it before it is taken over.
        otelAuthorization: { type: 'password' }
    } });
};
