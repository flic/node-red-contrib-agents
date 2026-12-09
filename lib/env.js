'use strict';
// ${NAME} in a credential: Node-RED fills ${NAME} in plain properties, not in credentials, so the
// nodes do it themselves — from the flow's environment first (RED.util.getSetting), then the
// process's. An unknown name becomes empty.

function resolveEnv(RED, node, value) {
    return String(value === undefined || value === null ? '' : value).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name) => {
        let v;
        if (RED && RED.util && typeof RED.util.getSetting === 'function') v = RED.util.getSetting(node, name);
        if (v === undefined) v = process.env[name];
        return v === undefined ? '' : String(v);
    });
}

module.exports = { resolveEnv };
