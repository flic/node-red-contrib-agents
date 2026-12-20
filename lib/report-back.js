'use strict';
// report_back (0.21.0): how a specialist hands a question back to the dispatcher that owns it. The
// agent gets the tool, and a few lines in its prompt, only when the message comes from such a
// dispatcher (msg.dispatch.mode 'owned'); on its own the agent is as before. The call ends the run
// (lib/agent-loop.js endTurn): the specialist's answer is what it found and what is missing, and the
// dispatcher decides who takes the rest.

const REPORT_BACK = 'report_back';

// After the instructions, for a question from a dispatcher.
function ownedPrompt(dispatcher) {
    return '\n\n## From a dispatcher\n'
        + 'This question comes from ' + (dispatcher || 'a dispatcher') + ', which coordinates several specialists and '
        + 'owns the answer. When you can answer it with your tools, answer as usual. When part of it lies outside '
        + 'what you can do, or needs another specialist, call ' + REPORT_BACK + ' with what you found and what is '
        + 'missing, instead of guessing: the dispatcher decides who takes the rest. Do not call it to ask for '
        + 'permission or for a detail only the person who asked can give: answer and ask them.';
}

function clean(v) {
    return typeof v === 'string' ? v.trim() : '';
}

// The text a report is, as an answer: what was found, then what is missing.
function reportText(r) {
    return [clean(r && r.done), clean(r && r.missing)].filter(Boolean).join('\n\n');
}

// report_back as a tool source (lib/tool-source.js). onReport gets { done, missing }.
function reportBackSource(onReport) {
    return {
        label: 'dispatcher',
        list: async () => [{
            name: REPORT_BACK,
            description: 'Hand the question back to the dispatcher: what you found, and what is missing that '
                + 'you cannot do with your tools or that needs another specialist. Ends your turn.',
            inputSchema: {
                type: 'object',
                properties: {
                    done: { type: 'string', description: 'What you found or did, in the language of the question' },
                    missing: { type: 'string', description: 'What is still missing, and which kind of help it needs' }
                },
                required: ['missing']
            },
            readOnly: true,
            openWorld: false,
            always: true
        }],
        call: async (name, args) => {
            const r = { done: clean(args && args.done), missing: clean(args && args.missing) };
            if (name !== REPORT_BACK || !r.missing) {
                return { isError: true, content: [{ type: 'text', text: 'Say what is missing in "missing".' }] };
            }
            if (typeof onReport === 'function') onReport(r);
            return { content: [{ type: 'text', text: 'Reported to the dispatcher.' }], endTurn: { text: reportText(r), data: r } };
        }
    };
}

module.exports = { REPORT_BACK, ownedPrompt, reportText, reportBackSource };
