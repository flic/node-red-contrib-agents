'use strict';
// Tool sources, the contract between tool nodes and the agent:
//   { label, list(signal) → [{ name, description, inputSchema, readOnly? }],
//     call(name, args, ctx, signal) → MCP tool result { content, isError, structuredContent } }
// A tool node offers one through node.agentToolSource(); any package can, the agent only asks
// for the method. lib/tools.js turns the sources an agent is wired to into the model's toolset.

// Whether a tool only reads: the MCP annotation, or the readOnly/access a provider in this
// Node-RED reports. Undefined when the tool says nothing, which counts as "may change things".
function readOnlyOf(t) {
    if (t.annotations && typeof t.annotations.readOnlyHint === 'boolean') return t.annotations.readOnlyHint;
    if (typeof t.readOnly === 'boolean') return t.readOnly;
    if (t.access === 'read') return true;
    if (t.access === 'write') return false;
    return undefined;
}

function describeTool(t) {
    const out = { name: t.name, description: t.description || '', inputSchema: t.inputSchema };
    const ro = readOnlyOf(t);
    if (ro !== undefined) out.readOnly = ro;
    return out;
}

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
        }
    };
}

// A remote MCP server through lib/mcp-client.
function remoteSource(client, label) {
    return {
        label,
        list: async (signal, opts) => ((await client.listTools(signal, opts)) || []).filter(t => t && t.name).map(describeTool),
        call: (name, args, ctx, signal) => client.callTool(name, args, signal),
        instructions: signal => client.instructions(signal)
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

module.exports = { readOnlyOf, describeTool, localSource, remoteSource, withAccess };
