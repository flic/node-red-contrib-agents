'use strict';
// Skill: instructions for one kind of task, for the agents that have chosen this node (lib/skills.js),
// written as a whole SKILL.md (0.33.0), as on the Skills tab of the MCP Server node. The model sees the
// name and description of its frontmatter, and loads the rest when a task matches.
// The status shows for a moment which agent loaded it, and otherwise says when no agent has chosen it.

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const { read } = require('../resources/skill-text');
const { createUse } = require('../lib/node-use');
const { statusFor } = require('../lib/resources');
const { createFlowsStarted } = require('../lib/flows-started');

// { name, description, instructions }; throws with what is wrong.
function skillOf(config) {
    // Saved before 0.33.0: three fields, used as they are.
    if (config.skill === undefined) {
        const name = String(config.name || '').trim(), description = String(config.description || '').trim();
        if (!name || !description) throw new Error(!name ? 'it has no name' : 'it has no description');
        return { name, description, instructions: String(config.instructions || '') };
    }
    const { frontmatter, body } = read(config.skill, yaml);
    return { name: frontmatter.name, description: frontmatter.description, instructions: body };
}

module.exports = function (RED) {
    const flowsStarted = createFlowsStarted(RED);

    function AgentSkill(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const use = createUse(node);
        let skill = null;
        try { skill = skillOf(config); }
        catch (e) {
            use.show({ fill: 'red', shape: 'ring', text: 'not used: invalid SKILL.md' });
            node.error('The skill is not used: ' + e.message);
        }
        node.agentSkill = (agentCtx) => skill && Object.assign({}, skill, {
            onLoad: () => use.begin(((agentCtx && agentCtx.agent) || 'agent') + ': loaded')()
        });
        const onStarted = () => { if (skill) use.show(statusFor(RED, node, {})); };
        flowsStarted.on(onStarted);
        node.on('close', () => { flowsStarted.off(onStarted); use.close(); });
    }

    // js-yaml for the editor, which checks the text as it is written. A public library, so no permission
    // is asked. Its dist is not in its exports, hence the path from package.json.
    if (RED.httpAdmin) {
        const file = path.join(path.dirname(require.resolve('js-yaml/package.json')), 'dist', 'js-yaml.min.js');
        RED.httpAdmin.get('/ftb-agents/js-yaml.js', (_req, res) => {
            res.type('application/javascript').send(fs.readFileSync(file, 'utf8'));
        });
    }

    RED.nodes.registerType('ftb-agent-skill', AgentSkill);
};
