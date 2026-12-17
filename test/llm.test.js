'use strict';

const assert = require('node:assert');
const { createChatClient } = require('../lib/llm');
const { fakeFetch, json } = require('./helpers');

const answer = content => json({ id: 'c1', choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } });

describe('lib/llm', function () {
    it('posts to /chat/completions with the key, model, tools and caller', async function () {
        const fetch = fakeFetch(() => answer('hi'));
        const client = createChatClient({ baseUrl: 'http://gw/v1/', apiKey: 'k', model: 'm', temperature: '0.2', fetch });
        const r = await client.chat({ messages: [{ role: 'user', content: 'q' }],
            tools: [{ type: 'function', function: { name: 't' } }], user: 'sub-1', metadata: { agent: 'a' } });
        assert.strictEqual(r.message.content, 'hi');
        assert.strictEqual(r.usage.total_tokens, 12);
        const c = fetch.calls[0];
        assert.strictEqual(c.url, 'http://gw/v1/chat/completions');
        assert.strictEqual(c.headers.Authorization, 'Bearer k');
        assert.strictEqual(c.body.model, 'm');
        assert.strictEqual(c.body.temperature, 0.2);
        assert.strictEqual(c.body.tool_choice, 'auto');
        assert.strictEqual(c.body.user, 'sub-1');
        // metadata is opt-in
        assert.strictEqual(c.body.metadata, undefined);
    });

    it('sends metadata when switched on and leaves tools out when there are none', async function () {
        const fetch = fakeFetch(() => answer('hi'));
        const client = createChatClient({ baseUrl: 'http://gw/v1', model: 'm', sendMetadata: true, fetch });
        await client.chat({ messages: [], tools: [], metadata: { agent: 'a' } });
        assert.deepStrictEqual(fetch.calls[0].body.metadata,
            { spend_logs_metadata: { agent: 'a' }, tags: ['agent:a'] });
        assert.strictEqual(fetch.calls[0].body.tools, undefined);
        assert.strictEqual(fetch.calls[0].headers.Authorization, undefined);
    });

    it('retries 429 and 5xx, honouring Retry-After', async function () {
        const waits = [];
        const fetch = fakeFetch((c, n) => n === 1 ? new Response('slow down', { status: 429, headers: { 'retry-after': '2' } })
            : n === 2 ? new Response('oops', { status: 503 }) : answer('done'));
        const client = createChatClient({ baseUrl: 'http://gw/v1', model: 'm', fetch, retryBaseMs: 100,
            sleep: ms => { waits.push(ms); return Promise.resolve(); } });
        const r = await client.chat({ messages: [] });
        assert.strictEqual(r.message.content, 'done');
        assert.deepStrictEqual(waits, [2000, 200]);
    });

    it('does not retry a 400 and names the endpoint\'s own message', async function () {
        const fetch = fakeFetch(() => json({ error: { message: 'context too long' } }, { status: 400 }));
        const client = createChatClient({ baseUrl: 'http://gw/v1', model: 'm', fetch, sleep: () => Promise.resolve() });
        await assert.rejects(client.chat({ messages: [] }), e => e.status === 400 && /context too long/.test(e.message));
        assert.strictEqual(fetch.calls.length, 1);
    });

    it('retries a failed fetch and then says why it failed', async function () {
        const cause = Object.assign(new Error('getaddrinfo EAI_AGAIN gw'), { code: 'EAI_AGAIN' });
        const fetch = fakeFetch(() => { throw new TypeError('fetch failed', { cause }); });
        const client = createChatClient({ baseUrl: 'http://gw:4000/v1', model: 'm', fetch, retries: 2,
            sleep: () => Promise.resolve() });
        await assert.rejects(client.chat({ messages: [] }), { message: 'fetch failed (EAI_AGAIN gw)', code: 'EAI_AGAIN' });
        assert.strictEqual(fetch.calls.length, 3);
    });
});
