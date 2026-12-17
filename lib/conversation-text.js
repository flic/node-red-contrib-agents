'use strict';
// What the Conversation nodes write for the agent and to the person, per language, and the reply
// protocol: how an agent answers with a reaction, or not at all. Moved from
// node-red-contrib-spectrum 0.1 (strings.js, messages.js), which had them from spectrum-gateway,
// where they were worked out against real conversations. The channel brings the tapbacks in as
// text; what an agent may answer with lives here, next to the parser that reads it.

const TEXT = {
    sv: {
        reset: 'Kontexten är rensad. Nästa meddelande börjar om.',
        notes: notes => 'Du har skickat följande till personen sedan förra svaret, utan att de bad om det. ' +
            'De kan syfta på det:\n' + notes.map(n => `- ${n}`).join('\n'),
        protocol: '[Reaktioner: personen kan svara med en reaktion (👍 👎 ❤️ 😂 ‼️ ❓) i stället för att skriva. ' +
            'Den når dig som emojin följd av [reaction to: …] med vad den satt på. Tolka den mot det du själv skrev: ' +
            '👍 på en fråga är ett ja, 👍 på ett besked är ett tack. En rad som börjar med [reply to: …] svarar på just ' +
            'det meddelandet. Du kan själv reagera på personens senaste meddelande: inled svaret med exakt [reagera: 👍] ' +
            'och skriv resten efteråt, eller inget mer. Behövs inget svar alls, svara med enbart ordet TYST, så ' +
            'skickas ingenting.]'
    },
    en: {
        reset: 'The context is cleared. The next message starts over.',
        notes: notes => 'You have sent the following to the person since your last answer, without them asking. ' +
            'They may refer to it:\n' + notes.map(n => `- ${n}`).join('\n'),
        protocol: '[Reactions: the person can answer with a reaction (👍 👎 ❤️ 😂 ‼️ ❓) instead of writing. ' +
            'It reaches you as the emoji followed by [reaction to: …] with what it was put on. Read it against what you ' +
            'wrote: 👍 on a question is a yes, 👍 on a statement is a thanks. A line starting with [reply to: …] answers ' +
            'that message. You can react to the person\'s last message yourself: start the answer with exactly ' +
            '[react: 👍] and write the rest after it, or nothing more. When no answer is needed at all, answer with ' +
            'only the word SILENT, and nothing is sent.]'
    }
};

function text(lang) {
    return TEXT[lang === 'en' ? 'en' : 'sv'];
}

// A reaction only as a marker first in the answer: a marker in the middle of a sentence is text, so
// the agent can write about the feature without triggering it.
const MARKER = /^\s*\[(?:reagera|react):\s*([^\]\s]{1,16})\s*\]\s*/u;
// Nothing at all to send, for a tapback that needs no answer. Without it the agent answers "okay!"
// to every thumbs up.
const SILENT = /^\s*(TYST|\(tyst\)|SILENT|\(silent\))\s*$/iu;

// { react, text }: react the emoji or null, text '' when nothing is to be sent.
function parseReply(raw) {
    const str = raw === undefined || raw === null ? '' : String(raw);
    const match = MARKER.exec(str);
    const react = match ? match[1] : null;
    const rest = match ? str.slice(match[0].length) : str;
    return { react, text: SILENT.test(rest) ? '' : rest.trim() };
}

module.exports = { text, parseReply, LANGUAGES: Object.keys(TEXT) };
