'use strict';
// A Node-RED context (a node's, or the global one) as the promise store lib/memory.js keeps
// sessions in.

function contextStore(ctx, storeName) {
    const store = storeName || undefined;
    return {
        get: key => new Promise((resolve, reject) =>
            ctx.get(key, store, (err, v) => err ? reject(err) : resolve(v))),
        set: (key, value) => new Promise((resolve, reject) =>
            ctx.set(key, value, store, err => err ? reject(err) : resolve())),
        keys: () => new Promise((resolve, reject) =>
            ctx.keys(store, (err, k) => err ? reject(err) : resolve(k || [])))
    };
}

// The conversation every agent and dispatcher with memory "shared" reads and writes: in global
// context, so it does not matter which of them answered the last turn.
const SHARED_PREFIX = 'ftb-agents:conversation:';

module.exports = { contextStore, SHARED_PREFIX };
