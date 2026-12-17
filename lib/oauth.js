'use strict';
// OAuth for MCP servers with the agent's own identity: the client credentials grant (RFC 6749
// §4.4) against the authorization server the MCP server names, for the server as resource.
//
// The steps follow MCP's authorization spec, minus the user: the server's protected resource
// metadata (RFC 9728) names its authorization server, whose metadata (RFC 8414, or OpenID
// discovery) gives the token endpoint, and the token is asked for with `resource` (RFC 8707).
// Pocket ID, measured 2026-12-09, gives a token for the client itself (aud = client id) without
// `resource`, and refuses the whole request if one asked-for scope is not granted — so `resource`
// is always sent and no scope unless the node names one.
//
// No user, so no redirect, refresh token or token file: access tokens live in memory and are
// asked for again before they expire or when the server answers 401.

const { describeFetchError } = require('./fetch-error');

const EXPIRY_MARGIN_MS = 60000;

class OAuthError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'OAuthError';
        this.code = code;
    }
}

const trimSlash = s => String(s || '').replace(/\/+$/, '');

// WWW-Authenticate: Bearer realm="x", scope="a b", resource_metadata="https://…"
function parseChallenge(header) {
    const out = {};
    if (!header) return out;
    const re = /([a-zA-Z_][\w-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g;
    let m;
    while ((m = re.exec(String(header)))) out[m[1].toLowerCase()] = m[2] !== undefined ? m[2].replace(/\\(.)/g, '$1') : m[3];
    return out;
}

// RFC 9728 §3.1: the well-known path goes between the host and the resource's path; then the root.
function protectedResourceUrls(serverUrl) {
    const u = new URL(serverUrl);
    const path = trimSlash(u.pathname);
    const urls = [];
    if (path) urls.push(u.origin + '/.well-known/oauth-protected-resource' + path);
    urls.push(u.origin + '/.well-known/oauth-protected-resource');
    return urls;
}

// RFC 8414 §3.1 with the path inserted, OpenID discovery the same way, and OpenID's appended form.
function authorizationServerUrls(issuer) {
    const u = new URL(issuer);
    const path = trimSlash(u.pathname);
    const urls = [
        u.origin + '/.well-known/oauth-authorization-server' + path,
        u.origin + '/.well-known/openid-configuration' + path
    ];
    if (path) urls.push(u.origin + path + '/.well-known/openid-configuration');
    return urls;
}

async function getJson(fetchImpl, url, signal) {
    let res;
    try {
        res = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal });
    } catch (e) {
        if (signal && signal.aborted) throw e;
        return null;
    }
    if (!res.ok) {
        if (res.body && typeof res.body.cancel === 'function') { try { await res.body.cancel(); } catch { /* drained */ } }
        return null;
    }
    try { return await res.json(); } catch { return null; }
}

// For the status and logs only: a JWT's claims, unverified. The server verifies; this shows who.
function peekClaims(token) {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return null;
    try { return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); } catch { return null; }
}

function tokenError(status, body, issuer) {
    const code = body && body.error;
    const detail = body && body.error_description ? ': ' + body.error_description : '';
    const messages = {
        invalid_client: 'The authorization server does not accept the client id and secret',
        unauthorized_client: 'The client may not use client credentials',
        invalid_scope: 'The client may not ask for that scope',
        invalid_target: 'The client has no access to this MCP server'
    };
    const what = messages[code] || ('The authorization server answered HTTP ' + status + (code ? ' (' + code + ')' : ''));
    return new OAuthError(what + detail + ' [' + issuer + ']', code || 'http_' + status);
}

