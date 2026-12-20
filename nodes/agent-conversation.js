'use strict';
// Conversation (config): one conversation layer per source — MCP callers, a chat channel — shared by
// the Conversation In nodes that start its turns and the Conversation Out nodes that finish them.
// It holds the turns in progress and the memory (lib/conversation.js); dispatchers and agents only
// read the memory, from msg.conversation.
//
// The memory is in global context under ftb-agents:conversation:<caller>:<session>, the key agents
// with "shared conversation" memory used before 0.9.0 (the caller was always msg.jwtClaims.sub, still
// the default), so a conversation from before goes on. Who the caller is, is set here and not on
// Conversation In: every Conversation In of one conversation must read it the same way, or one person
// gets two memories.

const { createConversation } = require('../lib/conversation');
const { contextStore } = require('../lib/context-store');
const { RESET, NOTES, PROTOCOL } = require('../lib/conversation-text');

const num = (v, dflt) => v === '' || v === undefined || v === null || isNaN(Number(v)) ? dflt : Number(v);

module.exports = function (RED) {
    function Conversation(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        // The language of what agents and dispatchers write to the person (status lines, logins, timeouts),
        // passed on with the turn: English unless Swedish is chosen (0.25.0; Swedish was the default before).
        // The node's own texts do not depend on it.
        const language = config.language === 'sv' ? 'sv' : 'en';

        node.memoryOn = config.memory !== false;
        // Where Conversation In reads the caller: a msg property, or a fixed text for a channel that
        // is one person's.
        node.callerType = config.callerType === 'str' ? 'str' : 'msg';
        node.caller = String(config.caller === undefined || config.caller === null ? '' : config.caller).trim()
            || (node.callerType === 'msg' ? 'jwtClaims.sub' : '');
        node.protocol = config.protocol === true;
        node.protocolText = String(config.protocolText || '').trim() || PROTOCOL;
        node.resetText = String(config.resetText || '').trim() || RESET;
        node.resetPattern = null;
        if (config.resetWith) {
            try {
                node.resetPattern = new RegExp(config.resetWith, 'iu');
            } catch (e) {
                node.warn('"Reset with" is not a valid pattern (' + e.message + '); nothing resets the conversation.');
            }
        }

        node.engine = createConversation({
            store: contextStore(node.context().global, config.memoryStore),
            memory: node.memoryOn,
            maxTurns: num(config.maxTurns, 20),
            ttlMs: num(config.ttlHours, 168) * 3600 * 1000,
            idleMs: num(config.idleMinutes, 0) * 60000,
            dayBoundary: config.dayBoundary === true,
            windowMs: num(config.batchMs, 0),
            timeoutMs: num(config.timeout, 330) * 1000,
            notesText: NOTES,
            language,
            log: { info: t => node.log(t), warn: t => node.warn(t) }
        });

        const prune = () => node.engine.prune().catch(e => node.debug('Conversation prune failed: ' + e.message));
        const pruneTimer = setInterval(prune, 6 * 3600 * 1000);
        if (pruneTimer.unref) pruneTimer.unref();
        const firstPrune = setTimeout(prune, 60000);
        if (firstPrune.unref) firstPrune.unref();

        node.on('close', function () {
            clearInterval(pruneTimer);
            clearTimeout(firstPrune);
            node.engine.stop();
        });
    }

    RED.nodes.registerType('ftb-agent-conversation', Conversation);
};
