'use strict';
// OpenTelemetry from the Trace node: events to spans (lib/spans.js), and the sending (lib/otel.js)
// against an endpoint of our own.
const assert = require('node:assert');
const http = require('node:http');
const { createTranslator } = require('../lib/spans');
const { createSender, authHeader } = require('../lib/otel');

const T0 = Date.parse('2026-12-28T10:00:00.000Z');
const at = ms => new Date(T0 + ms).toISOString();
const run = (start, ms, extra) => ({ start: at(start), ms, model: 'm1', ok: true,
    usage: { prompt_tokens: 100, completion_tokens: 10, cached_tokens: 60, cache_write_tokens: 30, reasoning_tokens: 4 }, ...extra });
const named = (spans, name) => spans.find(s => s.name === name);

describe('lib/spans', function () {
    function question(tr) {
        return [
            { type: 'turn', time: at(0), question: 'q1', conversation: 'iMessage', session: 's1', turn: 1, caller: 'anna', input: 'hi' },
            { type: 'route', time: at(500), question: 'q1', dispatcher: 'D', model: 'm1', round: 1, kind: 'handoff',
                tasks: [{ route: 'Home' }], input: 'hi', ms: 450, modelRun: run(60, 440) },
            { type: 'agent', time: at(3000), question: 'q1', agent: 'Home', from: 'D', route: 'Home', caller: 'anna', input: 'hi', answer: 'hello', ms: 2400,
                modelRuns: [run(700, 800), run(2000, 900)], toolCalls: [{ step: 1, tool: 'get', args: { a: 1 }, ok: false, start: at(1510), ms: 400 }] },
            { type: 'answer', time: at(3010), question: 'q1', dispatcher: 'D', answer: 'hello', ms: 3000 },
            { type: 'end', time: at(3020), question: 'q1', conversation: 'iMessage', session: 's1', turn: 1, caller: 'anna', answer: 'hello' }
        ].flatMap(e => tr.spans(e));
    }

    it('makes one tree of a question: the turn, the choice, the agent, and their model and tool calls', function () {
        const spans = question(createTranslator());
        assert.strictEqual(new Set(spans.map(s => s.traceId)).size, 1);
        const root = named(spans, 'iMessage');
        assert.deepStrictEqual([root.parentId, root.start, root.end], [undefined, T0, T0 + 3020]);
        assert.deepStrictEqual([root.attributes['input.value'], root.attributes['output.value'], root.attributes['user.id'], root.attributes['session.id']],
            ['hi', 'hello', 'anna', 'anna:s1']);
        const choice = named(spans, 'D → Home');
        const agent = named(spans, 'Home');
        assert.deepStrictEqual([choice.parentId, agent.parentId, choice.start, agent.start], [root.spanId, root.spanId, T0 + 50, T0 + 600]);
        const llm = spans.filter(s => s.kind === 'LLM');
        assert.deepStrictEqual(llm.map(s => s.parentId), [choice.spanId, agent.spanId, agent.spanId]);
        assert.deepStrictEqual([llm[1].start, llm[1].end], [T0 + 700, T0 + 1500]);
        const tool = named(spans, 'get');
        assert.deepStrictEqual([tool.parentId, tool.start, tool.end, !!tool.error, tool.attributes['input.value']],
            [agent.spanId, T0 + 1510, T0 + 1910, true, '{"a":1}']);
        assert.strictEqual(new Set(spans.map(s => s.spanId)).size, spans.length);
    });

    it('gives the tokens as OpenInference and as the GenAI conventions name them', function () {
        const a = question(createTranslator()).find(s => s.kind === 'LLM').attributes;
        assert.deepStrictEqual([a['llm.model_name'], a['llm.token_count.prompt'], a['llm.token_count.completion'], a['llm.token_count.total'],
            a['llm.token_count.prompt_details.cache_read'], a['llm.token_count.prompt_details.cache_write'], a['llm.token_count.completion_details.reasoning']],
        ['m1', 100, 10, 110, 60, 30, 4]);
        assert.deepStrictEqual([a['gen_ai.request.model'], a['gen_ai.usage.input_tokens'], a['gen_ai.usage.output_tokens']], ['m1', 100, 10]);
    });

    it('lets an agent that nobody dispatched, outside a conversation, be the root itself', function () {
        const spans = createTranslator().spans({ type: 'agent', time: at(100), question: 'q2', agent: 'Solo', input: 'x', answer: 'y', ms: 100, modelRuns: [run(1, 90)] });
        assert.deepStrictEqual([spans.length, spans[0].name, spans[0].parentId, spans[1].parentId], [2, 'Solo', undefined, spans[0].spanId]);
    });

    it('lets the dispatcher be the root outside a conversation', function () {
        const tr = createTranslator();
        const [route] = tr.spans({ type: 'route', time: at(10), question: 'q3', dispatcher: 'D', kind: 'other', tasks: [], ms: 5 });
        const [root] = tr.spans({ type: 'answer', time: at(50), question: 'q3', dispatcher: 'D', input: 'x', answer: 'y', ms: 50 });
        assert.deepStrictEqual([root.name, root.parentId, route.parentId, root.start], ['D', undefined, root.spanId, T0]);
    });

    it('does not end a question twice, nor start a new root for a late approval', function () {
        const tr = createTranslator();
        const first = question(tr);
        const root = named(first, 'iMessage');
        const late = tr.spans({ type: 'agent', time: at(90000), question: 'q1', agent: 'Home', answer: 'done', ms: 50 });
        assert.strictEqual(late[0].parentId, root.spanId);
        assert.deepStrictEqual(tr.spans({ type: 'end', time: at(90010), question: 'q1', answer: 'done' }), []);
    });

    it('marks the question as failed when its agent failed', function () {
        const tr = createTranslator();
        tr.spans({ type: 'turn', time: at(0), question: 'q4', conversation: 'C', input: 'x' });
        const [agent, llm] = tr.spans({ type: 'agent', time: at(10), question: 'q4', agent: 'A', ms: 9, error: 'timed out', modelRuns: [run(2, 7, { ok: false, usage: undefined, error: 'aborted' })] });
        const [root] = tr.spans({ type: 'end', time: at(11), question: 'q4' });
        assert.deepStrictEqual([agent.error, llm.error, root.error], ['timed out', 'aborted', 'timed out']);
    });

    it('sends a question that never got its answer, as failed, once it is an hour old', function () {
        const tr = createTranslator();
        tr.spans({ type: 'turn', time: at(0), question: 'q5', conversation: 'C', input: 'x' });
        assert.deepStrictEqual(tr.spans({ type: 'turn', time: at(1000), question: 'q6', conversation: 'C', input: 'y' }), []);
        const [root] = tr.spans({ type: 'turn', time: at(3600001), question: 'q7', conversation: 'C', input: 'z' });
        assert.deepStrictEqual([root.name, root.error], ['C', 'No answer was given.']);
    });
});

