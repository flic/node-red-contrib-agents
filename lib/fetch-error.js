'use strict';
// Node's fetch says only "fetch failed" when no answer came at all. Why — a name that does not
// resolve, a refused connection, a certificate — is in e.cause, which a status line and a log
// never show. This puts the reason and the host name in the message: "fetch failed (EAI_AGAIN gw)",
// short enough for a node's status line (40 characters); the port is in the node's own URL.
//
// Shapes measured on Node 24 (2026-12-17): DNS and TLS give an Error with a code (EAI_AGAIN,
// ENOTFOUND, CERT_HAS_EXPIRED); a refused localhost gives an AggregateError with the code on it and
// an empty message; a port fetch refuses to use gives only a message ("bad port").

function describeFetchError(e, url) {
    if (!(e instanceof TypeError) || !e.cause) return e;
    const c = e.cause;
    const inner = Array.isArray(c.errors) ? c.errors[0] : null;
    const why = c.code || (inner && inner.code) || c.message || (inner && inner.message);
    if (!why) return e;
    let host = '';
    try { host = new URL(url).hostname; } catch { /* not a URL */ }
    const err = new Error(e.message + ' (' + why + (host ? ' ' + host : '') + ')', { cause: c });
    if (c.code) err.code = c.code;
    return err;
}

module.exports = { describeFetchError };
