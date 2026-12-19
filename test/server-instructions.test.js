'use strict';

const assert = require('node:assert');
const { modeOf, combine, fromServers, defaultDescription, MAX_CHARS } = require('../lib/server-instructions');

describe('lib/server-instructions', function () {
    it('reads an unknown or missing mode as in the prompt, as the protocol suggests', function () {
        assert.strictEqual(modeOf(undefined), 'prompt');
        assert.strictEqual(modeOf('weird'), 'prompt');
        assert.strictEqual(modeOf('off'), 'off');
        assert.strictEqual(modeOf('skill'), 'skill');
        assert.strictEqual(modeOf('prompt'), 'prompt');
    });

    it('turns served text into skills and knowledge blocks, skipping empty text and off', function () {
        const r = fromServers([
            { mode: 'skill', name: 'havp', description: '', text: '  Ask briefly.\n' },
            { mode: 'prompt', name: 'Schema', text: 'Owned by the caller.' },
            { mode: 'skill', name: 'empty', text: '   ' },
            { mode: 'off', name: 'x', text: 'never' },
            null
        ]);
        assert.deepStrictEqual(r.skills, [{ name: 'havp', description: defaultDescription('havp'), instructions: 'Ask briefly.' }]);
        assert.deepStrictEqual(r.knowledge, [{ name: 'Schema', text: 'Owned by the caller.' }]);
        assert.deepStrictEqual(r.warnings, []);
    });

    it('puts the node\'s own text after the server\'s, either may be missing', function () {
        assert.strictEqual(combine(' Served.\n', 'Own.'), 'Served.\n\nOwn.');
        assert.strictEqual(combine('', 'Own.'), 'Own.');
        assert.strictEqual(combine('Served.', '  '), 'Served.');
        assert.strictEqual(combine(undefined, undefined), '');
    });

    it('cuts a long text and says so', function () {
        const r = fromServers([{ mode: 'prompt', name: 'big', text: 'x'.repeat(MAX_CHARS + 5) }]);
        assert.strictEqual(r.knowledge[0].text.length, MAX_CHARS);
        assert.match(r.warnings[0], /big are 20005 characters/);
    });
});
