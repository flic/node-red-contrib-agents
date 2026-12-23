'use strict';
// Tool results that were cut (lib/tools capText), kept whole for the rest of the run, so the model can
// look in them with read_result instead of calling the tool again (0.27.0). In memory and per run only:
// a call approved in a later message starts with an empty store, and the model is told so.
//
// The search is for plain text and not a pattern: the text is a tool's, the search is the model's, and a
// pattern of its making could take the process with it.

const READ_TOOL = 'read_result';
const PART = 8000;          // characters a read gives when the model does not say
const MAX_PART = 20000;
const BEFORE = 200;         // characters shown around a match
const AFTER = 600;

const READ_DEFINITION = {
    type: 'function',
    function: {
        name: READ_TOOL,
        description: 'Read more of a tool result that was cut and saved. Give find to get the places that hold a '
            + 'text (a name, an id, "error"), or offset to read on from a position.',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: 'The saved result, as named where it was cut (r1)' },
                find: { type: 'string', description: 'Text to look for, upper or lower case alike; not a pattern' },
                offset: { type: 'integer', minimum: 0, description: 'Where to start reading, in characters' },
                limit: { type: 'integer', minimum: 1, maximum: MAX_PART, description: 'Characters to read (default ' + PART + ')' }
            },
            required: ['id']
        }
    }
};

const whole = (v, dflt) => (Number.isFinite(Number(v)) && v !== '' && v !== null ? Math.max(0, Math.floor(Number(v))) : dflt);

// The places a text holds the search, as [from, to] with neighbours that meet joined.
function places(text, find) {
    // Lower case can change a text's length (İ), which would shift every position after it; then the
    // search is by exact case.
    const low = text.toLowerCase();
    const same = low.length === text.length;
    const hay = same ? low : text;
    const needle = same ? find.toLowerCase() : find;
    const out = [];
    let count = 0;
    for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) {
        count++;
        const from = Math.max(0, i - BEFORE);
        const to = Math.min(text.length, i + needle.length + AFTER);
        const prev = out[out.length - 1];
        if (prev && from <= prev.to) { prev.to = to; prev.hits++; } else out.push({ from, to, hits: 1 });
    }
    return { count, out };
}

function createResultStore() {
    const saved = new Map();
    return {
        // open: whether the text comes from the open world, which goes for every part of it.
        add(text, open) {
            const id = 'r' + (saved.size + 1);
            saved.set(id, { text, open: !!open });
            return id;
        },
        // args as the model gave them. Answers { text, open, isError? }.
        read(args) {
            const a = args || {};
            const entry = saved.get(String(a.id || ''));
            if (!entry) {
                return { isError: true, open: false, text: 'No saved result "' + String(a.id || '') + '"'
                    + (saved.size ? '; there is ' + [...saved.keys()].join(', ') + '.' : '. Call the tool again.') };
            }
            const { text, open } = entry;
            const find = typeof a.find === 'string' ? a.find : '';
            if (find) {
                const { count, out } = places(text, find);
                if (!count) return { open, text: 'No match for "' + find.slice(0, 200) + '" in the ' + text.length + ' characters of ' + a.id + '.' };
                const parts = [];
                let used = 0;
                let hits = 0;
                for (const p of out) {
                    const room = PART - used;
                    if (room <= 0) break;
                    const piece = text.slice(p.from, Math.min(p.to, p.from + room));
                    parts.push('[at ' + p.from + ']\n' + piece);
                    used += piece.length;
                    // A place cut short may hold fewer than all its matches; it counts as shown up to the cut.
                    hits += p.from + piece.length >= p.to ? p.hits : places(piece, find).count;
                }
                const head = count + ' match' + (count === 1 ? '' : 'es') + (hits < count ? ', the first ' + hits + ' shown' : '') + ':';
                return { open, text: head + '\n' + parts.join('\n…\n') };
            }
            const from = whole(a.offset, 0);
            if (from >= text.length) return { open, text: a.id + ' has only ' + text.length + ' characters.' };
            const to = Math.min(text.length, from + Math.min(MAX_PART, whole(a.limit, PART) || PART));
            return { open, text: text.slice(from, to) + '\n[Characters ' + from + '–' + to + ' of ' + text.length
                + (to < text.length ? '. The next part: offset ' + to + '.]' : ', the end.]') };
        }
    };
}

module.exports = { createResultStore, READ_TOOL, READ_DEFINITION };
