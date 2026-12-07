'use strict';

const assert = require('node:assert');
const { render, buildSystemPrompt } = require('../lib/template');

describe('lib/template', function () {
    it('fills known placeholders and leaves unknown ones as written', function () {
        assert.strictEqual(render('Hi {{user}}, {{ nope }}', { user: 'alice' }), 'Hi alice, {{ nope }}');
        assert.strictEqual(render('{{context}}', { context: { a: 1 } }), '{\n  "a": 1\n}');
    });

    it('states the time in the given zone first, unless switched off', function () {
        const date = new Date('2026-12-07T13:05:00Z');
        const p = buildSystemPrompt('Today is {{date}} ({{weekday}}).', { date, timeZone: 'Europe/Stockholm' });
        assert.strictEqual(p, 'Current time: Monday 2026-12-07 14:05 (Europe/Stockholm).\n\nToday is 2026-12-07 (Monday).');
        assert.strictEqual(buildSystemPrompt('x {{time}}', { date, timeZone: 'UTC', prefixTime: false }), 'x 13:05');
    });
});
