'use strict';
// Config node: one model behind an OpenAI-compatible endpoint. The key is a credential, so it
// stays in Node-RED's credential store and out of flow exports.

const { createChatClient } = require('../lib/llm');

module.exports = function (RED) {
    function AgentModel(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        node.model = config.model;
        let client = null;
        let error = null;
        try {
            client = createChatClient({
                baseUrl: config.baseUrl,
                apiKey: node.credentials && node.credentials.apiKey,
                model: config.model,
                temperature: config.temperature === '' ? undefined : config.temperature,
                maxTokens: Number(config.maxTokens) || undefined,
                retries: config.retries === '' || config.retries === undefined ? 3 : Number(config.retries),
                sendMetadata: config.sendMetadata === true
            });
        } catch (e) {
            error = e;
            node.error(e.message);
        }
        node.chat = function (args) {
            if (!client) return Promise.reject(error || new Error('Model is not configured'));
            return client.chat(args);
        };
    }

    RED.nodes.registerType('ftb-agent-model', AgentModel, {
        credentials: { apiKey: { type: 'password' } }
    });
};
