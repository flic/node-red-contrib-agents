'use strict';

const assert = require('node:assert');
const { createSseParser } = require('../lib/sse');

function parse(chunks) {
    const events = [];
    const p = createSseParser(e => events.push(e));
    for (const c of chunks) p.push(c);
    p.end();
    return events;
}

describe('lib/sse', function () {
    it('dispatches at the blank line and joins data lines', function () {
        const ev = parse(['event: message\nid: 7\ndata: a\ndata: b\n\n']);
        assert.deepStrictEqual(ev, [{ event: 'message', data: 'a\nb', id: '7' }]);
    });

    it('handles chunks split anywhere, including inside \\r\\n', function () {
        const ev = parse(['da', 'ta: {"x"', ':1}\r', '\n\r', '\ndata: 2\n', '\n']);
        assert.deepStrictEqual(ev.map(e => e.data), ['{"x":1}', '2']);
    });

    it('skips comments and dispatches a final event without a trailing blank line', function () {
        const ev = parse([': keep-alive\n\ndata: last']);
        assert.deepStrictEqual(ev.map(e => e.data), ['last']);
    });
});
