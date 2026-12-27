'use strict';
// A minimal MCP client over the Streamable HTTP transport: initialize (and its session id),
// tools/list with paging, tools/call, and an answer as either one JSON body or an SSE stream.
//
// Deliberately little: tools, and the server's skills. No server-to-client requests are answered
// (sampling, elicitation, roots), no prompts or resources of other kinds, no GET stream for
// unsolicited messages: what an agent needs from a tool server is the list and the call. Server
// messages that arrive on the stream before the answer — progress, logging — are skipped rather than
// misread as the answer.
//
// Skills (0.29.0, lib/mcp-skills.js) are an extension, which a server can only declare in protocol
// 2026-07-28. That version has no handshake or session: each request says its version, so the skills
// are asked for beside the tools' session, and a server that does not know the version has none.
//
// Authentication is fixed headers (a gateway key), or an `auth` object (lib/oauth.js) that gives
// the headers before each request and hears about a 401, after which the request is sent once more.

const { createSseParser } = require('./sse');
const { describeFetchError } = require('./fetch-error');

// What this client asks for. A server answers the version it speaks, and that is what goes in the
// MCP-Protocol-Version header afterwards; servers on 2024-11-05 ignore the header.
const PROTOCOL_VERSION = '2025-06-18';

const MODERN_VERSION = '2026-07-28';
const META = 'io.modelcontextprotocol/';
const SKILLS = META + 'skills';
// Whether a server has skills is asked beside a run that waits for it, so not for long; and a server
// that has none is not asked again for an hour, unless it restarts or the editor asks.
const SKILLS_LIST_MS = 10000;
const NO_SKILLS_TTL_MS = 3600000;
const SKILLS_FAILED_TTL_MS = 60000;

// A header value as 2026-07-28 wants it: as it is in printable ASCII, otherwise as Base64.
function headerValue(v) {
    const s = String(v);
    return /^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/.test(s) && !/^=\?base64\?.*\?=$/.test(s)
        ? s : '=?base64?' + Buffer.from(s, 'utf8').toString('base64') + '?=';
}

class McpError extends Error {
    constructor(message, code, data) {
        super(message);
        this.name = 'McpError';
        this.code = code;
        if (data !== undefined) this.data = data;
    }
}

async function safeText(res) {
    try { return (await res.text()).slice(0, 500); } catch { return ''; }
}

function httpError(status, text, hadSession) {
    if (status === 404 && hadSession) {
        return new McpError('MCP session expired', 'session_expired');
    }
    if (status === 401 || status === 403) {
        return new McpError('MCP server refused the credentials (HTTP ' + status + ')'
            + (text ? ': ' + text : ''), 'unauthorized');
    }
    return new McpError('MCP server answered HTTP ' + status + (text ? ': ' + text : ''), 'http_' + status);
}

// The JSON-RPC response to request `id` out of a message or a batch, or undefined if absent.
function findResponse(message, id) {
    const list = Array.isArray(message) ? message : [message];
    return list.find(m => m && typeof m === 'object' && m.id === id
        && (Object.prototype.hasOwnProperty.call(m, 'result') || m.error));
}

function unwrap(response) {
    if (response.error) {
        const e = response.error;
        throw new McpError(e.message || 'MCP error', e.code, e.data);
    }
    return response.result;
}

async function readSse(res, id) {
    const decoder = new TextDecoder();
    let found;
    const parser = createSseParser(ev => {
        if (found) return;
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        found = findResponse(msg, id);
    });
    for await (const chunk of res.body) {
        parser.push(decoder.decode(chunk, { stream: true }));
        if (found) break;          // leaving the loop cancels the stream
    }
    if (!found) parser.end();
    if (!found) throw new McpError('MCP stream ended without an answer to request ' + id, 'no_response');
    return unwrap(found);
}

