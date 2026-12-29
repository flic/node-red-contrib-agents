'use strict';
// Knowledge: text an agent always has in its system prompt, for the agents that have chosen this
// node (lib/knowledge.js). Written here; sent to the node's input (0.30.0), so a flow keeps it up to date
// over a wire (for instance from a memory service, on a schedule); or read from a flow or global context
// variable on every run. What was sent is kept in the node's own context, in the store chosen.

const { readKnowledge } = require('../lib/knowledge');
const { contextStore } = require('../lib/context-store');
const { createUse } = require('../lib/node-use');
const { statusFor } = require('../lib/resources');
const { createFlowsStarted } = require('../lib/flows-started');

const KEY = 'text';

module.exports = function (RED) {
    const flowsStarted = createFlowsStarted(RED);

    function AgentKnowledge(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const name = String(config.name || '').trim();
        const source = ['context', 'input'].includes(config.source) ? config.source : 'text';
        const kept = contextStore(node.context(), config.store);
        const use = createUse(node);
        const keyType = config.keyType === 'flow' ? 'flow' : 'global';
        const key = String(config.key || '').trim();
        const where = keyType + '.' + key.replace(/^#:\([^)]*\)::/, '');
        const input = String(config.input || '').trim() || 'payload';
        const maxChars = Number(config.maxChars) > 0 ? Number(config.maxChars) : 20000;

        // The node's own state, kept so a deploy that only changes who uses it can show it again.
        let state = {};
        const show = s => { state = s; use.show(statusFor(RED, node, s)); };
        const onStarted = () => show(state);
        flowsStarted.on(onStarted);
        const showLength = r => {
            if (r.empty) show({ fill: 'yellow', shape: 'ring', text: source === 'input' ? 'nothing sent yet' : 'empty' });
            else show({ fill: r.truncated ? 'yellow' : 'green', shape: 'dot',
                text: r.chars + ' chars' + (r.truncated ? ', cut to ' + maxChars : '') });
        };

        // Answers { name, text, warning? }. Read anew on every run, so a change in the variable
        // reaches the next run without a deploy. The flow variable is the one of this node's tab;
        // "#:(store)::" in the key picks the context store, as the typedInput writes it.
        node.agentKnowledge = async (agentCtx) => {
            const end = use.begin(((agentCtx && agentCtx.agent) || 'agent') + ': read');
            try { return await read(); } finally { end(); }
        };
        const read = async () => {
            let value;
            if (source === 'context') {
                try {
                    value = await new Promise((resolve, reject) => RED.util.evaluateNodeProperty(key, keyType, node, {},
                        (err, v) => err ? reject(err) : resolve(v)));
                } catch (err) {
                    show({ fill: 'red', shape: 'ring', text: 'read failed' });
                    return { name, text: '', warning: 'Knowledge "' + name + '": could not read ' + where + ': ' + err.message };
                }
            } else if (source === 'input') {
                try {
                    value = await kept.get(KEY);
                } catch (err) {
                    show({ fill: 'red', shape: 'ring', text: 'read failed' });
                    return { name, text: '', warning: 'Knowledge "' + name + '": could not read what was sent to it: ' + err.message };
                }
            } else {
                value = config.text;
            }
            const r = readKnowledge(value, maxChars);
            showLength(r);
            const from = source === 'context' ? where : (source === 'input' ? 'what was sent to it' : 'its text');
            const warning = r.empty ? 'Knowledge "' + name + '" is empty (' + from + ')'
                : (r.truncated ? 'Knowledge "' + name + '" is ' + r.chars + ' characters; the agent gets the first ' + maxChars : undefined);
            return { name, text: r.text, ...(warning ? { warning } : {}) };
        };

        if (!name) show({ fill: 'red', shape: 'ring', text: 'no name' });
        else if (source === 'context' && !key) show({ fill: 'red', shape: 'ring', text: 'no variable' });
        else if (source === 'text') showLength(readKnowledge(config.text, maxChars));
        else read().catch(() => {});   // shows the length before an agent has read it
        node.on('input', (msg, send, done) => {
            if (source !== 'input') {
                node.warn('Knowledge "' + name + '" takes its text from ' + (source === 'context' ? where : 'the dialog') + '; the message was not used.');
                return done();
            }
            let value;
            try { value = RED.util.getMessageProperty(msg, input); } catch { /* a part of the path is missing */ }
            // Without a value there is nothing to say what the text should be; an empty one empties it.
            if (value === undefined || value === null) return done(new Error('msg.' + input + ' has no text; the knowledge is unchanged'));
            kept.set(KEY, value).then(() => { showLength(readKnowledge(value, maxChars)); done(); }, done);
        });
        node.on('close', () => { flowsStarted.off(onStarted); use.close(); });
    }

    RED.nodes.registerType('ftb-agent-knowledge', AgentKnowledge);
};
