'use strict';
// Instructions are text with a few placeholders filled per call: {{now}}, {{date}}, {{time}},
// {{weekday}}, {{timezone}}, {{user}} (the caller's sub, when the call came with claims) and
// {{context}} (msg.context, for knowledge fetched by the flow before the agent runs).
// An unknown placeholder is left as written, so a typo shows in the prompt instead of vanishing.

function parts(date, timeZone) {
    const opts = { timeZone: timeZone || undefined, hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'long' };
    let fmt;
    try { fmt = new Intl.DateTimeFormat('en-GB', opts); } catch {
        fmt = new Intl.DateTimeFormat('en-GB', Object.assign(opts, { timeZone: undefined }));
    }
    const p = {};
    for (const { type, value } of fmt.formatToParts(date)) p[type] = value;
    const date8601 = p.year + '-' + p.month + '-' + p.day;
    const time = p.hour + ':' + p.minute;
    return { date: date8601, time, weekday: p.weekday, now: date8601 + ' ' + time,
        timezone: timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone };
}

function stringify(value) {
    if (value === undefined || value === null) return '';
    return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function render(template, vars) {
    return String(template || '').replace(/\{\{\s*([a-zA-Z_][\w]*)\s*\}\}/g, (whole, key) =>
        Object.prototype.hasOwnProperty.call(vars, key) ? stringify(vars[key]) : whole);
}

// The system prompt for one call: the instructions rendered, and — unless switched off — one line
// first saying what time it is, which a model cannot know and gets wrong when it guesses.
function buildSystemPrompt(instructions, { date, timeZone, user, context, prefixTime }) {
    const t = parts(date || new Date(), timeZone);
    const vars = Object.assign({}, t, { user: user || '', context: context === undefined ? '' : context });
    const body = render(instructions, vars);
    if (prefixTime === false) return body;
    return 'Current time: ' + t.weekday + ' ' + t.now + ' (' + t.timezone + ').\n\n' + body;
}

module.exports = { render, buildSystemPrompt, timeParts: parts };
