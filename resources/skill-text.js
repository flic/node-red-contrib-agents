// What a SKILL.md must hold for an agent to use it: the same rules as the Skills tab of the MCP Server node
// (node-red-contrib-mcp-server, resources/skill-text.js). One source for the node and the editor, so a
// text the editor accepts is one the agent gets:
//   - editor: <script src="resources/@frtnbach/node-red-contrib-agents/skill-text.js"> → window.ftbAgentSkillText
//   - runtime/tests: require('../resources/skill-text')
// The YAML parser (js-yaml) is handed in: the editor gets it from the Skill node's admin route.

(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) { module.exports = factory(); }
    else { root.ftbAgentSkillText = factory(); }
}(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const MAX_DESCRIPTION = 1024;     // the Agent Skills specification
    const MAX_BYTES = 1000 * 1000;    // SKILL.md in Claude

    // The text, its frontmatter and what follows it. Throws with what is wrong.
    function read(source, yaml) {
        const text = String(source || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim() + '\n';
        const parts = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*\n([\s\S]*)$/.exec(text);
        if (!parts) throw new Error('it must start with frontmatter: a line ---, name and description, and a line --- again');

        let frontmatter;
        // JSON_SCHEMA: no dates or other types that JSON, which the entry is sent as, cannot hold.
        try { frontmatter = yaml.load(parts[1], { schema: yaml.JSON_SCHEMA }); }
        catch (e) { throw new Error('the frontmatter is not valid YAML: ' + (e.reason || e.message), { cause: e }); }
        if (!frontmatter || typeof frontmatter !== 'object' || Array.isArray(frontmatter)) {
            throw new Error('the frontmatter must have name and description');
        }

        const name = frontmatter.name, description = frontmatter.description;
        if (typeof name !== 'string' || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || name.length > 64) {
            throw new Error('name must be text of 1-64 lowercase letters, digits and single hyphens between them');
        }
        if (name === 'anthropic-skills') throw new Error('the name anthropic-skills is reserved');
        if (typeof description !== 'string' || !description.trim()) {
            throw new Error('description is needed, as text: it is what the model chooses the skill by');
        }
        if (description.length > MAX_DESCRIPTION) throw new Error('description is longer than ' + MAX_DESCRIPTION + ' characters');
        if (!parts[2].trim()) throw new Error('there is no text after the frontmatter');
        if (new TextEncoder().encode(text).length > MAX_BYTES) throw new Error('it is larger than 1 MB');
        return { text, frontmatter, body: parts[2].trim() };
    }

    // What is wrong with it, or ''.
    function problem(source, yaml) {
        try { read(source, yaml); return ''; } catch (e) { return e.message; }
    }

    // A SKILL.md of the three fields a Skill node had before 0.33.0.
    function compose(o, yaml) {
        const line = (key, value) => {
            const v = String(value || '').trim();
            // Plain when YAML reads it back as it was, otherwise in quotes.
            let plain = false;
            try { plain = yaml.load(key + ': ' + v, { schema: yaml.JSON_SCHEMA })[key] === v; } catch { /* quotes */ }
            return key + ': ' + (plain || !v ? v : JSON.stringify(v));
        };
        return '---\n' + line('name', o.name) + '\n' + line('description', o.description) + '\n---\n\n'
            + String(o.instructions || '').trim() + '\n';
    }

    // The name a text gives, also when something else in it is wrong; '' without one.
    function nameOf(source) {
        const front = /^\uFEFF?\s*---[ \t]*\r?\n([\s\S]*?)\r?\n---/.exec(String(source || ''));
        const m = front && /^name:[ \t]*(.*?)[ \t]*\r?$/m.exec(front[1]);
        return m ? m[1].replace(/^(["'])(.*)\1$/, '$2') : '';
    }

    return { read, problem, compose, nameOf };
}));
