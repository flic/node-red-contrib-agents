'use strict';
// The trace: what the nodes tell about a question, as events, and the Trace node that sends them on.
const assert = require('node:assert');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const trace = require('../lib/trace');

const NODE = path.join(__dirname, '..', 'nodes', 'agent-trace.js');
function traceNode(config, credentials) {
    const types = {};
    const kept = [];
    const RED = { nodes: { addCredentials: (id, c) => { kept.push(c); }, createNode(n, c) { n.id = c.id; n.status = s => { n._status = s; }; n.send = m => n.emit('sent', m); n.warned = []; n.warn = t => n.warned.push(t); n.log = () => {}; n.error = n.warn; },
        registerType: (t, f) => { types[t] = f; } } };
    delete require.cache[require.resolve(NODE)];
    require(NODE)(RED);
    const node = new EventEmitter();
    node.credentials = credentials;
    types['ftb-agent-trace'].call(node, Object.assign({ id: 't1' }, config));
    const got = [];
    node.on('sent', m => got.push(m));
    return { node, got, kept };
}
const stop = node => node.emit('close');

describe('lib/trace', function () {
    it('costs nothing without a listener: the event is not even built', function () {
        let built = 0;
        trace.emit('agent', () => { built++; return {}; });
        assert.strictEqual(built, 0);
    });

    it('gives each event a type, a time and the question it belongs to', function () {
        const got = [];
        const off = trace.listen(e => got.push(e));
        trace.emit('agent', () => ({ question: 'c1', agent: 'Docker' }));
        off();
        trace.emit('agent', () => ({ question: 'c2' }));
        assert.strictEqual(got.length, 1);
        assert.deepStrictEqual([got[0].type, got[0].question, got[0].agent], ['agent', 'c1', 'Docker']);
        assert.ok(!isNaN(Date.parse(got[0].time)));
    });

    it('never fails the node that tells: not for an event that cannot be built, nor for a listener that throws', function () {
        const got = [];
        const off1 = trace.listen(() => { throw new Error('disk full'); });
        const off2 = trace.listen(e => got.push(e));
        trace.emit('agent', () => ({ question: 'c1' }));
        trace.emit('agent', () => { throw new Error('x'); });
        off1(); off2();
        assert.strictEqual(got.length, 1);
    });
});

