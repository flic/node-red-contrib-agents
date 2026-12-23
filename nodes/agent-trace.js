'use strict';
// Trace (0.27.0): sends what the package's nodes tell about each question (lib/trace.js), one message per
// event, for a flow to keep — a file node with one JSON object per line is enough. It has no input and
// nothing is kept here. Without a Trace node deployed nothing is told at all.
//
// The texts (questions, answers, tasks, tool arguments) are what the trace is for, but they are also what
// people wrote: with Texts off only their lengths go out. Tool results are never in the trace, only how
// long they were, and neither is anything from a node's credentials.

const trace = require('../lib/trace');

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
    function Trace(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const texts = config.texts !== false;
        const max = config.maxChars === '' || config.maxChars === undefined ? 4000 : Number(config.maxChars) || 0;
        let told = 0;
        const off = trace.listen(event => {
            const payload = shape(event, texts, max);
            told++;
            node.status({ fill: 'green', shape: 'dot', text: told + ' events' });
            node.send({ topic: event.type, payload, correlationId: event.question });
        });
        node.on('close', off);
    }

    RED.nodes.registerType('ftb-agent-trace', Trace);
};