// One identity: an OAuth client with a secret at one authorization server. Its tokens are cached
// per resource and scope, and only one request per resource is in flight at a time.
function createClientCredentials(opts) {
    const issuer = trimSlash(opts.issuer);
    const clientId = opts.clientId;
    const clientSecret = opts.clientSecret;
    const fetchImpl = opts.fetch || globalThis.fetch;
    const now = opts.now || Date.now;
    if (!issuer) throw new OAuthError('The identity has no issuer', 'config');
    if (!clientId || !clientSecret) throw new OAuthError('The identity has no client id or secret', 'config');

    let metadata = null;
    const tokens = new Map();     // key → { token, expiresAt, claims, scope }
    const inFlight = new Map();   // key → promise

    async function serverMetadata(signal) {
        if (metadata) return metadata;
        for (const url of authorizationServerUrls(issuer)) {
            const m = await getJson(fetchImpl, url, signal);
            if (m && m.token_endpoint) {
                if (m.issuer && trimSlash(m.issuer) !== issuer) {
                    throw new OAuthError('The metadata at ' + url + ' is for issuer ' + m.issuer + ', not ' + issuer, 'issuer_mismatch');
                }
                metadata = m;
                return m;
            }
        }
        throw new OAuthError('No authorization server metadata found for ' + issuer, 'no_metadata');
    }

    // Client authentication: Basic where the server takes it, else id and secret in the form.
    function authenticate(m, form, headers) {
        const methods = m.token_endpoint_auth_methods_supported || ['client_secret_basic'];
        if (methods.includes('client_secret_basic') || !methods.includes('client_secret_post')) {
            // RFC 6749 §2.3.1: both parts form-encoded before they are joined.
            const enc = s => encodeURIComponent(s).replace(/%20/g, '+');
            headers.Authorization = 'Basic ' + Buffer.from(enc(clientId) + ':' + enc(clientSecret)).toString('base64');
        } else {
            form.set('client_id', clientId);
            form.set('client_secret', clientSecret);
        }
    }

    async function requestToken(resource, scope, signal) {
        const m = await serverMetadata(signal);
        const form = new URLSearchParams({ grant_type: 'client_credentials', resource });
        if (scope) form.set('scope', scope);
        const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
        authenticate(m, form, headers);
        const res = await fetchImpl(m.token_endpoint, { method: 'POST', headers, body: form.toString(), signal })
            .catch(e => { throw describeFetchError(e, m.token_endpoint); });
        let body = null;
        try { body = await res.json(); } catch { /* not JSON */ }
        if (!res.ok || !body || !body.access_token) throw tokenError(res.status, body, issuer);
        if (body.token_type && String(body.token_type).toLowerCase() !== 'bearer') {
            throw new OAuthError('The token is of type ' + body.token_type + ', not bearer', 'token_type');
        }
        const lifetime = Number(body.expires_in) > 0 ? Number(body.expires_in) * 1000 : 300000;
        return {
            token: body.access_token,
            expiresAt: now() + lifetime,
            scope: body.scope !== undefined ? body.scope : scope,
            claims: peekClaims(body.access_token)
        };
    }

    async function token(resource, scope, signal) {
        const key = resource + ' ' + (scope || '');
        const cached = tokens.get(key);
        if (cached && cached.expiresAt - EXPIRY_MARGIN_MS > now()) return cached;
        if (!inFlight.has(key)) {
            inFlight.set(key, requestToken(resource, scope, signal)
                .then(t => { tokens.set(key, t); return t; })
                .finally(() => inFlight.delete(key)));
        }
        return inFlight.get(key);
    }

    function forget(resource, scope) {
        tokens.delete(resource + ' ' + (scope || ''));
    }

    // A request to the authorization server as this client, for the grants a person starts
    // (lib/user-auth.js: device code, refresh). client_id goes in the form as well: Pocket ID
    // compares it with the Basic header and refuses without it (measured 2026-12-13).
    // Answers { status, body }; the secret never leaves this function.
    async function post(url, params, signal) {
        const m = await serverMetadata(signal);
        const form = new URLSearchParams(params);
        const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
        authenticate(m, form, headers);
        form.set('client_id', clientId);
        const res = await fetchImpl(url, { method: 'POST', headers, body: form.toString(), signal })
            .catch(e => { throw describeFetchError(e, url); });
        let body = null;
        try { body = await res.json(); } catch { /* not JSON */ }
        return { status: res.status, ok: res.ok, body };
    }

    return { issuer, clientId, token, forget, serverMetadata, post };
}

// The MCP server as a resource: its protected resource metadata (RFC 9728), from the URL a 401
// named or the well-known ones. Answers { resource, metadata } or null when none answers. The
// credentials only ever go to the authorization server the identity is for: a server naming
// another one is refused.
async function discoverResource(fetchImpl, serverUrl, challengeUrl, issuer, signal) {
    const urls = challengeUrl ? [challengeUrl] : protectedResourceUrls(serverUrl);
    for (const url of urls) {
        const prm = await getJson(fetchImpl, url, signal);
        if (!prm) continue;
        const servers = (prm.authorization_servers || []).map(trimSlash);
        if (servers.length && !servers.includes(issuer)) {
            throw new OAuthError('The MCP server uses ' + servers.join(', ') + ', and the identity is for '
                + issuer, 'issuer_mismatch');
        }
        return { resource: prm.resource || serverUrl, metadata: prm };
    }
    return null;
}

// The auth for one MCP server with one identity, as lib/mcp-client asks for it: headers before a
// request, and a 401 that invalidates the token (and, the first time, may carry the metadata URL).
function createServerAuth(opts) {
    const serverUrl = opts.url;
    const scope = opts.scope || '';
    const fetchImpl = opts.fetch || globalThis.fetch;
    const identity = opts.identity;     // () → createClientCredentials result, asked for on every use

    let resource = null;   // the resource and its metadata, once discovered
    let looked = false;    // the well-known URLs were tried
    let last = null;       // the last token, for the status

    async function discover(challengeUrl, signal) {
        resource = await discoverResource(fetchImpl, serverUrl, challengeUrl, identity().issuer, signal) || resource;
        return resource;
    }

    async function headers(signal) {
        const id = identity();
        if (!resource && !looked) {
            looked = true;
            await discover(null, signal);
        }
        // Without metadata the server URL is the resource (RFC 8707: the server's canonical URI).
        const r = resource ? resource.resource : serverUrl;
        last = await id.token(r, scope, signal);
        return { Authorization: 'Bearer ' + last.token };
    }

    // A 401: drop the token; a challenge naming metadata we have not read is read before the retry.
    async function unauthorized(wwwAuthenticate, signal) {
        const id = identity();
        id.forget(resource ? resource.resource : serverUrl, scope);
        const ch = parseChallenge(wwwAuthenticate);
        if (ch.error === 'insufficient_scope') {
            throw new OAuthError('The MCP server wants scope "' + (ch.scope || '?') + '", which the identity was not given', 'insufficient_scope');
        }
        if (ch.resource_metadata && (!resource || !resource.fromChallenge)) {
            const found = await discoverResource(fetchImpl, serverUrl, ch.resource_metadata, id.issuer, signal);
            if (found) { found.fromChallenge = true; resource = found; }
        }
    }

    return {
        headers,
        unauthorized,
        describe: () => last && {
            sub: last.claims && last.claims.sub,
            scope: last.scope,
            expiresAt: last.expiresAt
        }
    };
}

module.exports = {
    OAuthError, parseChallenge, protectedResourceUrls, authorizationServerUrls, peekClaims,
    createClientCredentials, createServerAuth, discoverResource, trimSlash
};
