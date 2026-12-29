'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createConversationStore, takeOver, FILE } = require('../lib/conversation-store');

describe('lib/conversation-store', function () {
    let dir;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ftb-conv-')); });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('keeps values over a restart, removes them with undefined, and is readable by its user only', async function () {
        const a = createConversationStore(dir);
        await a.set('k', { text: 'å 👍', n: [1] });
        await a.set('gone', 1);
        await a.set('gone', undefined);
        for (const f of fs.readdirSync(dir)) assert.strictEqual(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600, f);
        a.close();
        const b = createConversationStore(dir);
        assert.deepStrictEqual(await b.get('k'), { text: 'å 👍', n: [1] });
        assert.strictEqual(await b.get('gone'), undefined);
        assert.deepStrictEqual(await b.keys(), ['k']);
        b.close();
    });

    it('is shared by several nodes: one that closes does not close it for the others', async function () {
        const a = createConversationStore(dir), b = createConversationStore(dir);
        await a.set('k', 1);
        assert.strictEqual(await b.get('k'), 1);
        a.close();
        await assert.rejects(a.get('k'), /has closed/);
        await b.set('k', 2);
        assert.strictEqual(await b.get('k'), 2);
        b.close();
        assert.deepStrictEqual(fs.readdirSync(dir), [FILE]);     // closed: no side files left
    });

    it('refuses a database of another version, and opens it when it is gone', async function () {
        const file = path.join(dir, FILE);
        const db = new DatabaseSync(file);
        db.exec('PRAGMA user_version = 9');
        db.close();
        const a = createConversationStore(dir);
        await assert.rejects(a.get('k'), /cannot be opened: it was made by another version/);
        fs.rmSync(file);
        await a.set('k', 1);
        assert.strictEqual(await a.get('k'), 1);
        a.close();
    });

    it('takes over from a context: only its own keys, never over what is there, removed only when written', async function () {
        const data = new Map([['p:a', 1], ['p:b', 2], ['other', 3]]);
        const context = { keys: async () => [...data.keys()], get: async k => data.get(k),
            set: async (k, v) => { if (v === undefined) data.delete(k); else data.set(k, v); } };
        const s = createConversationStore(dir);
        await s.set('p:b', 'newer');
        await assert.rejects(takeOver(context, { add: async () => { throw new Error('full'); } }, ['p:']), /full/);
        assert.strictEqual(data.size, 3);
        assert.strictEqual(await takeOver(context, s, ['p:']), 2);
        assert.deepStrictEqual([await s.get('p:a'), await s.get('p:b'), [...data.keys()]], [1, 'newer', ['other']]);
        s.close();
    });
});
