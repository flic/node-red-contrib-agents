'use strict';
// What an agent is wired to. The agent's third output, "tools & skills", is never sent on: the
// wires from it to MCP Client and Skill nodes are the configuration. Read from the deployed flow
// configuration rather than announced by messages: a message to a node not yet created is dropped
// without an error, and a "modified nodes" deploy restarts only the nodes that changed, so an
// announcement would be lost or never repeated.
//
// The search goes on through link nodes and junctions — they only carry a wire further — and
// through nothing else: a tool node behind a switch or a function is not wired to the agent.

const TOOLS_PORT = 2;
const PASS_THROUGH = new Set(['link in', 'link out', 'junction']);

function isPassThrough(cfg) {
    if (!cfg || !PASS_THROUGH.has(cfg.type)) return false;
    // A link out in "return" mode answers a link call; it does not lead to a link in.
    return !(cfg.type === 'link out' && cfg.mode && cfg.mode !== 'link');
}

// configs: the deployed node configurations, as RED.nodes.eachNode gives them (copies taken
// before the runtime adds the link-out wires, so link pairs are read from their `links`, which
// both sides carry).
function buildIndex(configs) {
    const byId = new Map();
    const linked = new Map();   // link out id → link in ids
    const link = (out, inn) => {
        if (!linked.has(out)) linked.set(out, []);
        const list = linked.get(out);
        if (!list.includes(inn)) list.push(inn);
    };
    for (const c of configs) {
        if (c && c.id) byId.set(c.id, c);
    }
    for (const c of byId.values()) {
        if (c.type === 'link in' && Array.isArray(c.links)) {
            for (const out of c.links) {
                const o = byId.get(out);
                if (o && o.type === 'link out') link(out, c.id);
            }
        } else if (c.type === 'link out' && Array.isArray(c.links)) {
            for (const target of c.links) {
                const t = byId.get(target);
                if (t && t.type === 'link in') link(c.id, target);
            }
        }
    }
    return { byId, linked };
}

function next(index, cfg, port) {
    const out = [];
    const wires = Array.isArray(cfg.wires) ? cfg.wires : [];
    const ports = port === undefined ? wires : [wires[port]];
    for (const p of ports) for (const id of p || []) out.push(id);
    if (cfg.type === 'link out' && isPassThrough(cfg)) out.push(...(index.linked.get(cfg.id) || []));
    return out;
}

// The nodes wired from sourceId's output `port`, directly or through link nodes and junctions, in
// wiring order. Disabled nodes break the path, as they do for messages.
function wiredFrom(index, sourceId, port) {
    const start = index.byId.get(sourceId);
    if (!start) return [];
    const found = [];
    const seen = new Set([sourceId]);
    const queue = next(index, start, port);
    while (queue.length) {
        const id = queue.shift();
        if (seen.has(id)) continue;
        seen.add(id);
        const cfg = index.byId.get(id);
        if (!cfg || cfg.d === true) continue;
        if (isPassThrough(cfg)) queue.push(...next(index, cfg));
        else found.push(id);
    }
    return found;
}

function deployedConfigs(RED) {
    const configs = [];
    RED.nodes.eachNode(c => { configs.push(c); });
    return configs;
}

// The live nodes wired to `node`'s tools & skills output. Inside a subflow instance the runtime
// ids are "<instance>-<original>" and the configuration holds the originals, so the agent searches
// under its original id and maps back.
function wiredNodes(RED, node, port = TOOLS_PORT) {
    const alias = node._alias;
    const prefix = alias && node.id.endsWith(alias) ? node.id.slice(0, node.id.length - alias.length) : '';
    const index = buildIndex(deployedConfigs(RED));
    const out = [];
    for (const id of wiredFrom(index, alias || node.id, port)) {
        const inst = RED.nodes.getNode(prefix + id);
        if (inst) out.push(inst);
    }
    return out;
}

// The agents (their deployed configurations) whose tools & skills output reaches `node`: for an MCP
// Client whose server uses the agent's identity, to know whose tools to list (0.18.0).
function agentsWiredTo(RED, node, types = ['ftb-agent']) {
    const own = node._alias || node.id;
    const index = buildIndex(deployedConfigs(RED));
    const out = [];
    for (const c of index.byId.values()) {
        if (!types.includes(c.type) || c.d === true) continue;
        if (wiredFrom(index, c.id, TOOLS_PORT).includes(own)) out.push(c);
    }
    return out;
}

module.exports = { TOOLS_PORT, buildIndex, wiredFrom, wiredNodes, agentsWiredTo, isPassThrough };
