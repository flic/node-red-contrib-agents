'use strict';
// Agent identity (config): an OAuth client of the agent's own — client id and secret at one
// authorization server — that MCP Client nodes use with the client credentials grant
// (lib/oauth.js). One per agent, so each agent's access is granted on its own in the IdP.

const { createClientCredentials } = require('../lib/oauth');
const { resolveEnv } = require('../lib/env');

module.exports = function (RED) {
    function AgentIdentity(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const creds = node.credentials || {};
        let client = null;
        let error = null;
        try {
            client = createClientCredentials({
                issuer: resolveEnv(RED, node, config.issuer).trim(),
                clientId: resolveEnv(RED, node, creds.clientId).trim(),
                clientSecret: resolveEnv(RED, node, creds.clientSecret)
            });
        } catch (e) {
            error = e;
            node.error('Agent identity "' + (config.name || node.id) + '": ' + e.message);
        }
        // Thrown where the identity is used, so the MCP Client's status says what is wrong.
        node.oauthClient = () => {
            if (!client) throw error;
            return client;
        };
    }

    RED.nodes.registerType('ftb-agent-identity', AgentIdentity, {
        credentials: {
            clientId: { type: 'text' },
            clientSecret: { type: 'password' }
        }
    });
};
