'use strict';
// A person's login at one MCP server: the device authorization grant (RFC 8628), then refresh.
// For servers that let a person in, and not an agent as itself (an allowlist of subs, data per
// sub). The agent identity (lib/oauth.js createClientCredentials) is the OAuth client; the person
// logs in once, on their phone, and the node refreshes the token from then on.
//
// Measured against Pocket ID 2.19 on 2026-12-13 (haven/ai-plattform/PLAN-ANVANDARINLOGGNING.md):
//   - one login per server: a refresh with another `resource` is ignored, so a login is one person
//     at one resource, and lives in the MCP Client node;
//   - `client_id` has to be in the form even with Basic (lib/oauth.js post);
//   - the refresh token rotates on every refresh, and the old one is taken for about a minute more:
//     the new one is saved at once, and only one refresh is in flight;
//   - the login has to be approved on the server's /device page; the code is good for 15 minutes.
//
// The refresh token is kept in lib/token-store.js, the access token in memory only. Neither is
// ever logged or put in a message; the status shows the sub.
//
// Three guards around who logs in (Fredrik's decision 2026-12-13):
//   - the node is bound to a person: a name (the conversation's caller, e.g. "peggy") and a sub;
//   - a login link is only offered when the caller is that person (loginSource below), and the
//     agent adds it to its answer itself (lib/logins.js), in the channel the question came from;
//   - a login whose token is for another sub is thrown away.

const { OAuthError, peekClaims, discoverResource, parseChallenge } = require('./oauth');

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const EXPIRY_MARGIN_MS = 60000;
const REQUEST_TIMEOUT_MS = 30000;

class LoginRequired extends OAuthError {
    constructor(message, reason) {
        super(message, 'login_required');
        this.name = 'LoginRequired';
        this.reason = reason;
    }
}

// openid and offline_access (for the refresh token) besides the server's own scope.
function loginScope(scope) {
    const parts = ['openid', 'offline_access'].concat(String(scope || '').split(/\s+/).filter(Boolean));
    return [...new Set(parts)].join(' ');
}

