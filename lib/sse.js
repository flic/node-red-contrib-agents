'use strict';
// A Server-Sent Events parser, as much of the WHATWG event-stream format as an MCP server uses:
// `data:` lines (joined with \n), `event:` and `id:`, comments, and both line endings. Fed text in
// whatever chunks the network delivers; an event is dispatched at the blank line that ends it.

function createSseParser(onEvent) {
    let buffer = '';
    let data = [];
    let event = '';
    let id = '';

    function dispatch() {
        if (data.length) onEvent({ event: event || 'message', data: data.join('\n'), id });
        data = []; event = '';
    }

    function line(text) {
        if (text === '') return dispatch();
        if (text.startsWith(':')) return;                       // comment / keep-alive
        const colon = text.indexOf(':');
        const field = colon === -1 ? text : text.slice(0, colon);
        let value = colon === -1 ? '' : text.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'data') data.push(value);
        else if (field === 'event') event = value;
        else if (field === 'id') id = value;
        // retry and unknown fields are ignored
    }

    return {
        push(chunk) {
            buffer += chunk;
            let nl;
            while ((nl = buffer.search(/\r\n|\r|\n/)) !== -1) {
                // A \r at the very end may be the first half of a \r\n split across chunks.
                if (buffer[nl] === '\r' && nl === buffer.length - 1) break;
                const crlf = buffer[nl] === '\r' && buffer[nl + 1] === '\n';
                line(buffer.slice(0, nl));
                buffer = buffer.slice(nl + (crlf ? 2 : 1));
            }
        },
        end() {
            if (buffer) { line(buffer); buffer = ''; }
            dispatch();
        }
    };
}

module.exports = { createSseParser };
