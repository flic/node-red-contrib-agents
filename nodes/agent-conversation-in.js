'use strict';
// Conversation In: a message from a source becomes a turn of a conversation. Messages of one thread
// are batched and taken one turn at a time (the Conversation config node), and the turn leaves on
// output 1 with the session's history in msg.conversation and the channel's instruction in
// msg.context, for a dispatcher or an agent. Output 2 tells the channel what happens around the
// turn: typing while a turn is open, and a reset.
//
// msg.topic "note": the text was sent to the person without the agent (a notification); it is laid
// in front of the thread's next turn instead of starting one.

const { inputText } = require('./agent');

module.exports = function (RED) {
    function ConversationIn(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const conv = RED.nodes.getNode(config.conversation);
        const instruction = String(config.instruction || '').trim();
        let turns = 0;

        if (!conv) node.status({ fill: 'red', shape: 'ring', text: 'no conversation' });

        // The message for output 2: the turn's own message, so the channel's fields (msg.spectrum
        // and the like) go along, without the turn and its history.
        const eventFrom = (msg, topic, extra) => {
            const m = RED.util.cloneMessage(msg);
            delete m.conversation;
            delete m.payload;
            return Object.assign(m, { topic }, extra);
        };

        node.on('input', async function (msg, send, done) {
            if (!conv) return done(new Error('No Conversation configured'));
            try {
                const rawThread = RED.util.evaluateNodeProperty(config.thread || 'sessionId', config.threadType || 'msg', node, msg);
                const thread = rawThread === undefined || rawThread === null || rawThread === '' ? '' : String(rawThread);
                const textValue = RED.util.evaluateNodeProperty(config.text || 'payload', config.textType || 'msg', node, msg);
                const text = inputText(textValue);
                const who = conv.caller ? RED.util.evaluateNodeProperty(conv.caller, conv.callerType || 'msg', node, msg) : undefined;
                const caller = who === undefined || who === null || who === '' || typeof who === 'object' ? 'anonymous' : String(who);

                if (msg.topic === 'note') {
                    conv.engine.note(thread, text);
                    return done();
                }
                if (thread && conv.resetPattern && conv.resetPattern.test(text.trim())) {
                    await conv.engine.reset(thread, caller);
                    node.send([null, eventFrom(msg, 'reset', { payload: conv.resetText, typing: false })]);
                    node.status({ text: 'reset ' + thread.slice(0, 24) });
                    return done();
                }
                if (!text.trim()) {
                    node.warn('The text is empty; no turn.');
                    return done();
                }

                conv.engine.submit({
                    thread, text, msg, caller,
                    emit: m => {
                        const parts = [m.context, instruction, conv.protocol ? conv.protocolText : '']
                            .filter(p => typeof p === 'string' && p.trim());
                        if (parts.length) m.context = parts.join('\n\n');
                        turns++;
                        node.status({ fill: 'blue', shape: 'dot', text: 'turn ' + turns + (m.conversation && m.conversation.isNew ? ', new session' : '') });
                        if (thread) node.send([null, eventFrom(m, 'typing', { typing: true })]);
                        node.send([m, null]);
                    },
                    event: (kind, m, err) => {
                        node.status({ fill: 'yellow', shape: 'ring', text: kind });
                        node.send([null, eventFrom(m, kind === 'timeout' ? 'timeout' : 'error',
                            Object.assign({ typing: false }, err ? { error: err.message } : {}))]);
                    }
                });
                done();
            } catch (e) {
                done(e);
            }
        });
    }

    RED.nodes.registerType('ftb-agent-conversation-in', ConversationIn);
};
