'use strict';
// Skill: instructions for one kind of task, for the agents that have chosen this node (lib/skills.js),
// written as a whole SKILL.md (0.33.0), as on the Skills tab of the MCP Server node. The model sees the
// name and description of its frontmatter, and loads the rest when a task matches. The text is written
// in the dialog; sent to the node's input (0.39.0) and kept in its own context, in the store chosen; or
// read from a flow or global context variable on every run (0.39.0). The same sources as Knowledge.
// The status shows for a moment which agent loaded it, and otherwise says when no agent has chosen it.

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const { read } = require('../resources/skill-text');
const { contextStore } = require('../lib/context-store');
const { createUse } = require('../lib/node-use');
const { statusFor } = require('../lib/resources');
const { createFlowsStarted } = require('../lib/flows-started');

const KEY = 'skill';

// A whole SKILL.md as { name, description, instructions }; throws with what is wrong.
function parse(text) {
    const { frontmatter, body } = read(text, yaml);
    return { name: frontmatter.name, description: frontmatter.description, instructions: body };
}

// The skill written in the dialog.
function written(config) {
    if (config.skill !== undefined) return parse(config.skill);
    // Saved before 0.33.0: three fields, used as they are.
    const name = String(config.name || '').trim(), description = String(config.description || '').trim();
    if (!name || !description) throw new Error(!name ? 'it has no name' : 'it has no description');
    return { name, description, instructions: String(config.instructions || '') };
}

module.exports = function (RED) {
    const flowsStarted = createFlowsStarted(RED);

    function AgentSkill(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const source = ['context', 'input'].includes(config.source) ? config.source : 'text';
        const keyType = config.keyType === 'flow' ? 'flow' : 'global';
        const key = String(config.key || '').trim();
        const where = keyType + '.' + key.replace(/^#:\([^)]*\)::/, '');
        const input = String(config.input || '').trim() || 'payload';
        const label = 'Skill "' + (String(config.name || '').trim() || node.id) + '"';
        const use = createUse(node);

        // The node's own state, kept so a deploy that only changes who uses it can show it again.
        let state = {};
        const show = s => { state = s; use.show(statusFor(RED, node, s)); };
        const offered = (skill, agentCtx) => Object.assign({}, skill, {
            onLoad: () => use.begin(((agentCtx && agentCtx.agent) || 'agent') + ': loaded')()
        });

        const kept = contextStore(node.context(), config.store);
        const showSkill = skill => show({ fill: 'green', shape: 'dot', text: skill.name });
        const showNone = text => show({ fill: 'yellow', shape: 'ring', text });
        const without = why => ({ warning: label + ' is left out: ' + why });

        // The flow variable is the one of this node's tab; "#:(store)::" in the key picks the context store,
        // as the typedInput writes it.
        const readVariable = () => new Promise((resolve, reject) => RED.util.evaluateNodeProperty(key, keyType, node, {},
            (err, v) => err ? reject(err) : resolve(v)));

        // What was sent, or what the variable holds, read on every run: a change reaches the next run
        // without a deploy.
        const current = async (agentCtx) => {
            const from = source === 'context' ? where : 'what was sent to it';
            const red = (text, why) => { show({ fill: 'red', shape: 'ring', text }); return without(why); };
            if (source === 'context' && !key) return red('no variable', 'no variable is chosen');
            let text;
            try { text = await (source === 'context' ? readVariable() : kept.get(KEY)); }
            catch (e) { return red('read failed', 'could not read ' + from + ': ' + e.message); }
            const missing = text === undefined || text === null;
            if (missing && source === 'input') { showNone('nothing sent yet'); return without('nothing has been sent to it'); }
            if (missing || (typeof text === 'string' && !text.trim())) { showNone('empty'); return without(from + ' is empty'); }
            if (typeof text !== 'string') return red('not used: not text', from + ' is not text');
            let skill;
            try { skill = parse(text); }
            catch (e) { return red('not used: invalid SKILL.md', from + ' is not a SKILL.md: ' + e.message); }
            showSkill(skill);
            return offered(skill, agentCtx);
        };

        // Answers a promise of { name, description, instructions, onLoad }, of { warning } when there is
        // nothing usable, or of null when the text in the dialog cannot be used (an error at the start).
        if (source === 'text') {
            let skill = null;
            try { skill = written(config); show({}); }
            catch (e) {
                show({ fill: 'red', shape: 'ring', text: 'not used: invalid SKILL.md' });
                node.error('The skill is not used: ' + e.message);
            }
            node.agentSkill = async (agentCtx) => skill && offered(skill, agentCtx);
        } else {
            node.agentSkill = current;
            current();   // shows the state before an agent has read it
        }

        node.on('input', (msg, send, done) => {
            if (source !== 'input') {
                node.warn(label + ' takes its text from ' + (source === 'context' ? where : 'the dialog') + '; the message was not used.');
                return done();
            }
            const unchanged = why => done(new Error(why + '; the skill is unchanged'));
            let value;
            try { value = RED.util.getMessageProperty(msg, input); } catch { /* a part of the path is missing */ }
            if (value === undefined || value === null) return unchanged('msg.' + input + ' has no text');
            if (typeof value !== 'string') return unchanged('msg.' + input + ' is not text');
            // An empty text takes the skill away, as it empties a Knowledge node.
            const text = value.trim() ? value : '';
            let skill = null;
            if (text) {
                try { skill = parse(text); }
                catch (e) { return unchanged('msg.' + input + ' is not a SKILL.md: ' + e.message); }
            }
            kept.set(KEY, text).then(() => { if (skill) showSkill(skill); else showNone('empty'); done(); }, done);
        });

        const onStarted = () => show(state);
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
