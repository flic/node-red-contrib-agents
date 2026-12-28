'use strict';
// Same reasoning as in node-red-contrib-mcp-server: `no-undef` is the rule that matters, because an
// identifier referenced but never declared passes `node --check` and throws only when Node-RED runs
// it — and a config node that throws while constructing takes every node using it down with it.

const globals = require('globals');

const rules = {
    'no-undef': 'error',
    'no-unused-vars': ['warn', { args: 'none' }]
};

module.exports = [
    {
        files: ['nodes/**/*.js', 'lib/**/*.js'],
        languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs', globals: globals.node },
        rules
    },
    {
        // UMD: the same file is loaded by the browser in the editor and by require here.
        files: ['resources/**/*.js'],
        languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs', globals: { ...globals.node, self: 'readonly' } },
        rules
    },
    {
        files: ['test/**/*.js'],
        languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs', globals: { ...globals.node, ...globals.mocha } },
        rules
    }
];