describe('lib/otel', function () {
    async function endpoint(status) {
        const got = [];
        const server = http.createServer((req, res) => {
            const parts = [];
            req.on('data', c => parts.push(c)).on('end', () => {
                got.push({ url: req.url, headers: req.headers, body: Buffer.concat(parts) });
                res.statusCode = status; res.end();
            });
        });
        await new Promise(r => server.listen(0, '127.0.0.1', r));
        return { got, url: 'http://127.0.0.1:' + server.address().port + '/v1/traces', close: () => { server.closeAllConnections(); server.close(); } };
    }
    const solo = { type: 'agent', time: at(100), question: 'q1', agent: 'Solo', input: 'x', answer: 'y', ms: 100, modelRuns: [run(1, 90)] };

    it('posts the spans as protobuf, with the authorization and the project', async function () {
        const e = await endpoint(200);
        const said = [];
        const s = createSender({ url: e.url, authorization: 'abc', project: 'home', onResult: r => said.push(r) });
        s.send(solo);
        await s.close();
        e.close();
        assert.strictEqual(e.got.length, 1);
        assert.deepStrictEqual([e.got[0].url, e.got[0].headers['content-type'], e.got[0].headers.authorization], ['/v1/traces', 'application/x-protobuf', 'Bearer abc']);
        const text = e.got[0].body.toString('latin1');
        for (const word of ['openinference.project.name', 'home', 'Solo', 'llm.model_name']) assert.ok(text.includes(word), word);
        assert.deepStrictEqual(said, [{ sent: 2 }]);
    });

    it('tells why it could not send, and never throws', async function () {
        const e = await endpoint(401);
        const said = [];
        const s = createSender({ url: e.url, onResult: r => said.push(r) });
        s.send(solo);
        s.send({ type: 'agent' });
        await s.close();
        e.close();
        assert.ok(said.length && said[0].error, JSON.stringify(said));
    });

    it('takes a token alone as a bearer token, and a whole header as it is', function () {
        assert.deepStrictEqual([authHeader('abc'), authHeader('Basic eA=='), authHeader(' ')], ['Bearer abc', 'Basic eA==', undefined]);
    });
});