describe('ftb-agent-trace node', function () {
    it('sends each event as a message, texts and arguments included, and stops when closed', function () {
        const { node, got } = traceNode({});
        trace.emit('agent', () => ({ question: 'c1', input: 'q', answer: 'a', toolCalls: [{ tool: 't', args: { x: 1 }, ok: true }] }));
        stop(node);
        trace.emit('agent', () => ({ question: 'c2' }));
        assert.strictEqual(got.length, 1);
        assert.deepStrictEqual([got[0].topic, got[0].correlationId, got[0].payload.input, got[0].payload.toolCalls[0].args], ['agent', 'c1', 'q', { x: 1 }]);
    });

    it('leaves the texts out when told to, and says how long they were', function () {
        const { node, got } = traceNode({ texts: false });
        trace.emit('route', () => ({ question: 'c1', input: 'secret', tasks: [{ route: 'Docker', task: 'secret' }] }));
        trace.emit('agent', () => ({ question: 'c1', input: 'secret', answer: 'secret', report: { done: 'secret', missing: 'secret' },
            toolCalls: [{ tool: 't', args: { x: 'secret' }, ok: true }], error: 'timed out' }));
        stop(node);
        assert.ok(!JSON.stringify(got).includes('secret'), JSON.stringify(got));
        assert.deepStrictEqual(got[0].payload.tasks, [{ route: 'Docker', taskChars: 6 }]);
        assert.deepStrictEqual([got[1].payload.inputChars, got[1].payload.toolCalls[0].tool, got[1].payload.error, got[1].payload.reported], [6, 't', 'timed out', true]);
    });

    it('cuts long texts, so one answer cannot fill the log', function () {
        const { node, got } = traceNode({ maxChars: '10' });
        trace.emit('agent', () => ({ question: 'c1', input: 'x'.repeat(50), toolCalls: [{ tool: 't', args: { big: 'y'.repeat(50) }, ok: true }] }));
        stop(node);
        assert.strictEqual(got[0].payload.input, 'x'.repeat(10) + '… (50 characters)');
        assert.match(got[0].payload.toolCalls[0].args, /^\{"big":"yy… \(\d+ characters\)$/);
    });

    it('sends to OpenTelemetry too when told to, without the texts it leaves out, and says when it cannot', async function () {
        const http = require('node:http');
        const bodies = [];
        let status = 200;
        const server = http.createServer((req, res) => {
            const parts = [];
            req.on('data', c => parts.push(c)).on('end', () => { bodies.push(Buffer.concat(parts).toString('latin1')); res.statusCode = status; res.end(); });
        });
        await new Promise(r => server.listen(0, '127.0.0.1', r));
        const otelUrl = 'http://127.0.0.1:' + server.address().port + '/v1/traces';
        const event = () => ({ question: 'c1', agent: 'Solo', input: 'secret', answer: 'secret', ms: 5 });
        const one = async config => {
            const { node, got } = traceNode({ otel: true, otelUrl, ...config });
            trace.emit('agent', event);
            await new Promise(r => node.emit('close', r));
            return { node, got };
        };
        const ok = await one({ texts: false, otelTexts: true });
        const before = await one({});
        const apart = await one({ otelTexts: false });
        status = 400;
        const bad = await one({ texts: false });
        server.closeAllConnections(); server.close();
        assert.strictEqual(ok.got.length, 1);
        assert.ok(bodies[0].includes('Solo') && !bodies[0].includes('secret'));
        assert.deepStrictEqual(ok.node.warned, []);
        assert.ok(bodies[1].includes('secret'), 'a node from before the setting sends the texts');
        assert.ok(bodies[2].includes('Solo') && !bodies[2].includes('secret'), 'left out of OpenTelemetry alone');
        assert.deepStrictEqual([before.got[0].payload.input, apart.got[0].payload.input, apart.got[0].payload.answer], ['secret', 'secret', 'secret']);
        assert.match(bad.node.warned[0], /could not send/);
        assert.match(bad.node._status.text, /^OpenTelemetry: /);
    });

    it('sends the headers of its list, and makes one of a key from before 0.37.0', async function () {
        const http = require('node:http');
        const seen = [];
        const server = http.createServer((req, res) => { req.resume().on('end', () => { seen.push(req.headers); res.end(); }); });
        await new Promise(r => server.listen(0, '127.0.0.1', r));
        const otelUrl = 'http://127.0.0.1:' + server.address().port + '/v1/traces';
        process.env.FTB_TEST_KEY = 'fromenv';
        const kept = [];
        for (const credentials of [{ otelHeaders: '{"X-API-Key":"k1","Authorization":"Bearer ${FTB_TEST_KEY}"}' }, { otelAuthorization: 'abc' },
            { otelAuthorization: 'Basic eA==' }, undefined]) {
            const t = traceNode({ otel: true, otelUrl }, credentials);
            trace.emit('agent', () => ({ question: 'c1', agent: 'Solo', ms: 5 }));
            await new Promise(r => t.node.emit('close', r));
            assert.deepStrictEqual(t.node.warned, []);
            kept.push(t.kept);
        }
        delete process.env.FTB_TEST_KEY;
        server.closeAllConnections(); server.close();
        assert.deepStrictEqual(seen.map(h => [h.authorization, h['x-api-key']]),
            [['Bearer fromenv', 'k1'], ['Bearer abc', undefined], ['Basic eA==', undefined], [undefined, undefined]]);
        assert.deepStrictEqual(kept, [[], [{ otelHeaders: '{"Authorization":"Bearer abc"}' }], [{ otelHeaders: '{"Authorization":"Basic eA=="}' }], []]);
    });
});
