'use strict';

const assert = require('node:assert');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { chosenNodes, agentsUsing } = require('../lib/resources');
const { createUse } = require('../lib/node-use');
const { createEvents, watched } = require('../lib/client-events');

const redWith = (live, configs) => ({ nodes: { getNode: id => live[id], eachNode: cb => configs.forEach(cb) } });
const wait = ms => new Promise(r => setTimeout(r, ms));

describe('lib/resources', function () {
    it('gives the live nodes in the list\'s order once each, and names only those no longer in the flows', function () {
        const live = { a: { id: 'a' }, b: { id: 'b' } };
        const RED = redWith(live, [{ id: 'a' }, { id: 'b' }, { id: 'off', d: true }]);
        const r = chosenNodes(RED, { id: 'ag' }, ['b', 'off', 'a', 'gone', 'b']);
        assert.deepStrictEqual(r.nodes.map(n => n.id), ['b', 'a']);
        assert.deepStrictEqual(r.missing, ['gone']);
        assert.deepStrictEqual(chosenNodes(RED, { id: 'ag' }, undefined), { nodes: [], missing: [] });
    });

    it('inside a subflow instance takes the instance\'s own node, and one outside as it stands', function () {
        const live = { 'inst-t1': { id: 'inst-t1' }, t2: { id: 't2' } };
        const RED = redWith(live, [{ id: 't1' }, { id: 't2' }]);
        assert.deepStrictEqual(chosenNodes(RED, { id: 'inst-ag', _alias: 'ag' }, ['t1', 't2']).nodes.map(n => n.id), ['inst-t1', 't2']);
    });

    it('finds the agents that have chosen a node, not disabled ones or other types', function () {
        const RED = redWith({}, [{ id: 'house', type: 'ftb-agent', tools: ['t'] }, { id: 'media', type: 'ftb-agent', tools: ['x', 't'] },
            { id: 'off', type: 'ftb-agent', d: true, tools: ['t'] }, { id: 'none', type: 'ftb-agent' }, { id: 'c', type: 'catch', tools: ['t'] }]);
        assert.deepStrictEqual(agentsUsing(RED, { id: 't' }).map(a => a.id), ['house', 'media']);
        assert.deepStrictEqual(agentsUsing(RED, { id: 'inst-t', _alias: 't' }).map(a => a.id), ['house', 'media']);
    });
});

describe('lib/node-use', function () {
    it('shows who uses the node, and its own state again after the last use, as it is by then', async function () {
        const seen = [];
        const use = createUse({ status: s => seen.push(s.text) }, 10);
        use.show({ text: '4 tools' });
        use.show({ text: '4 tools' });
        const one = use.begin('House: lamp');
        const two = use.begin('Media: play');
        one(); one();
        use.show({ text: '5 tools' });
        await wait(30);
        assert.deepStrictEqual(seen, ['4 tools', 'House: lamp', 'Media: play']);
        two();
        await wait(30);
        assert.strictEqual(seen.at(-1), '5 tools');
        use.begin('x')();
        use.close();
        await wait(30);
        assert.strictEqual(seen.at(-1), 'x');
    });
});

describe('lib/client-events', function () {
    it('tells the server\'s state when it changes, not that it works from the start, also across a deploy', function () {
        const sent = [];
        const make = () => createEvents(m => sent.push(m), 'ce1');
        const e = make();
        e.server('', 'ok', { client: 'c' });
        e.server('', 'error', { client: 'c', reason: 'down' });
        make().server('', 'error', { client: 'c', reason: 'down' });
        e.server('', 'ok', { client: 'c' });
        e.server('other', 'login', { client: 'c', person: 'robin' });
        assert.deepStrictEqual(sent, [
            { topic: 'server', payload: { client: 'c', reason: 'down', state: 'error', previous: 'ok' } },
            { topic: 'server', payload: { client: 'c', state: 'ok', previous: 'error' } },
            { topic: 'server', payload: { client: 'c', person: 'robin', state: 'login' } }]);
    });

    it('tells of tools to review once, and again when there are more', function () {
        const sent = [];
        const e = createEvents(m => sent.push(m.payload.unreviewed), 'ce2');
        for (const names of [[], ['a'], ['a'], ['a', 'b'], ['b'], []]) e.tools('', names, {});
        assert.deepStrictEqual(sent, [['a'], ['a', 'b']]);
    });

    it('sees lists and calls without changing them, keeps answers out, and says nothing of a run that was stopped', async function () {
        const log = [];
        const s = watched({
            label: 'L',
            list: async () => { throw new Error('down'); },
            call: async (n, args) => {
                if (n === 'bad') throw new Error('no answer');
                args.changed = true;
                return { isError: n === 'err', content: [{ type: 'text', text: 'secret' }] };
            }
        }, { listed: () => log.push('listed'), failed: e => log.push(e.message), begin: t => { log.push('+' + t); return () => log.push('-' + t); },
            called: c => { const r = { ...c }; assert.ok(r.ms >= 0); delete r.ms; log.push(r); } });
        await assert.rejects(s.list(), /down/);
        await assert.rejects(s.list(AbortSignal.abort()), /down/);
        assert.strictEqual((await s.call('ok', { q: 1 })).content[0].text, 'secret');
        await s.call('err', {});
        await assert.rejects(s.call('bad', undefined), /no answer/);
        assert.deepStrictEqual(log, ['down', '+ok', { tool: 'ok', args: { q: 1 }, ok: true, chars: 6 }, '-ok',
            '+err', { tool: 'err', args: {}, ok: false, error: 'secret', chars: 6 }, '-err',
            '+bad', { tool: 'bad', args: {}, ok: false, error: 'no answer', chars: 0 }, '-bad']);
    });

    it('gives the reason a tool answered with, on one line and at most 200 characters, and none when it gave none', async function () {
        const seen = [];
        const answers = { long: [{ type: 'text', text: 'x'.repeat(500) }], lines: [{ type: 'text', text: ' No lamp\n  matches ' }], none: [] };
        const s = watched({ call: async n => ({ isError: true, content: answers[n] }) },
            { begin: () => () => {}, called: c => seen.push(c) });
        for (const n of ['long', 'lines', 'none']) await s.call(n, {});
        assert.strictEqual(seen[0].error, 'x'.repeat(199) + '…');
        assert.strictEqual(seen[0].chars, 500);
        assert.strictEqual(seen[1].error, 'No lamp matches');
        assert.ok(!('error' in seen[2]));
    });
});