// opts: { url, scope, identity: () → client (lib/oauth.js), store, key, person, sub,
//         fetch?, now?, setTimeout?, clearTimeout?, onChange?(status) }
function createUserAuth(opts) {
    const serverUrl = opts.url;
    const scope = loginScope(opts.scope);
    const fetchImpl = opts.fetch || globalThis.fetch;
    const identity = opts.identity;
    const store = opts.store;
    const key = opts.key;
    const person = opts.person;
    const expectSub = opts.sub;
    const now = opts.now || Date.now;
    const setT = opts.setTimeout || ((fn, ms) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t; });
    const clearT = opts.clearTimeout || clearTimeout;
    const onChange = opts.onChange || (() => {});
    if (!expectSub) throw new OAuthError('The login has no sub for ' + (person || 'the person'), 'config');

    let resource = null;
    let looked = false;
    let access = null;        // { token, expiresAt, sub, scope }
    let refreshing = null;    // the refresh in flight
    let pending = null;       // the device code waiting for the person: { url, code, expiresAt, deviceCode, interval, timer }
    let starting = null;      // the device authorization request in flight
    let lastError = null;
    let closed = false;
    let lastState = null;

    const timeout = () => (typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined);

    function status() {
        if (pending) return { state: 'pending', person, url: pending.url, code: pending.code, expiresAt: pending.expiresAt };
        const saved = store.get(key);
        if ((access && access.expiresAt > now()) || (saved && saved.refreshToken)) {
            return { state: 'ok', person, sub: (saved && saved.sub) || (access && access.sub), scope: (saved && saved.scope) || scope,
                expiresAt: access ? access.expiresAt : undefined };
        }
        return { state: 'login', person, error: lastError || undefined };
    }

    // Told on every change of state, and on a new error.
    function changed(force) {
        const s = status();
        if (!force && s.state === lastState) return;
        lastState = s.state;
        try { onChange(s); } catch { /* the node's status only */ }
    }

    async function resourceOf(signal) {
        if (!resource && !looked) {
            looked = true;
            resource = await discoverResource(fetchImpl, serverUrl, null, identity().issuer, signal);
        }
        return resource ? resource.resource : serverUrl;
    }

    const required = reason => new LoginRequired(person + ' is not logged in', reason);

    // A token answer: for the right person, or thrown away.
    function accept(body) {
        if (body.token_type && String(body.token_type).toLowerCase() !== 'bearer') {
            throw new OAuthError('The token is of type ' + body.token_type + ', not bearer', 'token_type');
        }
        // The access token says who; an opaque one leaves it to the ID token.
        const claims = peekClaims(body.access_token) || {};
        const sub = claims.sub || (peekClaims(body.id_token) || {}).sub;
        if (sub !== expectSub) {
            throw new OAuthError('The login was made as ' + (sub || 'an unknown account') + ', not as ' + person
                + ' (' + expectSub + '), and was thrown away', 'wrong_account');
        }
        const lifetime = Number(body.expires_in) > 0 ? Number(body.expires_in) * 1000 : 300000;
        access = { token: body.access_token, expiresAt: now() + lifetime, sub, scope: body.scope || scope };
        return access;
    }

    function keep(body, saved) {
        const refreshToken = body.refresh_token || (saved && saved.refreshToken);
        if (refreshToken) store.set(key, { refreshToken, sub: access.sub, scope: access.scope });
        else lastError = 'The server gave no refresh token (offline_access), so the login lasts only as long as this token';
    }

    async function refresh() {
        const saved = store.get(key);
        if (!saved || !saved.refreshToken) throw required(lastError ? 'expired' : 'none');
        const id = identity();
        const m = await id.serverMetadata();
        // Not the caller's signal: a run that stops must not lose a rotated refresh token for the others.
        const r = await id.post(m.token_endpoint, {
            grant_type: 'refresh_token', refresh_token: saved.refreshToken, resource: await resourceOf()
        }, timeout());
        const code = r.body && r.body.error;
        if (!r.ok || !r.body || !r.body.access_token) {
            if (code === 'invalid_grant' || code === 'invalid_token' || code === 'unauthorized_client') {
                store.delete(key);
                access = null;
                lastError = 'The login has run out (' + code + ')';
                changed(true);
                throw required('expired');
            }
            throw new OAuthError('Refreshing the login failed: HTTP ' + r.status + (code ? ' (' + code + ')' : ''), code || 'http_' + r.status);
        }
        try {
            accept(r.body);
        } catch (e) {
            store.delete(key);
            access = null;
            lastError = e.message;
            changed(true);
            throw e;
        }
        keep(r.body, saved);
        changed();
        return access;
    }

    async function token() {
        if (access && access.expiresAt - EXPIRY_MARGIN_MS > now()) return access;
        if (!refreshing) refreshing = refresh().finally(() => { refreshing = null; });
        return refreshing;
    }

    async function headers() {
        return { Authorization: 'Bearer ' + (await token()).token };
    }

    // A 401: the access token is dropped, and the next headers() refreshes it.
    async function unauthorized(wwwAuthenticate, signal) {
        access = null;
        const ch = parseChallenge(wwwAuthenticate);
        if (ch.error === 'insufficient_scope') {
            throw new OAuthError('The MCP server wants scope "' + (ch.scope || '?') + '", which the login does not have', 'insufficient_scope');
        }
        if (ch.resource_metadata && (!resource || !resource.fromChallenge)) {
            const found = await discoverResource(fetchImpl, serverUrl, ch.resource_metadata, identity().issuer, signal);
            if (found) { found.fromChallenge = true; resource = found; }
        }
    }

    function cancel() {
        if (pending && pending.timer) clearT(pending.timer);
        pending = null;
    }

    function schedule(p) {
        p.timer = setT(() => { poll(p); }, p.interval);
    }

    async function poll(p) {
        if (pending !== p || closed) return;
        if (now() > p.expiresAt) {
            pending = null;
            lastError = 'The login code ran out before anyone logged in';
            changed(true);
            return;
        }
        let r;
        try {
            const id = identity();
            const m = await id.serverMetadata();
            r = await id.post(m.token_endpoint, { grant_type: DEVICE_GRANT, device_code: p.deviceCode, resource: await resourceOf() }, timeout());
        } catch {
            if (pending === p && !closed) schedule(p);   // the network, not the login: ask again
            return;
        }
        if (pending !== p || closed) return;
        const code = r.body && r.body.error;
        if (r.ok && r.body && r.body.access_token) {
            pending = null;
            try {
                accept(r.body);
                lastError = null;
                keep(r.body, null);
            } catch (e) {
                access = null;
                lastError = e.message;
            }
            changed(true);
            return;
        }
        if (code === 'authorization_pending') return schedule(p);
        if (code === 'slow_down') { p.interval += 5000; return schedule(p); }
        pending = null;
        lastError = code === 'access_denied' ? 'The login was declined'
            : code === 'expired_token' ? 'The login code ran out before anyone logged in'
                : 'The login failed: HTTP ' + r.status + (code ? ' (' + code + ')' : '');
        changed(true);
    }

    // A login code for the person: the one waiting, or a new one. Answers { url, code, expiresAt }.
    async function start() {
        if (pending && pending.expiresAt - 60000 > now()) return { url: pending.url, code: pending.code, expiresAt: pending.expiresAt };
        if (starting) return starting;
        starting = (async () => {
            cancel();
            const id = identity();
            const m = await id.serverMetadata();
            if (!m.device_authorization_endpoint) {
                throw new OAuthError('The authorization server ' + id.issuer + ' has no device authorization endpoint', 'no_device_flow');
            }
            const r = await id.post(m.device_authorization_endpoint, { scope, resource: await resourceOf() }, timeout());
            const b = r.body || {};
            if (!r.ok || !b.device_code || !b.user_code) {
                const detail = b.error_description ? ': ' + b.error_description : '';
                throw new OAuthError('The authorization server would not start a login: HTTP ' + r.status
                    + (b.error ? ' (' + b.error + ')' : '') + detail, b.error || 'http_' + r.status);
            }
            if (closed) throw new OAuthError('The node is stopping', 'closed');
            pending = {
                url: b.verification_uri_complete || b.verification_uri,
                code: b.user_code,
                expiresAt: now() + (Number(b.expires_in) > 0 ? Number(b.expires_in) : 900) * 1000,
                deviceCode: b.device_code,
                interval: Math.max(1, Number(b.interval) || 5) * 1000
            };
            lastError = null;
            schedule(pending);
            changed(true);
            return { url: pending.url, code: pending.code, expiresAt: pending.expiresAt };
        })().finally(() => { starting = null; });
        return starting;
    }

    function logout() {
        cancel();
        access = null;
        lastError = null;
        store.delete(key);
        changed(true);
    }

    function close() {
        closed = true;
        cancel();
    }

    lastState = status().state;

    return { headers, unauthorized, token, start, status, logout, close, describe: status };
}

