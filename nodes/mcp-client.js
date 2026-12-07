'use strict';
// Config node: one remote MCP server, reached over Streamable HTTP. Headers are a credential —
// they usually carry the key — given as a JSON object; a value may name an environment variable
// as ${NAME}, so the key itself can live outside Node-RED.

const { createMcpClient } = require('../lib/mcp-client');
const pkg = require('../package.json');

function parseHeaders(text) {
    if (!text || !String(text).trim()) return {};
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Headers must be a JSON object');
    const out = {};
    for (const [k, v] of Object.entries(parsed)) {
        if (v === null || v === undefined) continue;
        out[k] = String(v);
    }
    return out;
}

module.exports = function (RED) {
    function resolveEnv(node, value) {
        return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name) => {
            let v;
            if (RED.util && typeof RED.util.getSetting === 'function') v = RED.util.getSetting(node, name);
            if (v === undefined) v = process.env[name];
            return v === undefined ? '' : String(v);
        });
    }

    function McpClient(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        node.url = config.url;
        let client = null;
        let error = null;
        try {
            const headers = parseHeaders(node.credentials && node.credentials.headers);
            for (const k of Object.keys(headers)) headers[k] = resolveEnv(node, headers[k]);
            client = createMcpClient({
                url: config.url,
                headers,
                timeoutMs: (Number(config.timeout) || 60) * 1000,
                toolsTtlMs: (config.cacheSeconds === '' || config.cacheSeconds === undefined
                    ? 300 : Number(config.cacheSeconds)) * 1000,
                clientInfo: { name: 'node-red-contrib-agents', version: pkg.version }
            });
        } catch (e) {
            error = e;
            node.error('MCP client "' + (config.name || config.url) + '": ' + e.message);
        }

        node.label = () => config.name || config.url;
        node.listTools = (signal, opts) => client ? client.listTools(signal, opts) : Promise.reject(error);
        node.callTool = (name, args, signal) => client ? client.callTool(name, args, signal) : Promise.reject(error);

        node.on('close', function (done) {
            if (!client) return done();
            client.close().then(() => done(), () => done());
        });
    }

    RED.nodes.registerType('ftb-mcp-client', McpClient, {
        credentials: { headers: { type: 'password' } }
    });

    // The editor's "List tools" button: what this server offers with the saved configuration.
    // Admin-API route, so it sits behind the editor's own login and needs flows.read.
    RED.httpAdmin.get('/ftb-mcp-client/:id/tools', RED.auth.needsPermission('flows.read'), async function (req, res) {
        const n = RED.nodes.getNode(req.params.id);
        if (!n || typeof n.listTools !== 'function') {
            return res.status(404).json({ error: 'Deploy the MCP client first: the list uses the deployed configuration.' });
        }
        try {
            const tools = await n.listTools(undefined, { refresh: true });
            res.json({ tools: tools.map(t => ({ name: t.name, description: t.description || '' })) });
        } catch (e) {
            res.status(502).json({ error: e.message });
        }
    });
};

module.exports.parseHeaders = parseHeaders;
