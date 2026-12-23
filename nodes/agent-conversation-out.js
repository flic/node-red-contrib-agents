'use strict';
// Conversation Out: the answer to a turn. Writes the turn to the conversation's memory once —
// whoever answered — keeps or clears a call waiting for approval, and closes the turn so the
// thread's next one can start. With the reply protocol on, a leading [react: 👍] becomes
// msg.reaction = { emoji } and a SILENT answer an empty payload, for the channel's out node.
//
// The message goes on without the history: msg.conversation keeps { id, thread, caller, turn, isNew }.
//
// It acts on its own turns only, as the other Out nodes act on their own reply address, and passes the
// rest over, counted in the status (0.24.0):
// - an answer for a dispatcher (msg._dispatchId, 0.21.0): the dispatcher writes the turn with its own
//   answer, so a specialist's own Conversation Out stays quiet then;
// - a turn of another Conversation (msg.conversation.source), or a message with no turn at all: so the
//   answer output of a dispatcher can be wired to the Conversation Out of every channel, without a switch.

const { parseReply } = require('../lib/conversation-text');
const trace = require('../lib/trace');

module.exports = function (RED) {
    function ConversationOut(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const conv = RED.nodes.getNode(config.conversation);
        if (!conv) node.status({ fill: 'red', shape: 'ring', text: 'no conversation' });
        const passed = { dispatcher: 0, other: 0 };
        const passOver = kind => {
            passed[kind] += 1;
            node.status({ fill: 'grey', shape: 'ring', text: [passed.dispatcher ? passed.dispatcher + ' for a dispatcher' : '',
                passed.other ? passed.other + ' not of this conversation' : ''].filter(Boolean).join(', ') + ', passed over' });
        };

        node.on('input', async function (msg, send, done) {
            if (typeof msg._dispatchId === 'string') {
                passOver('dispatcher');
                return done();
            }
            if (!conv) return done(new Error('No Conversation configured'));
            const own = msg.conversation && typeof msg.conversation === 'object' ? msg.conversation : null;
            if (!own || (own.source !== undefined && own.source !== conv.id)) {
                passOver('other');
                return done();
            }
            let result = { written: false, closed: false };
            try {
                result = await conv.engine.complete(msg);
            } catch (e) {
                node.warn('The turn could not be written: ' + e.message);
            }
            const c = msg.conversation;
            const answer = msg.payload;
            trace.emit('end', () => ({ question: msg.correlationId, conversation: conv.name || conv.id, session: own.id, turn: own.turn,
                caller: own.caller, answer, ...(msg.agent && msg.agent.pending ? { pending: true } : {}) }));
            if (c && typeof c === 'object') msg.conversation = { id: c.id, thread: c.thread, caller: c.caller, turn: c.turn, isNew: c.isNew, source: c.source };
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
