'use strict';
// Runs handlers each time the flows have started, which is after every deploy, also one that restarts
// only other nodes. One listener on RED.events per caller of this, not one per node: Node-RED warns
// (MaxListenersExceededWarning) from the eleventh listener on, and a large installation has more
// nodes of one type than that. Added with the first node that waits for it, removed with the last.

function createFlowsStarted(RED) {
    const handlers = new Set();
    const fire = () => { for (const h of [...handlers]) h(); };
    const events = RED.events && typeof RED.events.on === 'function' ? RED.events : null;
    return {
        on(handler) {
            if (!events) return;
            if (!handlers.size) events.on('flows:started', fire);
            handlers.add(handler);
        },
        off(handler) {
            if (!events || !handlers.delete(handler) || handlers.size) return;
            if (typeof events.removeListener === 'function') events.removeListener('flows:started', fire);
        }
    };
}

module.exports = { createFlowsStarted };