describe('ftb-agent-knowledge fed by messages', function () {
    function make(config, data, configs = [{ id: 'bob', type: 'ftb-agent', tools: ['k'] }]) {
        const file = path.join(__dirname, '..', 'nodes', 'agent-knowledge.js');
        let ctor;
        const warnings = [];
        const util = {
            getMessageProperty: (msg, p) => p.split('.').reduce((o, k) => o[k], msg),
            evaluateNodeProperty: (key, type, node, msg, cb) => cb(null, data[type + '.' + key])
        };
        const events = new EventEmitter();
        require(file)({ util, events, nodes: { eachNode: cb => configs.forEach(cb), createNode(n, c) {
            n.id = c.id;
            n.status = s => { n._status = s; };
            n.warn = w => warnings.push(w);
            n.context = () => ({ get: (k, store, cb) => cb(null, data[store + k]), set: (k, v, store, cb) => { data[store + k] = v; cb(null); } });
        }, registerType: (t, f) => { ctor = f; } } });
        const n = new EventEmitter();
        ctor.call(n, { id: 'k', name: 'Home', ...config });
        const send = msg => new Promise((resolve, reject) => n.emit('input', msg, () => {}, e => (e ? reject(e) : resolve())));
        return { n, send, warnings, events };
    }

    it('keeps the text in the chosen store, over a restart, and leaves it alone without a payload', async function () {
        const data = {};
        const a = make({ source: 'input', store: 'file' }, data);
        assert.strictEqual((await a.n.agentKnowledge()).warning, 'Knowledge "Home" is empty (what was sent to it)');
        await a.send({ payload: 'Two floors.' });
        await assert.rejects(a.send({}), /no text/);
        assert.deepStrictEqual(await make({ source: 'input', store: 'file' }, data).n.agentKnowledge({ agent: 'Bob' }), { name: 'Home', text: 'Two floors.' });
        await a.send({ payload: { rooms: 5 } });
        assert.match((await a.n.agentKnowledge()).text, /"rooms": 5/);
        a.n.emit('close');
    });

    it('takes the text from the message property chosen as input', async function () {
        const a = make({ source: 'input', input: 'page.text' }, {});
        await a.send({ payload: 'Not this.', page: { text: 'This.' } });
        assert.strictEqual((await a.n.agentKnowledge()).text, 'This.');
        await assert.rejects(a.send({ payload: 'Not this.' }), /msg\.page\.text has no text/);
        assert.strictEqual((await a.n.agentKnowledge()).text, 'This.');
        a.n.emit('close');
    });

    it('shows the length from the start, whatever the source', async function () {
        const data = { 'global.home': 'Two floors.', undefinedtext: 'Sent.' };
        for (const [config, text] of [[{ source: 'text', text: 'Four' }, '4 chars'], [{ source: 'input' }, '5 chars'],
            [{ source: 'context', keyType: 'global', key: 'home' }, '11 chars'], [{ source: 'context', keyType: 'global', key: 'none' }, 'empty']]) {
            const a = make(config, data);
            await new Promise(resolve => setImmediate(resolve));
            assert.strictEqual(a.n._status.text, text);
            a.n.emit('close');
        }
    });

    it('is grey when no agent has chosen it, and shows its length again when one has', function () {
        const agent = { id: 'bob', type: 'ftb-agent', tools: [] };
        const a = make({ source: 'text', text: 'Four' }, {}, [agent]);
        assert.deepStrictEqual(a.n._status, { fill: 'grey', shape: 'ring', text: 'used by no agent' });
        agent.tools = ['k'];
        a.events.emit('flows:started');
        assert.deepStrictEqual(a.n._status, { fill: 'green', shape: 'dot', text: '4 chars' });
        a.n.emit('close');
        assert.strictEqual(a.events.listenerCount('flows:started'), 0);
        assert.strictEqual(make({ name: '', source: 'text' }, {}, []).n._status.fill, 'red');
    });

    it('does not use a message when the text is written in the node', async function () {
        const data = {};
        const a = make({ source: 'text', text: 'Written.' }, data);
        await a.send({ payload: 'Other.' });
        assert.strictEqual((await a.n.agentKnowledge()).text, 'Written.');
        assert.strictEqual(a.warnings.length, 1);
        assert.deepStrictEqual(data, {});
        a.n.emit('close');
    });
});
