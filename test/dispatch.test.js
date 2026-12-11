'use strict';
const assert = require('node:assert');
const { routingTools, decide, joinedInput } = require('../lib/dispatch');

const call = (name, args) => ({ id: name, type: 'function', function: { name, arguments: JSON.stringify(args || {}) } });

describe('lib/dispatch', function () {
    const routes = [{ name: 'Docker', description: 'containers' }, { name: 'docker', description: 'same name, other case' }];

    it('gives clashing route names tools of their own', function () {
        const r = routingTools(routes, 'one');
        assert.deepStrictEqual(r.tools.map(t => t.function.name), ['transfer_to_docker', 'transfer_to_docker_2', 'other']);
        assert.deepStrictEqual([...r.transfers.values()].map(x => x.output), [1, 2]);
    });

    it('lets tasks win over a handoff when the model chooses, and ignores routes it does not offer', function () {
        const r = routingTools(routes, 'auto');
        const both = decide({ tool_calls: [call('transfer_to_docker'), call('delegate', { route: 'docker', task: 't' }),
            call('delegate', { route: 'Docker', task: 'u' })] }, r);
        assert.deepStrictEqual([both.kind, both.tasks.map(t => t.route.output)], ['delegate', [2, 1]]);
        assert.deepStrictEqual(decide({ content: 'hi', tool_calls: [call('delegate', { route: 'Nope', task: 't' })] }, r),
            { kind: 'other', reason: 'The model called no route this dispatcher offers.' });
        assert.strictEqual(decide({ tool_calls: [call('transfer_to_nope')] }, r).kind, 'other');
        // In "one" mode a delegate call is not a route.
        assert.strictEqual(decide({ tool_calls: [call('delegate', { route: 'Docker', task: 't' })] }, routingTools(routes, 'one')).kind, 'other');
    });

    it('makes a single task a handoff in auto, but not in many', function () {
        const one = decide({ tool_calls: [call('transfer_to_docker'), call('delegate', { route: 'docker', task: 't' })] }, routingTools(routes, 'auto'));
        assert.deepStrictEqual([one.kind, one.route.output, one.fromTask], ['handoff', 2, true]);
        const many = decide({ tool_calls: [call('delegate', { route: 'docker', task: 't' })] }, routingTools(routes, 'many'));
        assert.deepStrictEqual([many.kind, many.tasks.length], ['delegate', 1]);
    });

    it('always offers other, and sends there what names no route: no call, a text answer, or other itself', function () {
        const r = routingTools(routes, 'many', '  ');
        const other = r.tools.find(t => t.function.name === 'other').function;
        assert.match(other.description, /It handles: General questions/);
        assert.match(routingTools(routes, 'one', 'Small talk.').tools.at(-1).function.description, /It handles: Small talk\.$/);
        assert.deepStrictEqual(decide({ content: 'Four.' }, r), { kind: 'other', reason: 'The model chose no route.' });
        assert.deepStrictEqual(decide({ tool_calls: [call('other')] }, r), { kind: 'other' });
        // A route wins over other.
        assert.strictEqual(decide({ tool_calls: [call('other'), call('delegate', { route: 'Docker', task: 't' })] }, r).kind, 'delegate');
        // A route named "other" gets a tool of its own.
        assert.deepStrictEqual(routingTools([{ name: 'x', description: 'y' }], 'one').tools.map(t => t.function.name), ['transfer_to_x', 'other']);
    });

    it('writes the joined answers under each route\'s name', function () {
        assert.strictEqual(joinedInput('q?', { A: 'one', B: { n: 2 } }), 'The question: q?\n\nThe specialists answered:\n\n## A\none\n\n## B\n{"n":2}');
    });
});