function createMcpClient(opts) {
    const url        = opts.url;
    const headers    = opts.headers || {};
    const auth       = opts.auth || null;
    const fetchImpl  = opts.fetch || globalThis.fetch;
    const timeoutMs  = opts.timeoutMs || 30000;
    const clientInfo = opts.clientInfo || { name: 'node-red-contrib-agents', version: '0' };
    const toolsTtlMs = opts.toolsTtlMs === undefined ? 300000 : opts.toolsTtlMs;
    const now        = opts.now || Date.now;

    if (!url) throw new Error('MCP client: url is required');

    let sessionId = null;
    let protocolVersion = null;
    let serverInfo = null;
    let initPromise = null;
    let nextId = 1;
    let toolsCache = null;
    let toolsAt = 0;
    let skillsCache = null;   // { entries: [] or null, until }

    // modern: a request of 2026-07-28, outside the session, with at most `modern.timeoutMs`.
    async function post(body, signal, expectAnswer, retried, modern) {
        const limitMs = modern && modern.timeoutMs ? Math.min(modern.timeoutMs, timeoutMs) : timeoutMs;
        const h = Object.assign({
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream'
        }, headers, auth ? await auth.headers(signal) : {});
        if (modern) {
            h['MCP-Protocol-Version'] = MODERN_VERSION;
            h['Mcp-Method'] = body.method;
            if (body.method === 'resources/read') h['Mcp-Name'] = headerValue(body.params.uri);
        } else {
            if (sessionId) h['Mcp-Session-Id'] = sessionId;
            if (protocolVersion) h['MCP-Protocol-Version'] = protocolVersion;
        }

        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), limitMs);
        const onAbort = () => ctrl.abort();
        if (signal) {
            if (signal.aborted) ctrl.abort();
            else signal.addEventListener('abort', onAbort, { once: true });
        }
        const hadSession = !modern && !!sessionId;
        try {
            const res = await fetchImpl(url, {
                method: 'POST', headers: h, body: JSON.stringify(body), signal: ctrl.signal
            });
            if (res.status === 401 && auth && !retried) {
                if (res.body && typeof res.body.cancel === 'function') {
                    try { await res.body.cancel(); } catch { /* nothing to drain */ }
                }
                await auth.unauthorized(res.headers.get('www-authenticate'), signal);
                return await post(body, signal, expectAnswer, true, modern);
            }
            const sid = res.headers.get('mcp-session-id');
            if (sid && !modern) sessionId = sid;
            if (!expectAnswer) {
                if (res.body && typeof res.body.cancel === 'function') {
                    try { await res.body.cancel(); } catch { /* nothing to drain */ }
                }
                if (!res.ok) throw httpError(res.status, '', hadSession);
                return null;
            }
            if (!res.ok) {
                const text = await safeText(res);
                // 2026-07-28 gives some errors, such as an unknown method, an HTTP status of their own.
                if (modern && res.status !== 401 && res.status !== 403) {
                    let answer;
                    try { answer = JSON.parse(text); } catch { /* not JSON-RPC */ }
                    if (answer && answer.error && Number.isInteger(answer.error.code)) unwrap(answer);
                }
                throw httpError(res.status, text, hadSession);
            }
            const type = (res.headers.get('content-type') || '').toLowerCase();
            if (type.includes('text/event-stream')) return await readSse(res, body.id);
            let json;
            try { json = await res.json(); } catch {
                throw new McpError('MCP server answered something that is not JSON', 'bad_response');
            }
            const response = findResponse(json, body.id);
            if (!response) throw new McpError('MCP server did not answer request ' + body.id, 'no_response');
            return unwrap(response);
        } catch (e) {
            if (ctrl.signal.aborted && !(signal && signal.aborted)) {
                throw new McpError('MCP request timed out after ' + Math.round(limitMs / 1000) + ' s', 'timeout');
            }
            throw describeFetchError(e, url);
        } finally {
            clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onAbort);
        }
    }

    async function initialize(signal) {
        sessionId = null;
        protocolVersion = null;
        skillsCache = null;       // a server that restarted may have got skills
        const result = await post({
            jsonrpc: '2.0', id: nextId++, method: 'initialize',
            params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo }
        }, signal, true);
        serverInfo = result || {};
        protocolVersion = (result && result.protocolVersion) || PROTOCOL_VERSION;
        await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, signal, false);
        return serverInfo;
    }

    function ensureInitialized(signal) {
        if (!initPromise) {
            initPromise = initialize(signal).catch(e => { initPromise = null; throw e; });
        }
        return initPromise;
    }

    async function request(method, params, signal) {
        await ensureInitialized(signal);
        const send = () => post({ jsonrpc: '2.0', id: nextId++, method, params }, signal, true);
        try {
            return await send();
        } catch (e) {
            // A server that restarted forgets our session: start a new one, once.
            if (e.code !== 'session_expired') throw e;
            initPromise = null;
            await ensureInitialized(signal);
            return send();
        }
    }

    async function listTools(signal, options) {
        const refresh = options && options.refresh;
        if (!refresh && toolsCache && (now() - toolsAt) < toolsTtlMs) return toolsCache;
        const tools = [];
        let cursor;
        for (let page = 0; page < 50; page++) {
            const result = await request('tools/list', cursor ? { cursor } : {}, signal);
            for (const t of (result && result.tools) || []) tools.push(t);
            cursor = result && result.nextCursor;
            if (!cursor) break;
        }
        toolsCache = tools;
        toolsAt = now();
        return tools;
    }

    function callTool(name, args, signal) {
        return request('tools/call', { name, arguments: args || {} }, signal);
    }

    // What the server said about its tools in the initialize answer, or '' (lib/server-instructions.js).
    async function instructions(signal) {
        await ensureInitialized(signal);
        const text = serverInfo && serverInfo.instructions;
        return typeof text === 'string' ? text : '';
    }

    function modernRequest(method, params, signal, limitMs) {
        const _meta = {
            [META + 'protocolVersion']: MODERN_VERSION,
            [META + 'clientInfo']: clientInfo,
            [META + 'clientCapabilities']: {}
        };
        return post({ jsonrpc: '2.0', id: nextId++, method, params: Object.assign({}, params, { _meta }) },
            signal, true, false, { timeoutMs: limitMs });
    }

    // Whether the server declares skills. Any answer but a yes is a no: servers of older versions
    // refuse the request in many ways. A login that is missing is thrown, and asked about again.
    async function declaresSkills(signal) {
        try {
            const d = await modernRequest('server/discover', {}, signal, SKILLS_LIST_MS);
            const ext = d && d.capabilities && d.capabilities.extensions;
            return { yes: !!(ext && ext[SKILLS]), ttl: NO_SKILLS_TTL_MS };
        } catch (e) {
            if ((signal && signal.aborted) || e.code === 'login_required' || e.code === 'unauthorized') throw e;
            const answered = Number.isInteger(e.code) || /^http_4|^bad_response$|^no_response$/.test(String(e.code));
            return { yes: false, ttl: answered ? NO_SKILLS_TTL_MS : SKILLS_FAILED_TTL_MS };
        }
    }

    // The entries of the server's skills, or null when it does not declare any.
    async function listSkills(signal, options) {
        const refresh = options && options.refresh;
        if (!refresh && skillsCache && now() < skillsCache.until) return skillsCache.entries;
        const declared = await declaresSkills(signal);
        let entries = null;
        if (declared.yes) {
            entries = [];
            let cursor;
            for (let page = 0; page < 50; page++) {
                let result;
                try {
                    result = await modernRequest('skills/list', cursor ? { cursor } : {}, signal, SKILLS_LIST_MS);
                } catch (e) {
                    e.skillsDeclared = true;    // worth saying: the server has skills, and they are missing
                    throw e;
                }
                for (const s of (result && result.skills) || []) entries.push(s);
                cursor = result && result.nextCursor;
                if (!cursor) break;
            }
        }
        skillsCache = { entries, until: now() + (entries ? toolsTtlMs : declared.ttl) };
        return entries;
    }

    async function getSkill(uri, signal) {
        const result = await modernRequest('skills/get', { uri }, signal);
        return result && result.skill;
    }

    async function readResource(uri, signal) {
        const result = await modernRequest('resources/read', { uri }, signal);
        return (result && result.contents) || [];
    }

    async function close() {
        const sid = sessionId;
        sessionId = null;
        initPromise = null;
        toolsCache = null;
        skillsCache = null;
        if (!sid) return;
        // Ending the session is a courtesy; a server that does not support it answers 405.
        try {
            const h = Object.assign({}, headers, auth ? await auth.headers() : {}, { 'Mcp-Session-Id': sid });
            if (protocolVersion) h['MCP-Protocol-Version'] = protocolVersion;
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 5000);
            try {
                const res = await fetchImpl(url, { method: 'DELETE', headers: h, signal: ctrl.signal });
                if (res.body && typeof res.body.cancel === 'function') await res.body.cancel();
            } finally { clearTimeout(timer); }
        } catch { /* best effort */ }
    }

    return {
        listTools,
        callTool,
        instructions,
        listSkills,
        getSkill,
        readResource,
        close,
        get serverInfo() { return serverInfo; },
        get sessionId() { return sessionId; }
    };
}

module.exports = { createMcpClient, McpError, PROTOCOL_VERSION };
