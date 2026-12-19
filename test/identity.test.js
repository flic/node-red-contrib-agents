'use strict';
const assert = require('node:assert');
const { whoAsks } = require('../lib/identity');

describe('whoAsks', function () {
    it('prefers the conversation caller, then preferred_username, then sub', function () {
        assert.strictEqual(whoAsks('peggy', { sub: 's', preferred_username: 'fredrik' }), 'peggy');
        assert.strictEqual(whoAsks(undefined, { sub: 's', preferred_username: 'fredrik' }), 'fredrik');
        assert.strictEqual(whoAsks('anonymous', { sub: 's' }), 's');
        assert.strictEqual(whoAsks('', { sub: 's', preferred_username: ' ' }), 's');
        assert.strictEqual(whoAsks(undefined, null), undefined);
        assert.strictEqual(whoAsks({ a: 1 }, null), undefined);
    });
});
