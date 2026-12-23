'use strict';
// Conversation In: a message from a source becomes a turn of a conversation. Messages of one thread
// are batched and taken one turn at a time (the Conversation config node), and the turn leaves on
// output 1 with the session's history in msg.conversation and the channel's instruction in
// msg.context, for a dispatcher or an agent. Output 2 tells the channel what happens around the
// turn: typing while a turn is open, and a reset.
//
// msg.topic "note": the text was sent to the person without the agent (a notification); it is laid
// in front of the thread's next turn instead of starting one.
//
// The turn carries the Conversation it belongs to (msg.conversation.source, 0.24.0): a Conversation Out
// of another one passes it over, so one answer output can be wired to every channel's Conversation Out.

const { inputText } = require('./agent');
const trace = require('../lib/trace');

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

        // A msg property whose parent is missing (jwtClaims.sub without msg.jwtClaims) is undefined,
        // not an error: RED.util.getMessageProperty throws a TypeError for it.
        const read = (value, type, msg) => {
            if ((type || 'msg') !== 'msg') return RED.util.evaluateNodeProperty(value, type, node, msg);
            try {
                return RED.util.getMessageProperty(msg, value);
            } catch (err) {
                if (err instanceof TypeError) return undefined;
                throw err;
            }
        };

        node.on('input', async function (msg, send, done) {
            if (!conv) return done(new Error('No Conversation configured'));
            try {
                const rawThread = read(config.thread || 'sessionId', config.threadType, msg);
                const thread = rawThread === undefined || rawThread === null || rawThread === '' ? '' : String(rawThread);
                const textValue = read(config.text || 'payload', config.textType, msg);
                const text = inputText(textValue);

                // A note belongs to the thread, whoever asks next: it has no caller (a delivered
                // notification carries no jwtClaims).
                if (msg.topic === 'note') {
                    conv.engine.note(thread, text);
                    return done();
                }
                const who = conv.caller ? read(conv.caller, conv.callerType, msg) : undefined;
                const caller = who === undefined || who === null || who === '' || typeof who === 'object' ? 'anonymous' : String(who);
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
                        if (m.conversation && typeof m.conversation === 'object') m.conversation.source = conv.id;
                        const parts = [m.context, instruction, conv.protocol ? conv.protocolText : '']
                            .filter(p => typeof p === 'string' && p.trim());
                        if (parts.length) m.context = parts.join('\n\n');
                        // The question's id from the start, as the dispatcher and the agent would set it.
                        if (!m.correlationId && m._msgid) m.correlationId = m._msgid;
                        const c = m.conversation || {};
                        trace.emit('turn', () => ({ question: m.correlationId, conversation: conv.name || conv.id, session: c.id, turn: c.turn,
                            caller: c.caller, isNew: c.isNew, input: c.input === undefined ? text : c.input }));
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
