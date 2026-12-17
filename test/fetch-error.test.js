'use strict';

const assert = require('node:assert');
const { describeFetchError } = require('../lib/fetch-error');

// The shapes Node 24's fetch throws, as measured.
function failed(cause) { return new TypeError('fetch failed', { cause }); }
function coded(code, message, extra) { return Object.assign(new Error(message), { code }, extra); }

describe('lib/fetch-error', function () {
    it('names a DNS failure and the host', function () {
        const e = describeFetchError(failed(coded('EAI_AGAIN', 'getaddrinfo EAI_AGAIN chat-litellm',
            { hostname: 'chat-litellm' })), 'http://chat-litellm:4000/v1/chat/completions');
        assert.strictEqual(e.message, 'fetch failed (EAI_AGAIN chat-litellm)');
        assert.strictEqual(e.code, 'EAI_AGAIN');
        assert.strictEqual(e.cause.hostname, 'chat-litellm');
    });

    it('takes the code of an AggregateError, whose message is empty', function () {
        const agg = Object.assign(new AggregateError([
            coded('ECONNREFUSED', 'connect ECONNREFUSED ::1:4999'),
            coded('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:4999')
        ], ''), { code: 'ECONNREFUSED' });
        assert.strictEqual(describeFetchError(failed(agg), 'http://localhost:4999/mcp').message,
            'fetch failed (ECONNREFUSED localhost)');
        delete agg.code;
        assert.strictEqual(describeFetchError(failed(agg), 'http://localhost:4999/mcp').message,
            'fetch failed (ECONNREFUSED localhost)');
    });

    it('falls back to the cause\'s message when it has no code', function () {
        const e = describeFetchError(failed(new Error('bad port')), 'http://s:1/');
        assert.strictEqual(e.message, 'fetch failed (bad port s)');
        assert.strictEqual(e.code, undefined);
    });

    it('leaves other errors alone', function () {
        const abort = new DOMException('The operation was aborted', 'AbortError');
        assert.strictEqual(describeFetchError(abort, 'http://s/'), abort);
        const plain = new TypeError('fetch failed');
        assert.strictEqual(describeFetchError(plain, 'http://s/'), plain);
        const other = new Error('x', { cause: new Error('y') });
        assert.strictEqual(describeFetchError(other, 'http://s/'), other);
    });

    it('does without a host when the URL does not parse', function () {
        assert.strictEqual(describeFetchError(failed(coded('ENOTFOUND', 'x')), 'not a url').message,
            'fetch failed (ENOTFOUND)');
    });
});
