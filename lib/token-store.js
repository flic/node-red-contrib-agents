'use strict';
// Where a person's login lives between restarts: one encrypted file in Node-RED's userDir, beside
// flows_cred.json. Node-RED's own credentials will not do: RED.nodes.addCredentials only marks the
// cache as changed, and it is written at the next deploy (measured 2026-12-13) — a refresh token
// that rotates while the flows run would be lost at the next restart.
//
// AES-256-GCM with a key derived from Node-RED's credentialSecret, as flows_cred.json is. Without one
// (Node-RED then keeps a generated key in .config.runtime.json, out of a node's reach) a key file of
// its own is made beside the tokens, readable by Node-RED's user only. Each write goes to a temporary
// file that is then renamed, so a crash leaves the old file or the new one, never half of one.
//
// The values are { refreshToken, sub, name, scope, savedAt } per key; nothing here is ever logged.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const FILE = '.ftb-agents-tokens.json';
const KEY_FILE = '.ftb-agents-tokens.key';

function keyFrom(secret) {
    return crypto.createHash('sha256').update('node-red-contrib-agents:tokens:' + secret).digest();
}

function encrypt(key, data) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
    return { v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: enc.toString('base64') };
}

function decrypt(key, box) {
    if (!box || box.v !== 1) throw new Error('unknown format');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
    const text = Buffer.concat([decipher.update(Buffer.from(box.data, 'base64')), decipher.final()]).toString('utf8');
    return JSON.parse(text);
}

function writeAtomic(file, text) {
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
}

// opts: { dir, secret?, log? }. Answers { keys(), get(key), set(key, value), delete(key), file }.
function createTokenStore(opts) {
    const dir = opts.dir;
    const file = path.join(dir, FILE);
    const log = opts.log || { warn() {} };
    let key = null;
    let data = null;

    function theKey() {
        if (key) return key;
        if (typeof opts.secret === 'string' && opts.secret) {
            key = keyFrom(opts.secret);
            return key;
        }
        const kf = path.join(dir, KEY_FILE);
        let secret;
        try {
            secret = fs.readFileSync(kf, 'utf8').trim();
        } catch {
            secret = crypto.randomBytes(32).toString('base64');
            writeAtomic(kf, secret + '\n');
        }
        key = keyFrom(secret);
        return key;
    }

    function load() {
        if (data) return data;
        let text = null;
        try { text = fs.readFileSync(file, 'utf8'); } catch { /* no logins yet */ }
        data = {};
        if (text) {
            try {
                data = decrypt(theKey(), JSON.parse(text)) || {};
            } catch (e) {
                // A changed credentialSecret: the logins cannot be read and are made again.
                log.warn('The saved logins in ' + file + ' cannot be read (' + e.message + '); they have to be made again.');
                data = {};
            }
        }
        return data;
    }

    function save() {
        writeAtomic(file, JSON.stringify(encrypt(theKey(), data)));
    }

    return {
        file,
        keys: () => Object.keys(load()),
        get: k => {
            const v = load()[k];
            return v ? Object.assign({}, v) : null;
        },
        set: (k, value) => {
            load()[k] = Object.assign({}, value, { savedAt: Date.now() });
            save();
        },
        delete: k => {
            const d = load();
            if (!(k in d)) return;
            delete d[k];
            save();
        }
    };
}

// The same store in memory, for tests.
function memoryStore() {
    const m = new Map();
    return {
        keys: () => [...m.keys()],
        get: k => (m.has(k) ? Object.assign({}, m.get(k)) : null),
        set: (k, v) => { m.set(k, Object.assign({}, v)); },
        delete: k => { m.delete(k); },
        raw: m
    };
}

module.exports = { createTokenStore, memoryStore, FILE };
