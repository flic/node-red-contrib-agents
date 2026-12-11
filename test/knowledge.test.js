'use strict';

const assert = require('node:assert');
const { readKnowledge, collectKnowledge, knowledgePrompt } = require('../lib/knowledge');

describe('knowledge', function () {
    it('reads a string as it is, anything else as JSON, and nothing as empty', function () {
        assert.deepStrictEqual(readKnowledge('  text \n', 100), { text: 'text', chars: 4, empty: false, truncated: false });
        assert.strictEqual(readKnowledge({ a: 1 }, 100).text, '{\n  "a": 1\n}');
        for (const v of [undefined, null, '', '   ']) assert.strictEqual(readKnowledge(v, 100).empty, true);
    });

    it('cuts text over the limit and says how long it was', function () {
        assert.deepStrictEqual(readKnowledge('abcdef', 4), { text: 'abcd', chars: 6, empty: false, truncated: true });
    });

    it('keeps the first of two with the same name, leaves empty ones out and passes warnings on', function () {
        const { blocks, warnings } = collectKnowledge([
            { name: 'A', text: 'one' },
            { name: 'B', text: '', warning: 'B is empty' },
            { name: 'A', text: 'two' },
            null
        ]);
        assert.deepStrictEqual(blocks.map(b => b.text), ['one']);
        assert.deepStrictEqual(warnings, ['B is empty', 'Two knowledge nodes are named "A"; the agent gets the first one']);
        assert.strictEqual(knowledgePrompt(blocks), '\n\n## A\n\none');
        assert.strictEqual(knowledgePrompt([]), '');
    });
});
