'use strict';
// The status of a node an agent uses (0.30.0): its own state, and for a moment who uses it for what —
// "Hemmet: control_device" — while a call runs and a few seconds after, so a run can be followed on
// the canvas without wires. `show` sets the state to go back to.

const HOLD_MS = 3000;

function createUse(node, holdMs = HOLD_MS) {
    let state = {};
    let active = 0;
    let timer = null;
    let shown = '';
    const set = s => {
        const key = JSON.stringify(s);
        if (key === shown) return;
        shown = key;
        node.status(s);
    };
    return {
        show(s) {
            state = s;
            if (!active && !timer) set(s);
        },
        // Answers the function that ends the use.
        begin(text) {
            active++;
            clearTimeout(timer);
            timer = null;
            set({ fill: 'blue', shape: 'dot', text: String(text).slice(0, 60) });
            let ended = false;
            return () => {
                if (ended) return;
                ended = true;
                if (--active) return;
                timer = setTimeout(() => { timer = null; set(state); }, holdMs);
                if (typeof timer.unref === 'function') timer.unref();
            };
        },
        close() { clearTimeout(timer); }
    };
}

module.exports = { createUse, HOLD_MS };
