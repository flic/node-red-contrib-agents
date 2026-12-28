'use strict';
// Sends the trace over OpenTelemetry (OTLP over HTTP, protobuf) to one endpoint: Phoenix, Langfuse, a
// collector. OpenTelemetry's own libraries do the queue, the batches, the retries and the format; what a
// question looks like as spans is lib/spans.js. The libraries are loaded here and only when a Trace node
// sends, and nothing is registered globally: OpenTelemetry set up otherwise in this Node-RED is not touched.
//
// A slow or absent endpoint costs a question nothing: spans wait in a queue of limited length, and are
// dropped when it is full.

const { createTranslator } = require('./spans');

const SILENT_MS = 15000;

// A token alone is a bearer token; anything with a scheme (Basic …, Bearer …) is sent as it is.
function authHeader(value) {
    const v = String(value || '').trim();
    return !v ? undefined : /\s/.test(v) ? v : 'Bearer ' + v;
}

// o: { url, authorization, project, onResult({ sent } | { error }) }
function createSender(o) {
    const { ROOT_CONTEXT, trace, SpanStatusCode, TraceFlags } = require('@opentelemetry/api');
    const { TracerProvider, BatchSpanProcessor, AlwaysOnSampler, RandomIdGenerator } = require('@opentelemetry/sdk-trace');
    const { resourceFromAttributes } = require('@opentelemetry/resources');
    const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-proto');

    const project = String(o.project || '').trim() || 'node-red';
    const onResult = o.onResult || (() => {});
    const auth = authHeader(o.authorization);
    const otlp = new OTLPTraceExporter({ url: o.url, headers: auth ? { Authorization: auth } : {} });
    const exporter = {
        export(spans, done) {
            // A host that drops every packet: the library's own time limit does not cover the
            // connection attempt, and its queue gives up on the batch without telling anyone.
            const silent = setTimeout(() => onResult({ error: 'no answer' }), SILENT_MS);
            if (silent.unref) silent.unref();
            otlp.export(spans, r => {
                clearTimeout(silent);
                onResult(r.code === 0 ? { sent: spans.length } : { error: (r.error && r.error.message) || 'not sent' });
                done(r);
            });
        },
        forceFlush: () => (otlp.forceFlush ? otlp.forceFlush() : Promise.resolve()),
        shutdown: () => otlp.shutdown()
    };
    // The ids are the translator's: set right before each startSpan, which asks for them at once.
    const random = new RandomIdGenerator();
    let ids = null;
    const provider = new TracerProvider({
        resource: resourceFromAttributes({ 'service.name': project, 'openinference.project.name': project }),
        sampler: new AlwaysOnSampler(),
        idGenerator: {
            generateTraceId: () => (ids ? ids.traceId : random.generateTraceId()),
            generateSpanId: () => (ids ? ids.spanId : random.generateSpanId())
        },
        spanProcessors: [new BatchSpanProcessor({ exporter, scheduledDelayMillis: 2000 })]
    });
    const tracer = provider.getTracer('node-red-contrib-agents');
    const translator = createTranslator();

    function emit(s) {
        const parent = s.parentId
            ? trace.setSpanContext(ROOT_CONTEXT, { traceId: s.traceId, spanId: s.parentId, traceFlags: TraceFlags.SAMPLED, isRemote: false })
            : ROOT_CONTEXT;
        ids = s;
        let span;
        try {
            span = tracer.startSpan(s.name, { startTime: s.start, attributes: { 'openinference.span.kind': s.kind, ...s.attributes } }, parent);
        } finally { ids = null; }
        span.setStatus(s.error ? { code: SpanStatusCode.ERROR, message: String(s.error) } : { code: SpanStatusCode.OK });
        span.end(s.end);
    }

    return {
        send(event) {
            try {
                translator.spans(event).forEach(emit);
            } catch (e) { onResult({ error: e.message }); }
        },
        // Sends what is waiting, but does not hold Node-RED up for an endpoint that does not answer.
        close(limitMs = 5000) {
            let timer;
            return Promise.race([provider.shutdown().catch(() => {}), new Promise(r => { timer = setTimeout(r, limitMs); })])
                .finally(() => clearTimeout(timer));
        }
    };
}

module.exports = { createSender, authHeader };
