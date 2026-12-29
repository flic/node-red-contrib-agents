'use strict';
// A Node-RED context (a node's, or the global one) with promises instead of callbacks.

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

module.exports = { contextStore };
