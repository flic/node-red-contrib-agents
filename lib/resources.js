'use strict';
// What an agent may use (0.30.0): the MCP Client, Skill and Knowledge nodes chosen in its dialog, kept
// as a list of node ids in the agent's `tools` — as the Catch and Status nodes keep theirs. Not wires:
// a wire carries a message, and nothing was ever sent to a tool node from the agent. The nodes stay on
// a tab, where they show their status and can be shared by several agents.

// Inside a subflow instance the runtime ids are "<instance>-<original>" and the list holds the
// originals (Node-RED maps single references, not lists), so a chosen node is looked for in the same
// instance first, and then as it stands.
function prefixOf(node) {
    const alias = node._alias;
    return alias && node.id.endsWith(alias) ? node.id.slice(0, node.id.length - alias.length) : '';
}

// The live nodes among `ids`, in the list's order, and the ids that are no longer in the flows.
// A disabled node is in the flows but not live: the agent goes without it, as it was asked to.
function chosenNodes(RED, node, ids) {
    const prefix = prefixOf(node);
    const nodes = [];
    const absent = [];
    for (const id of new Set(Array.isArray(ids) ? ids : [])) {
        const n = (prefix && RED.nodes.getNode(prefix + id)) || RED.nodes.getNode(id);
        if (n) nodes.push(n); else absent.push(id);
    }
    if (!absent.length) return { nodes, missing: [] };
    const deployed = new Set();
    RED.nodes.eachNode(c => { deployed.add(c.id); });
    return { nodes, missing: absent.filter(id => !deployed.has(id)) };
}

// The agents (their deployed configurations) that have chosen `node`. A disabled agent, or one on a
// disabled tab, does not run and is not among them.
function agentsUsing(RED, node, types = ['ftb-agent']) {
    const own = node._alias || node.id;
    const out = [];
    const off = new Set();
    RED.nodes.eachNode(c => {
        if (c.type === 'tab' && c.disabled === true) off.add(c.id);
        if (types.includes(c.type) && c.d !== true && Array.isArray(c.tools) && c.tools.includes(own)) out.push(c);
    });
    return out.filter(c => !off.has(c.z));
}

// The status of a node agents choose: its own, or that no agent has chosen it (0.34.2). What is wrong
// with the node (red) is said either way.
const UNUSED = { fill: 'grey', shape: 'ring', text: 'used by no agent' };
function statusFor(RED, node, status) {
    return status.fill === 'red' || agentsUsing(RED, node).length ? status : UNUSED;
}

module.exports = { chosenNodes, agentsUsing, statusFor, UNUSED };
