'use strict';
// Tool sources, the contract between tool nodes and the agent:
//   { label, list(signal) → [{ name, description, inputSchema, readOnly?, destructive?, idempotent?, openWorld?,
//       upfront? }],
//     call(name, args, ctx, signal) → MCP tool result { content, isError, structuredContent } }
// A tool node offers one through node.agentToolSource(); any package can, the agent only asks
// for the method. lib/tools.js turns the sources an agent is wired to into the model's toolset.

const { createSkillReader } = require('./mcp-skills');

// Whether a tool only reads: the MCP annotation, or the readOnly/access a provider in this
// Node-RED reports. Undefined when the tool says nothing, which counts as "may change things".
function readOnlyOf(t) {
    if (t.annotations && typeof t.annotations.readOnlyHint === 'boolean') return t.annotations.readOnlyHint;
    if (typeof t.readOnly === 'boolean') return t.readOnly;
    if (t.access === 'read') return true;
    if (t.access === 'write') return false;
    return undefined;
}

// MCP's other tool hints (0.20.0): destructiveHint, idempotentHint and openWorldHint, or the same
// said by a provider in this Node-RED as destructive/idempotent/openWorld. Undefined when unsaid;
// MCP's defaults then hold (may destroy, not idempotent, open world), see mayDestroy and opensWorld.
const HINTS = { destructive: 'destructiveHint', idempotent: 'idempotentHint', openWorld: 'openWorldHint' };
function hintOf(t, key) {
    if (t.annotations && typeof t.annotations[HINTS[key]] === 'boolean') return t.annotations[HINTS[key]];
    if (typeof t[key] === 'boolean') return t[key];
    return undefined;
}

function describeTool(t) {
    const out = { name: t.name, description: t.description || '', inputSchema: t.inputSchema };
    const ro = readOnlyOf(t);
    if (ro !== undefined) out.readOnly = ro;
    for (const key of Object.keys(HINTS)) {
        const v = hintOf(t, key);
        if (v !== undefined) out[key] = v;
    }
    // 0.26.0: the server's own mark for a tool that should be loaded from the start, as Claude Code
    // reads it. The MCP Client's editor checks Always for it; the agent goes by the saved choice.
    if (t._meta && t._meta['anthropic/alwaysLoad'] === true) out.upfront = true;
    return out;
}

// Whether a described tool may change or remove what is there: everything but the tools that say
// they only read or that they only add. A tool that says nothing may (MCP's default).
const mayDestroy = t => !!t && t.readOnly !== true && t.destructive !== false;

// Whether a described tool's answer may carry text written by others: unless it says it reaches
// only a closed system (MCP's default is the open world).
const opensWorld = t => !!t && t.openWorld !== false;

// A provider in this Node-RED — an MCP Server node of node-red-contrib-mcp-server, its MCP Admin
// node, or a hal2 event handler — called in-process, without a token. Their flow-side surface
// answers the envelope { ok, content | text } or { ok: false, message }. getProvider is asked on
// every use, so a provider redeployed on its own is picked up without restarting this node.
function localSource(getProvider, label) {
    const provider = () => {
        const p = getProvider();
        if (!p || typeof p.listTools !== 'function' || typeof p.callTool !== 'function') {
            throw new Error('the MCP server it uses is not deployed');
        }
        return p;
    };
    const own = () => {
        const p = provider();
        return (typeof p.getSkills === 'function' && p.getSkills()) || [];
    };
    return {
        label,
        list: async () => {
            const tools = await provider().listTools({ meta: true });
            return (tools || []).filter(t => t && t.name).map(describeTool);
        },
        call: async (name, args, ctx) => {
            // The caller (lib/identity.js) goes along for MCP In to put in msg.caller (mcp-server 3.4);
            // an older server ignores the fourth argument.
            const caller = ctx && ctx.caller;
            const r = await provider().callTool(name, args, (ctx && ctx.claims) || null, caller ? { caller } : undefined);
            if (!r || r.ok === false) {
                return { isError: true, content: [{ type: 'text', text: (r && r.message) || 'Tool failed' }] };
            }
            if (Array.isArray(r.content)) return { content: r.content };
            return { content: [{ type: 'text', text: r.text === undefined ? '' : String(r.text) }] };
        },
        // The server's instructions (mcp-server 3.5 getInstructions); '' from a provider without them.
        instructions: async () => {
            const p = provider();
            if (typeof p.getInstructions !== 'function') return '';
            const text = await p.getInstructions();
            return typeof text === 'string' ? text : '';
        },
        // The server's skills (mcp-server 4.3 getSkills: [{ uri, text, entry }]), read as a remote
        // server's are; none from a provider without them.
        skills: createSkillReader({
            list: async () => { const s = own(); return s.length ? s.map(x => x.entry) : null; },
            get: async uri => (own().find(x => x.uri === uri) || {}).entry,
            read: async uri => own().filter(x => x.uri === uri).map(x => ({ uri: x.uri, text: x.text }))
        })
    };
}

// A remote MCP server through lib/mcp-client.
function remoteSource(client, label) {
    return {
        label,
        list: async (signal, opts) => ((await client.listTools(signal, opts)) || []).filter(t => t && t.name).map(describeTool),
        call: (name, args, ctx, signal) => client.callTool(name, args, signal),
        instructions: signal => client.instructions(signal),
        skills: createSkillReader({ list: client.listSkills, get: client.getSkill, read: client.readResource })
    };
}

// The source as the agent sees it: only the approved tools listed, and a call to any other
// refused here too, so a model that guesses a name it was not offered gets nowhere.
function withAccess(source, access) {
    return {
        label: source.label,
        list: async (signal, opts) => (await source.list(signal, opts))
            .filter(t => access.allows(t.name))
            .map(t => (access.always(t.name) || access.confirm(t.name))
                ? Object.assign({}, t, access.always(t.name) ? { always: true } : {}, access.confirm(t.name) ? { confirm: true } : {})
                : t),
        call: async (name, args, ctx, signal) => {
            if (!access.allows(name)) {
                return { isError: true, content: [{ type: 'text', text: 'The tool "' + name + '" is not approved for this agent.' }] };
            }
            return source.call(name, args, ctx, signal);
        }
    };
}

// The source with tools that say nothing about openWorldHint counted as a closed system: an MCP
// server node set to "systems of our own" for unmarked tools (0.20.0). A tool that says keeps it.
function withClosedWorld(source) {
    return Object.assign({}, source, {
        list: async (signal, opts) => (await source.list(signal, opts))
            .map(t => (t && t.openWorld === undefined ? Object.assign({}, t, { openWorld: false }) : t))
    });
}

module.exports = { readOnlyOf, describeTool, mayDestroy, opensWorld, localSource, remoteSource, withAccess, withClosedWorld };
