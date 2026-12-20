'use strict';
// Conversation Out: the answer to a turn. Writes the turn to the conversation's memory once —
// whoever answered — keeps or clears a call waiting for approval, and closes the turn so the
// thread's next one can start. With the reply protocol on, a leading [react: 👍] becomes
// msg.reaction = { emoji } and a SILENT answer an empty payload, for the channel's out node.
//
// The message goes on without the history: msg.conversation keeps { id, thread, caller, turn, isNew }.
//
// An answer for a dispatcher (msg._dispatchId, 0.21.0) is passed over: the dispatcher owns the turn
// and writes it with its own answer, so a specialist's own Conversation Out stays quiet then.

const { parseReply } = require('../lib/conversation-text');

module.exports = function (RED) {
    function ConversationOut(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const conv = RED.nodes.getNode(config.conversation);
        if (!conv) node.status({ fill: 'red', shape: 'ring', text: 'no conversation' });
        let passed = 0;

        node.on('input', async function (msg, send, done) {
            if (typeof msg._dispatchId === 'string') {
                passed += 1;
                node.status({ fill: 'grey', shape: 'ring', text: passed + ' for a dispatcher, passed over' });
                return done();
            }
            if (!conv) return done(new Error('No Conversation configured'));
            let result = { written: false, closed: false };
            try {
                result = await conv.engine.complete(msg);
            } catch (e) {
                node.warn('The turn could not be written: ' + e.message);
            }
            const c = msg.conversation;
            if (c && typeof c === 'object') msg.conversation = { id: c.id, thread: c.thread, caller: c.caller, turn: c.turn, isNew: c.isNew };
            if (conv.protocol) {
                const { react, text } = parseReply(msg.payload);
                msg.payload = text;
                if (react) msg.reaction = { emoji: react };
                else delete msg.reaction;
            }
            node.status(c && c.thread ? { fill: 'green', shape: 'dot', text: 'turn ' + c.turn + (result.written ? ' written' : '')
                + (result.closed ? '' : ', already ended') } : {});
            send(msg);
            done();
        });
    }

    RED.nodes.registerType('ftb-agent-conversation-out', ConversationOut);
};
