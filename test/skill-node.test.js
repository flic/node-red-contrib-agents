'use strict';
const assert = require('assert');
const { EventEmitter } = require('events');
const yaml = require('js-yaml');
const { read, compose, nameOf } = require('../resources/skill-text');

function make(config, configs = [], data = {}) {
    const events = new EventEmitter();
    let ctor;
    const errors = [];
    const warnings = [];
    const util = {
        getMessageProperty: (msg, p) => p.split('.').reduce((o, k) => o[k], msg),
        evaluateNodeProperty: (key, type, node, msg, cb) => (data.broken ? cb(new Error('disk gone')) : cb(null, data[type + '.' + key]))
    };
    require('../nodes/agent-skill')({ util, events, nodes: { eachNode: cb => configs.forEach(cb), createNode(n, c) {
        n.id = c.id;
        n.status = s => { n._status = s; };
        n.error = e => errors.push(e);
        n.warn = w => warnings.push(w);
        n.context = () => ({
            get: (k, store, cb) => (data.broken ? cb(new Error('disk gone')) : cb(null, data[store + '.' + k])),
            set: (k, v, store, cb) => { data[store + '.' + k] = v; cb(null); }
        });
    }, registerType: (t, f) => { ctor = f; } } });
    const n = new EventEmitter();
    ctor.call(n, { id: 's', ...config });
    const send = msg => new Promise((resolve, reject) => n.emit('input', msg, () => {}, e => (e ? reject(e) : resolve())));
    const skill = async () => {
        const s = await n.agentSkill({ agent: 'Bob' });
        if (!s || !s.name) return s;
        const { onLoad, ...rest } = s;
        assert.strictEqual(typeof onLoad, 'function');
        return rest;
    };
    return { n, errors, warnings, events, send, skill };
}

