'use strict';
const assert = require('assert');
const { EventEmitter } = require('events');
const yaml = require('js-yaml');
const { read, compose, nameOf } = require('../resources/skill-text');

function make(config, configs = []) {
    const events = new EventEmitter();
    let ctor;
    const errors = [];
    require('../nodes/agent-skill')({ events, nodes: { eachNode: cb => configs.forEach(cb), createNode(n, c) {
        n.id = c.id;
        n.status = s => { n._status = s; };
        n.error = e => errors.push(e);
    }, registerType: (t, f) => { ctor = f; } } });
    const n = new EventEmitter();
    ctor.call(n, { id: 's', ...config });
    return { n, errors, events, skill: () => { const s = n.agentSkill({ agent: 'Bob' }); if (!s) return s; const { onLoad, ...rest } = s; assert.strictEqual(typeof onLoad, 'function'); return rest; } };
}

describe('ftb-agent-skill', function () {
    it('takes name, description and instructions from a whole SKILL.md, with CRLF, a BOM and other fields', function () {
        const a = make({ name: 'old-name', skill: '\uFEFF---\r\nname: logs\r\ndescription: "Logs: someone asks."\r\nlicense: MIT\r\n---\r\n\r\n# Steps\r\n\r\n---\r\n1. Tail.\r\n' });
        assert.deepStrictEqual(a.skill(), { name: 'logs', description: 'Logs: someone asks.', instructions: '# Steps\n\n---\n1. Tail.' });
        assert.deepStrictEqual(a.errors, []);
    });

    it('is left out, with an error and a red status, when the text cannot be used', function () {
        for (const [skill, why] of [['', /frontmatter/], ['# Steps', /frontmatter/], ['---\nname: \ndescription: \n---\n\nx', /name must be/],
            ['---\nname: Månad\ndescription: d\n---\nx', /name must be/], ['---\nname: a\n---\nx', /description is needed/],
            ['---\nname: a\ndescription: b: c\n---\nx', /not valid YAML/], ['---\nname: a\ndescription: d\n---\n', /no text/]]) {
            const a = make({ skill });
            assert.strictEqual(a.skill(), null);
            assert.match(a.errors[0], why);
            assert.strictEqual(a.n._status.fill, 'red');
        }
    });

    it('is grey when no agent has chosen it, and has no status when one has', function () {
        const agent = { id: 'bob', type: 'ftb-agent', tools: [] };
        const a = make({ skill: '---\nname: a\ndescription: d\n---\nx' }, [agent]);
        a.events.emit('flows:started');
        assert.deepStrictEqual(a.n._status, { fill: 'grey', shape: 'ring', text: 'used by no agent' });
        agent.tools = ['s'];
        a.events.emit('flows:started');
        assert.deepStrictEqual(a.n._status, {});
        a.n.emit('close');
        assert.strictEqual(a.events.listenerCount('flows:started'), 0);
        const bad = make({ skill: '' });
        bad.events.emit('flows:started');
        assert.strictEqual(bad.n._status.fill, 'red');
    });

    it('uses the three fields of a node saved before 0.33.0 as they are', function () {
        const old = { name: 'Månadsrapport', description: 'Tid: förra månaden.', instructions: 'Steg 1.' };
        assert.deepStrictEqual(make(old).skill(), old);
        assert.match(make({ name: 'a' }).errors[0], /no description/);
    });

    it('makes a SKILL.md of the three fields that reads back the same', function () {
        for (const description of ['Plain words.', 'Tid: "x", #1', 'two\nlines', '- dash', 'true', '1', "it's"]) {
            const r = read(compose({ name: 'a-1', description, instructions: '# A\n\n---\n\nb ' }, yaml), yaml);
            assert.strictEqual(r.frontmatter.description, description);
            assert.strictEqual(r.body, '# A\n\n---\n\nb');
        }
        assert.match(compose({ name: 'a', description: 'Plain words.', instructions: 'x' }, yaml), /\ndescription: Plain words\.\n/);
    });

    it('finds the name also when the rest is wrong, and only in the frontmatter', function () {
        assert.strictEqual(nameOf('---\r\nname: logs \r\n---\r\nx'), 'logs');
        assert.strictEqual(nameOf('---\nname: "logs"\ndescription: a: b\n---\n'), 'logs');
        assert.strictEqual(nameOf('---\ndescription: x\n---\nname: not-this'), '');
        assert.strictEqual(nameOf('name: x'), '');
    });
});