// Whether the one asking is the person the login belongs to: the conversation's caller by name
// ("peggy" from iMessage) or by sub (MCP callers), or the caller's token.
function isPerson(ctx, person, sub) {
    if (!ctx) return false;
    const caller = ctx.caller === undefined || ctx.caller === null ? '' : String(ctx.caller);
    const claimSub = ctx.claims && ctx.claims.sub;
    return (!!caller && !!person && caller.toLowerCase() === String(person).toLowerCase())
        || (!!caller && !!sub && caller === sub)
        || (!!claimSub && !!sub && claimSub === sub);
}

// What the model reads when the tools are not there for want of a login.
function modelText(item) {
    if (item && item.url) {
        return 'Not available: ' + item.person + ' is not logged in to ' + item.label + '. A login link for '
            + item.person + ' is added at the end of your answer automatically: do not write a link or code '
            + 'yourself. Say in a sentence that a login is needed and what you could not do because of it.';
    }
    if (item && item.error) {
        return 'Not available: ' + item.person + ' is not logged in to ' + item.label
            + ', and a login could not be started (' + item.error + '). Say so.';
    }
    const who = item ? item.person : 'the person';
    return 'Not available: ' + who + ' has to log in to ' + (item ? item.label : 'this server') + ', and only '
        + who + ' can. Say so; there is no link to give.';
}

// The source as the agent sees it: a missing login becomes a login offer — a link when the one
// asking is the person, a note that the person has to log in otherwise — noted for the answer by
// correlation id (register), and a readable error for the model.
// o: { login, person, sub, label, key, register(correlationId, item) }
function loginSource(source, o) {
    async function offer(ctx) {
        const item = { key: o.key, label: o.label, person: o.person };
        if (isPerson(ctx, o.person, o.sub)) {
            try {
                Object.assign(item, await o.login.start());
            } catch (e) {
                item.error = e.message;
            }
        }
        if (ctx && ctx.correlationId) o.register(ctx.correlationId, item);
        return item;
    }
    return Object.assign({}, source, {
        list: async (signal, opts) => {
            try {
                return await source.list(signal, opts);
            } catch (e) {
                if (!e || e.code !== 'login_required') throw e;
                // Without a run (the node's own status) nobody is asked to log in.
                if (!opts || !opts.ctx) throw e;
                const err = new LoginRequired(modelText(await offer(opts.ctx)), e.reason);
                throw err;
            }
        },
        call: async (name, args, ctx, signal) => {
            try {
                return await source.call(name, args, ctx, signal);
            } catch (e) {
                if (!e || e.code !== 'login_required') throw e;
                return { isError: true, content: [{ type: 'text', text: modelText(await offer(ctx)) }] };
            }
        }
    });
}

module.exports = { createUserAuth, loginSource, isPerson, modelText, loginScope, LoginRequired, DEVICE_GRANT };