describe('ftb-agent-skill', function () {
    it('takes name, description and instructions from a whole SKILL.md, with CRLF, a BOM and other fields', async function () {
        const a = make({ name: 'old-name', skill: '\uFEFF---\r\nname: logs\r\ndescription: "Logs: someone asks."\r\nlicense: MIT\r\n---\r\n\r\n# Steps\r\n\r\n---\r\n1. Tail.\r\n' });
        assert.deepStrictEqual(await a.skill(), { name: 'logs', description: 'Logs: someone asks.', instructions: '# Steps\n\n---\n1. Tail.' });
        assert.deepStrictEqual(a.errors, []);
    });

    it('is left out, with an error and a red status, when the text cannot be used', async function () {
        for (const [skill, why] of [['', /frontmatter/], ['# Steps', /frontmatter/], ['---\nname: \ndescription: \n---\n\nx', /name must be/],
            ['---\nname: Månad\ndescription: d\n---\nx', /name must be/], ['---\nname: a\n---\nx', /description is needed/],
            ['---\nname: a\ndescription: b: c\n---\nx', /not valid YAML/], ['---\nname: a\ndescription: d\n---\n', /no text/]]) {
            const a = make({ skill });
            assert.strictEqual(await a.skill(), null);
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

    it('uses the three fields of a node saved before 0.33.0 as they are', async function () {
        const old = { name: 'Månadsrapport', description: 'Tid: förra månaden.', instructions: 'Steg 1.' };
        assert.deepStrictEqual(await make(old).skill(), old);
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

describe('ftb-agent-skill fed by messages', function () {
    const md = (name, body = 'Step 1.') => '---\nname: ' + name + '\ndescription: When it is time.\n---\n\n' + body;
    const settled = () => new Promise(resolve => setImmediate(resolve));

    it('gives the skill that was sent, also after a restart, and the next one when it is replaced', async function () {
        const data = {};
        const config = { source: 'input', store: 'file', name: 'The report' };
        const a = make(config, [], data);
        await a.send({ payload: md('report') });
        assert.deepStrictEqual(await a.skill(), { name: 'report', description: 'When it is time.', instructions: 'Step 1.' });
        const b = make(config, [], data);
        assert.strictEqual((await b.skill()).name, 'report');
        await b.send({ payload: md('report', 'Step 2.') });
        assert.strictEqual((await b.skill()).instructions, 'Step 2.');
        assert.deepStrictEqual(Object.keys(data), ['file.skill']);
    });

    it('takes the text from the message property chosen as input', async function () {
        const a = make({ source: 'input', input: 'page.text' });
        await a.send({ payload: md('not-this'), page: { text: md('this') } });
        assert.strictEqual((await a.skill()).name, 'this');
        await assert.rejects(a.send({ payload: md('not-this') }), /msg\.page\.text has no text; the skill is unchanged/);
    });

    it('refuses what is not a usable SKILL.md and keeps the skill it had', async function () {
        const a = make({ source: 'input' });
        await a.send({ payload: md('report') });
        for (const [msg, why] of [[{}, /no text/], [{ payload: null }, /no text/], [{ payload: { a: 1 } }, /not text/],
            [{ payload: '# Steps' }, /frontmatter.*the skill is unchanged/], [{ payload: md('Bad Name') }, /name must be/]]) {
            await assert.rejects(a.send(msg), why);
        }
        assert.strictEqual((await a.skill()).name, 'report');
    });

    it('has no skill, and says why, before a message, after an empty one and when the store fails', async function () {
        const data = {};
        const a = make({ source: 'input', name: 'Report' }, [], data);
        assert.deepStrictEqual(await a.skill(), { warning: 'Skill "Report" is left out: nothing has been sent to it' });
        await a.send({ payload: md('report') });
        await a.send({ payload: '' });
        assert.match((await a.skill()).warning, /what was sent to it is empty/);
        data.broken = true;
        assert.match((await a.skill()).warning, /disk gone/);
        assert.strictEqual(a.n._status.fill, 'red');
        assert.deepStrictEqual(a.errors, []);
    });

    it('shows the name of the skill it has, or that nothing was sent', async function () {
        const data = {};
        const agent = { id: 'bob', type: 'ftb-agent', tools: ['s'] };
        const a = make({ source: 'input' }, [agent], data);
        await settled();
        assert.deepStrictEqual(a.n._status, { fill: 'yellow', shape: 'ring', text: 'nothing sent yet' });
        await a.send({ payload: md('report') });
        assert.deepStrictEqual(a.n._status, { fill: 'green', shape: 'dot', text: 'report' });
        const b = make({ source: 'input' }, [agent], data);
        await settled();
        assert.strictEqual(b.n._status.text, 'report');
        agent.tools = [];
        b.events.emit('flows:started');
        assert.strictEqual(b.n._status.text, 'used by no agent');
    });

    it('does not use a message when the text is written in the node', async function () {
        const data = {};
        const a = make({ skill: md('written') }, [], data);
        await a.send({ payload: md('sent') });
        assert.strictEqual((await a.skill()).name, 'written');
        assert.strictEqual(a.warnings.length, 1);
        assert.deepStrictEqual(data, {});
    });
});

describe('ftb-agent-skill read from a context variable', function () {
    const md = (name, body = 'Step 1.') => '---\nname: ' + name + '\ndescription: When it is time.\n---\n\n' + body;
    const config = { source: 'context', keyType: 'flow', key: '#:(file)::skills.report', name: 'Report' };
    const KEY = 'flow.' + config.key;
    const settled = () => new Promise(resolve => setImmediate(resolve));

    it('gives what the variable holds on every run', async function () {
        const data = { [KEY]: md('report') };
        const a = make(config, [], data);
        assert.deepStrictEqual(await a.skill(), { name: 'report', description: 'When it is time.', instructions: 'Step 1.' });
        data[KEY] = md('report', 'Step 2.');
        assert.strictEqual((await a.skill()).instructions, 'Step 2.');
    });

    it('has no skill, and says why, when the variable is empty, wrong or cannot be read', async function () {
        const data = {};
        const a = make(config, [], data);
        for (const [value, why, fill] of [[undefined, 'flow.skills.report is empty', 'yellow'], [' ', 'flow.skills.report is empty', 'yellow'],
            [{ a: 1 }, 'flow.skills.report is not text', 'red'], ['# Steps', 'flow.skills.report is not a SKILL.md: it must start', 'red']]) {
            data[KEY] = value;
            const { warning } = await a.skill();
            assert.ok(warning.startsWith('Skill "Report" is left out: ' + why), warning);
            const used = make(config, [{ id: 'bob', type: 'ftb-agent', tools: ['s'] }], data);
            await settled();
            assert.strictEqual(used.n._status.fill, fill);
        }
        data.broken = true;
        assert.match((await a.skill()).warning, /could not read flow\.skills\.report: disk gone/);
    });

    it('says so when no variable is chosen', async function () {
        const a = make({ source: 'context', name: 'Report' }, [{ id: 'bob', type: 'ftb-agent', tools: ['s'] }]);
        await settled();
        assert.deepStrictEqual(a.n._status, { fill: 'red', shape: 'ring', text: 'no variable' });
        assert.match((await a.skill()).warning, /no variable is chosen/);
    });

    it('does not use a message', async function () {
        const data = { [KEY]: md('report') };
        const a = make(config, [], data);
        await a.send({ payload: md('sent') });
        assert.strictEqual((await a.skill()).name, 'report');
        assert.match(a.warnings[0], /takes its text from flow\.skills\.report; the message was not used/);
        assert.deepStrictEqual(Object.keys(data), [KEY]);
    });
});
