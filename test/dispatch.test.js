'use strict';
const assert = require('node:assert');
const { routingTools, decide, joinedInput } = require('../lib/dispatch');

const call = (name, args) => ({ id: name, type: 'function', function: { name, arguments: JSON.stringify(args || {}) } });

describe('lib/dispatch', function () {
    const routes = [{ name: 'Docker', description: 'containers' }, { name: 'docker', description: 'same name, other case' }];

    it('gives clashing route names tools of their own', function () {
        const r = routingTools(routes, 'one');
        assert.deepStrictEqual(r.tools.map(t => t.function.name), ['transfer_to_docker', 'transfer_to_docker_2']);
        assert.deepStrictEqual([...r.transfers.values()].map(x => x.output), [1, 2]);
    });

    it('lets tasks win over a handoff when the model chooses, and ignores routes it does not offer', function () {
        const r = routingTools(routes, 'auto');
        const both = decide({ tool_calls: [call('transfer_to_docker'), call('delegate', { route: 'docker', task: 't' }),
            call('delegate', { route: 'Docker', task: 'u' })] }, r);
        assert.deepStrictEqual([both.kind, both.tasks.map(t => t.route.output)], ['delegate', [2, 1]]);
        assert.deepStrictEqual(decide({ content: 'hi', tool_calls: [call('delegate', { route: 'Nope', task: 't' })] }, r),
            { kind: 'answer', text: 'hi' });
        assert.strictEqual(decide({ tool_calls: [call('transfer_to_nope')] }, r).kind, 'refused');
        // In "one" mode a delegate call is not a route.
        assert.strictEqual(decide({ tool_calls: [call('delegate', { route: 'Docker', task: 't' })] }, routingTools(routes, 'one')).kind, 'refused');
    });

    it('makes a single task a handoff in auto, but not in many', function () {
        const one = decide({ tool_calls: [call('transfer_to_docker'), call('delegate', { route: 'docker', task: 't' })] }, routingTools(routes, 'auto'));
        assert.deepStrictEqual([one.kind, one.route.output, one.fromTask], ['handoff', 2, true]);
        const many = decide({ tool_calls: [call('delegate', { route: 'docker', task: 't' })] }, routingTools(routes, 'many'));
        assert.deepStrictEqual([many.kind, many.tasks.length], ['delegate', 1]);
    });

    it('writes the joined answers under each route\'s name', function () {
        assert.strictEqual(joinedInput('q?', { A: 'one', B: { n: 2 } }), 'The question: q?\n\nThe specialists answered:\n\n## A\none\n\n## B\n{"n":2}');
    });
});
