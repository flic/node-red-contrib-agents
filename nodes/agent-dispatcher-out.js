'use strict';
// Dispatcher Out (0.21.0): hands a specialist's answer, or its status line, back to the dispatcher
// that owns the question. The dispatcher is found by msg._dispatchId alone (lib/dispatch-calls), so
// one Dispatcher Out serves every dispatcher and the node has nothing to configure. A message without
// _dispatchId, or for a question already answered, is passed over quietly and counted, so the node can
// sit where an agent's answers go whoever asked it.

const dispatchCalls = require('../lib/dispatch-calls');

module.exports = function (RED) {
    function DispatcherOut(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        let back = 0;
        let passed = 0;
        const show = () => node.status(back || passed
            ? { fill: back ? 'green' : 'grey', shape: back ? 'dot' : 'ring', text: back + ' back' + (passed ? ', ' + passed + ' passed over' : '') }
            : {});
        show();

        node.on('input', function (msg, send, done) {
            const entry = dispatchCalls.get(msg && msg._dispatchId);
            if (entry && typeof entry.node.dispatchReturn === 'function' && entry.node.dispatchReturn(msg._dispatchId, msg)) back += 1;
            else passed += 1;
            show();
            done();
        });
    }

    RED.nodes.registerType('ftb-agent-dispatcher-out', DispatcherOut);
};
