'use strict';
// The questions a dispatcher owns (0.21.0), by the id each message it sends a specialist carries
// (msg._dispatchId). Dispatcher Out finds the dispatcher by that id alone, whichever dispatcher it is,
// the way MCP Out finds an MCP call by msg._mcpCallId. Module level: one table for every node of the
// package in this Node-RED.

const calls = new Map();

module.exports = {
    add(id, dispatcher) { calls.set(id, dispatcher); },
    remove(id) { calls.delete(id); },
    get(id) { return typeof id === 'string' ? calls.get(id) : undefined; },
    size() { return calls.size; }
};
