'use strict';
// Skills: instructions for a particular kind of task, loaded only when the task comes up — the
// Agent Skills pattern. The model sees each skill's name and description in the system prompt,
// and loads the instructions with one tool, load_skill, so a long procedure costs tokens only in
// the runs that need it. A Skill node offers one through node.agentSkill():
//   { name, description, instructions }

const LOAD_SKILL = 'load_skill';

// The skills an agent is wired to, first one kept when two share a name.
function collectSkills(list) {
    const skills = [];
    const warnings = [];
    const names = new Set();
    for (const s of list) {
        if (!s || !s.name) continue;
        if (names.has(s.name)) {
            warnings.push('Two skills are named "' + s.name + '"; the agent gets the first one');
            continue;
        }
        names.add(s.name);
        skills.push(s);
    }
    return { skills, warnings };
}

function oneLine(text) {
    return String(text || '').replace(/\s+/g, ' ').trim();
}

// Added after the instructions, so the instructions can refer to the skills by name.
function skillsPrompt(skills) {
    if (!skills.length) return '';
    return '\n\n## Skills\n'
        + 'Skills are instructions for particular tasks. When a task matches the description of a '
        + 'skill, load it with the tool ' + LOAD_SKILL + ' before you start, and follow it.\n'
        + skills.map(s => '- ' + s.name + ': ' + (oneLine(s.description) || '(no description)')).join('\n');
}

// load_skill as a tool source (lib/tool-source.js), so it goes into the toolset with the rest.
function skillSource(skills) {
    const byName = new Map(skills.map(s => [s.name, s]));
    return {
        label: 'skills',
        list: async () => [{
            name: LOAD_SKILL,
            description: 'Load the instructions of a skill. The skills and when to use them are listed '
                + 'in the system prompt.',
            inputSchema: {
                type: 'object',
                properties: { name: { type: 'string', enum: skills.map(s => s.name), description: 'The skill' } },
                required: ['name']
            },
            readOnly: true,
            openWorld: false, // the skills are this flow's own text
            always: true      // the skills are listed in the prompt; the tool must be there with them
        }],
        call: async (name, args) => {
            const skill = byName.get(args && args.name);
            if (name !== LOAD_SKILL || !skill) {
                return { isError: true, content: [{ type: 'text', text: 'There is no skill named "'
                    + (args && args.name) + '". The skills are: ' + skills.map(s => s.name).join(', ') + '.' }] };
            }
            return { content: [{ type: 'text', text: '# Skill: ' + skill.name + '\n\n' + String(skill.instructions || '') }] };
        }
    };
}

module.exports = { LOAD_SKILL, collectSkills, skillsPrompt, skillSource };
