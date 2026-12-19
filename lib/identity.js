'use strict';
// Who asks, as one name: the model endpoint's `user`, {{user}} in the instructions and the caller a
// local tool is told about. The conversation's caller when there is one (Conversation's *Caller*,
// e.g. msg.spectrum.person from iMessage or msg.jwtClaims.preferred_username from MCP), otherwise
// the token's preferred_username, otherwise its sub. Nothing is looked up or translated: a flow
// that wants another name sets the caller.

const ANONYMOUS = 'anonymous';

function whoAsks(caller, claims) {
    const c = caller === undefined || caller === null || typeof caller === 'object' ? '' : String(caller).trim();
    if (c && c !== ANONYMOUS) return c;
    if (claims && typeof claims === 'object') {
        if (typeof claims.preferred_username === 'string' && claims.preferred_username.trim()) return claims.preferred_username.trim();
        if (claims.sub !== undefined && claims.sub !== null && String(claims.sub)) return String(claims.sub);
    }
    return undefined;
}

module.exports = { whoAsks, ANONYMOUS };
