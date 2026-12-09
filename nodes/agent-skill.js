'use strict';
// Skill: instructions for one kind of task, for the agents this node is wired to (lib/skills.js).
// The model sees the name and description, and loads the instructions when a task matches.
// Messages that reach the input are ignored: the wire from an agent is the configuration.

module.exports = function (RED) {
    function AgentSkill(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const skill = {
            name: String(config.name || '').trim(),
            description: String(config.description || '').trim(),
            instructions: String(config.instructions || '')
        };
        node.agentSkill = () => skill;
        if (!skill.name || !skill.description) {
            node.status({ fill: 'red', shape: 'ring', text: !skill.name ? 'no name' : 'no description' });
        }
        node.on('input', (msg, send, done) => done());
    }

    RED.nodes.registerType('ftb-agent-skill', AgentSkill);
};
