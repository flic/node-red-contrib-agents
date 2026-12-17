'use strict';
// One call to an OpenAI-compatible chat/completions endpoint, with retries for what is worth
// retrying. One provider shape on purpose: a gateway such as LiteLLM puts every model behind it,
// so supporting each vendor's own API here would be code that a gateway already is.

const { describeFetchError } = require('./fetch-error');

class LlmError extends Error {
    constructor(message, status, body) {
        super(message);
        this.name = 'LlmError';
        this.status = status;
        if (body !== undefined) this.body = body;
    }
}

// Rate limits, timeouts, conflicts and server errors pass with time; a 400 or 401 does not.
const RETRYABLE = new Set([408, 409, 429, 500, 502, 503, 504]);

function retryDelayMs(res, attempt, baseMs) {
    const header = res && res.headers && res.headers.get('retry-after');
    const seconds = header !== null && header !== undefined ? Number(header) : NaN;
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 30000);
    return baseMs * Math.pow(2, attempt);
}

function errorMessage(status, text) {
    let detail = text;
    try {
        const json = JSON.parse(text);
        const e = json && json.error;
        detail = (e && (e.message || (typeof e === 'string' ? e : ''))) || json.detail || text;
    } catch { /* not JSON */ }
    return 'Model endpoint answered HTTP ' + status + (detail ? ': ' + String(detail).slice(0, 500) : '');
}

function defaultSleep(ms, signal) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        if (signal) {
            signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason || new Error('aborted')); },
                { once: true });
        }
    });
}

function createChatClient(opts) {
    const baseUrl     = String(opts.baseUrl || '').replace(/\/+$/, '');
    const apiKey      = opts.apiKey || '';
    const model       = opts.model;
    const temperature = opts.temperature;
    const maxTokens   = opts.maxTokens;
    const extraHeaders = opts.headers || {};
    const fetchImpl   = opts.fetch || globalThis.fetch;
    const retries     = opts.retries === undefined ? 3 : opts.retries;
    const retryBaseMs = opts.retryBaseMs === undefined ? 1000 : opts.retryBaseMs;
    const sleep       = opts.sleep || defaultSleep;
    const sendMetadata = opts.sendMetadata === true;

    if (!baseUrl) throw new Error('Model: base URL is required');
    if (!model) throw new Error('Model: model name is required');

    const endpoint = baseUrl + '/chat/completions';

    function litellmMetadata(md) {
        const out = { spend_logs_metadata: md };
        if (md.agent) out.tags = ['agent:' + md.agent];
        return out;
    }

    // messages and tools in OpenAI's shape. `user` and `metadata` describe the caller; metadata
    // is sent only when switched on, since OpenAI itself refuses it unless the call is stored.
    // It goes in LiteLLM's shape: LiteLLM keeps `metadata.spend_logs_metadata` and `metadata.tags`
    // in its spend logs and drops other keys (measured against LiteLLM's proxy, 2026-12-07).
    async function chat({ messages, tools, toolChoice, user, metadata, signal }) {
        const body = { model, messages };
        if (tools && tools.length) {
            body.tools = tools;
            body.tool_choice = toolChoice || 'auto';
        }
        if (temperature !== undefined && temperature !== null && temperature !== '') body.temperature = Number(temperature);
        if (maxTokens) body.max_tokens = Number(maxTokens);
        if (user) body.user = String(user);
        if (sendMetadata && metadata && Object.keys(metadata).length) body.metadata = litellmMetadata(metadata);

        const headers = Object.assign({ 'Content-Type': 'application/json' }, extraHeaders);
        if (apiKey) headers.Authorization = 'Bearer ' + apiKey;

        for (let attempt = 0; ; attempt++) {
            let res;
            try {
                res = await fetchImpl(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal });
            } catch (e) {
                if (signal && signal.aborted) throw e;
                if (attempt >= retries) throw describeFetchError(e, endpoint);
                await sleep(retryDelayMs(null, attempt, retryBaseMs), signal);
                continue;
            }
            if (res.ok) {
                const json = await res.json();
                const choice = json && json.choices && json.choices[0];
                if (!choice || !choice.message) throw new LlmError('Model endpoint answered without a message', res.status, json);
                return { message: choice.message, finishReason: choice.finish_reason, usage: json.usage || null, id: json.id };
            }
            const text = await res.text().catch(() => '');
            if (!RETRYABLE.has(res.status) || attempt >= retries) {
                throw new LlmError(errorMessage(res.status, text), res.status, text.slice(0, 2000));
            }
            await sleep(retryDelayMs(res, attempt, retryBaseMs), signal);
        }
    }

    return { chat, model };
}

module.exports = { createChatClient, LlmError };
