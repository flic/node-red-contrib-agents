'use strict';
// Where the conversations are kept (0.35.0): one SQLite database in Node-RED's userDir, shared by the
// Conversation nodes, with the SQLite that is built into Node. Before, they were in global context, where
// they hid the flows' own variables and every turn wrote the whole file again.
//
// One row per key, the value as JSON: the promise store lib/memory.js and lib/conversation.js ask for.
// The file is readable by Node-RED's user only: it holds what people have written.

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const FILE = '.ftb-agents-conversations.db';
const VERSION = 1;
const SCHEMA = `
    CREATE TABLE entry (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
    PRAGMA user_version = ${VERSION};`;

function openDb(file) {
    fs.closeSync(fs.openSync(file, 'a', 0o600));        // SQLite's side files get the same rights
    const db = new DatabaseSync(file);
    try {
        db.exec('PRAGMA busy_timeout = 500; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
        const { user_version: version } = db.prepare('PRAGMA user_version').get();
        if (version === 0) db.exec('BEGIN IMMEDIATE;' + SCHEMA + 'COMMIT;');
        else if (version !== VERSION) throw new Error('it was made by another version of this package (' + version + ')');
        return {
            db,
            get: db.prepare('SELECT value FROM entry WHERE key = ?'),
            set: db.prepare('INSERT INTO entry (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value'),
            add: db.prepare('INSERT INTO entry (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING'),
            delete: db.prepare('DELETE FROM entry WHERE key = ?'),
            keys: db.prepare('SELECT key FROM entry')
        };
    } catch (e) {
        db.close();
        throw e;
    }
}

const open = new Map();     // file → { sql, users }: one connection however many nodes use it

// The store of one node; close() when the node closes. The database is opened by the first use, and tried
// again by the next one when it could not be, so a passing fault needs no restart.
function createConversationStore(dir) {
    const file = path.join(dir, FILE);
    let mine = null;
    let closed = false;
    const sql = () => {
        if (closed) throw new Error('The conversation node has closed');
        if (mine) return mine.sql;
        let shared = open.get(file);
        if (!shared) {
            try { shared = { sql: openDb(file), users: 0 }; }
            catch (e) { throw new Error('The conversations in ' + file + ' cannot be opened: ' + e.message); }
            open.set(file, shared);
        }
        shared.users++;
        mine = shared;
        return mine.sql;
    };
    return {
        file,
        get: async key => {
            const row = sql().get.get(key);
            return row ? JSON.parse(row.value) : undefined;
        },
        // undefined removes the key, as in Node-RED's context.
        set: async (key, value) => {
            if (value === undefined) sql().delete.run(key);
            else sql().set.run(key, JSON.stringify(value));
        },
        // Only when the key is not there.
        add: async (key, value) => { sql().add.run(key, JSON.stringify(value)); },
        keys: async () => sql().keys.all().map(r => r.key),
        close() {
            closed = true;
            if (!mine) return;
            if (--mine.users === 0) {
                open.delete(file);
                mine.sql.db.close();
            }
            mine = null;
        }
    };
}

// The conversations a version before 0.35.0 left in global context: taken over once, and removed there.
// Each is written before it is removed, so a stop halfway loses none.
async function takeOver(context, store, prefixes) {
    let taken = 0;
    for (const key of await context.keys()) {
        if (!prefixes.some(p => key.startsWith(p))) continue;
        const value = await context.get(key);
        if (value !== undefined && value !== null) {
            await store.add(key, value);
            taken++;
        }
        await context.set(key, undefined);
    }
    return taken;
}

module.exports = { createConversationStore, takeOver, FILE };
