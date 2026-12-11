'use strict';
// Knowledge: text an agent always has in its system prompt, for the agents this node is wired to
// (lib/knowledge.js). Either written here, or read from a flow or global context variable on every run, so
// a separate flow can keep it up to date (for instance from a memory service, on a schedule).
// Messages that reach the input are ignored: the wire from an agent is the configuration.

const { readKnowledge } = require('../lib/knowledge');

module.exports = function (RED) {
    function AgentKnowledge(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const name = String(config.name || '').trim();
        const source = config.source === 'context' ? 'context' : 'text';
        const keyType = config.keyType === 'flow' ? 'flow' : 'global';
        const key = String(config.key || '').trim();
        const where = keyType + '.' + key.replace(/^#:\([^)]*\)::/, '');
        const maxChars = Number(config.maxChars) > 0 ? Number(config.maxChars) : 20000;

        const show = r => {
            if (r.empty) node.status({ fill: 'yellow', shape: 'ring', text: 'empty' });
            else node.status({ fill: r.truncated ? 'yellow' : 'green', shape: 'dot',
                text: r.chars + ' chars' + (r.truncated ? ', cut to ' + maxChars : '') });
        };

        // Answers { name, text, warning? }. Read anew on every run, so a change in the variable
        // reaches the next run without a deploy. The flow variable is the one of this node's tab;
        // "#:(store)::" in the key picks the context store, as the typedInput writes it.
        node.agentKnowledge = async () => {
            let value;
            if (source === 'context') {
                try {
                    value = await new Promise((resolve, reject) => RED.util.evaluateNodeProperty(key, keyType, node, {},
                        (err, v) => err ? reject(err) : resolve(v)));
                } catch (err) {
                    node.status({ fill: 'red', shape: 'ring', text: 'read failed' });
                    return { name, text: '', warning: 'Knowledge "' + name + '": could not read ' + where + ': ' + err.message };
                }
            } else {
                value = config.text;
            }
            const r = readKnowledge(value, maxChars);
            show(r);
            const from = source === 'context' ? where : 'its text';
            const warning = r.empty ? 'Knowledge "' + name + '" is empty (' + from + ')'
                : (r.truncated ? 'Knowledge "' + name + '" is ' + r.chars + ' characters; the agent gets the first ' + maxChars : undefined);
            return { name, text: r.text, ...(warning ? { warning } : {}) };
        };

        if (!name) node.status({ fill: 'red', shape: 'ring', text: 'no name' });
        else if (source === 'context' && !key) node.status({ fill: 'red', shape: 'ring', text: 'no variable' });
        else if (source === 'text') show(readKnowledge(config.text, maxChars));
        node.on('input', (msg, send, done) => done());
    }

    RED.nodes.registerType('ftb-agent-knowledge', AgentKnowledge);
};
