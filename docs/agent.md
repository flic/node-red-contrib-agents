# The agent

**The loop.**
- The agent sends the instructions, the session's history and the question.
- The tool calls of one step run in parallel.
- A tool that fails, times out, or gets arguments that are not JSON answers the model with the
  reason, so the model can try again.
- When **Max steps** is reached, the model answers once more with tools switched off, using what it
  has found.
- **A call that repeats itself ends the run the same way:** the same tool, with the same
  arguments, giving the same result in eight rounds. At five the model gets a note to try something
  else unless it is waiting. When stopped, it is told which call it was and asked to say what is
  missing or was not done, and `msg.agent.repeatedCall` (also in the trace) holds the tool. A result
  that changes starts the count over; equal calls in one round count once. A tool that should be
  called over and over and always answers the same, such as "next track", is stopped after the
  eighth call too.
- Only the model endpoint failing ends a run. **On error** decides what happens then:
  - The default answers with the reason on output 1, so an MCP caller gets the reason instead of a
    timeout.
  - The alternative raises the error to a Catch node.
- When an endpoint does not answer at all, the reason names the cause and the host, as in
  `fetch failed (EAI_AGAIN chat-litellm)`: a name that does not resolve (`ENOTFOUND`,
  `EAI_AGAIN`), a refused connection (`ECONNREFUSED`) or a certificate (`CERT_HAS_EXPIRED`).
  This holds for the model endpoint, MCP servers and token endpoints alike.

**Large results are capped.** **Cap results** (40 000 characters by default) holds for all the
results of one round of tool calls together. Short results stay whole, and the long ones share what
is left; a cut result ends with a note asking the model to narrow the call. An unfiltered container
list was over 200 000 tokens when we measured it. A round with twenty parallel calls gave
84 700 characters, though no single result reached 25 000.

**What is cut can be read.** With *Keep what is cut* (on by default) a result over the cap is
kept whole for the rest of the run, and the note where it was cut names it (`r1`). The model looks in it
with `read_result`: the places that hold a text, or a part from a position, 8 000 characters at a time.
The cap can then be set lower without losing anything. The search is plain text, never a pattern, and a
part of an answer from the open world carries the same note as the answer did. The tool is offered from
the first call, since a tool list that changes in the middle of a run costs the prompt cache. Nothing is
kept between runs, so a call approved in a later message starts without it.

**Instructions are a template.**
- The node fills the placeholders at the start of each run. This is not Node-RED's Mustache, and
  `msg` properties are not available.
- Placeholders: `{{now}}` (`2026-12-07 14:05`), `{{date}}`, `{{time}}`, `{{weekday}}`,
  `{{timezone}}`, `{{user}}` (who asks, see below) and `{{context}}` (`msg.context`: a channel's
  instruction from Conversation In, or knowledge a flow looks up first). Instructions without
  `{{context}}` get the context after them. An unknown placeholder is left as written.
- Times come from the server clock in the system time zone (`TZ`).
- *Prefix the current time* (on by default) puts one line ahead of the instructions:
  `Current time: Monday 2026-12-07 14:05 (Europe/Stockholm).` Switch it off when the instructions
  use `{{now}}` themselves.

**Who asks.** One name, taken in this order (`lib/identity.js`):
1. the conversation's caller, `msg.conversation.caller`, as the Conversation config reads it
   (for example `spectrum.person` from iMessage, `jwtClaims.preferred_username` from MCP);
2. the token's `preferred_username` (`msg.jwtClaims`, with *Expose claims* on MCP In);
3. the token's `sub`.

That name goes to the model endpoint as `user`, fills `{{user}}`, and goes to local tools as the
caller: MCP In puts it in `msg.caller` (mcp-server 3.4 or later), next to `msg.jwtClaims`. Nothing is
looked up or translated; a flow that wants another name sets the caller. Conversation In keeps memory
per caller.

**Correlation.** `msg.correlationId` (or `_msgid`) follows the run into the model call's metadata and
onto the output.

## Tool search

Many tools cost tokens on every model call: one server's 52 definitions were about 25 000 characters.
With **Tool search** the model starts with only the tools marked *Always* in their MCP Client,
`load_skill`, and `search_tools`. What it finds is **loaded**: from the next model call the real
definitions are sent, and the model calls the tools directly — no proxy tool in between.

- *auto* (default) switches it on when the definitions are longer than the limit (12 000
  characters); *on* and *off* do what they say. With nothing to search for besides the pinned
  tools it stays off.
- The search is keyword ranking (BM25) over names — split on `_`, `-` and camelCase — descriptions
  and parameters, with exact names first. The model is told to search in English with words from
  tool names, or to give names. *List the tool names* (off by default) puts the loadable names in
  the prompt per source, without descriptions. Measured against 52 tools of one server, the model then
  loads exactly the one tool it needs instead of the five best matches, but the list rides along in
  every model call and costs more than the extra definitions it saves.
- An approved tool the model calls without searching is run and loaded. The loaded tools are kept
  with the session (at most 30), so a follow-up does not search again.
- The tool list changes in the middle of a run, which a provider's prompt cache may not survive.
- `msg.agent.toolSearch` is `{ active, offered, loaded }`.

## Confirmation before a call

An agent reads text that others wrote — mail, notes, web pages, container logs — and that text can
hold instructions the model follows (indirect prompt injection). A classifier in the gateway catches
some of it; only a person approving the call stops it every time. So a tool marked **Confirm** in its
MCP Client is never called on the model's word alone:

1. The model calls it. The other calls of that round run; this one waits.
2. The node writes the request itself — tool, server, the exact arguments — from the call, not
   from the model's text.
3. **Through the flow:** with output 3 wired, the request goes out there as `msg.approval`
   (`{ id, agent, user, session, calls, text, expiresAt }`), and the run waits up to *Wait for the
   flow* (60 s) for the message to come back with `msg.approval.approved` set. A notification with
   buttons, a dashboard, or two inject nodes can answer. The run's timeout is paused meanwhile.
   Approved, the call is made and the caller gets the answer as usual.
4. **In the conversation:** otherwise, or when nobody answered in time, the agent answers with the
   request and puts the call in `msg.conversation`, where Conversation Out keeps it, for *Valid for*
   (15 min). The caller's next message
   decides: one that matches *Approve with* (`ja`, `yes`, `ok`, `kör`, `godkänn`, … or 👍, with any
   skin tone, at the start) makes exactly the calls that were shown, anything else cancels them — and is answered as a new
   message. Only the same caller in the same session reaches the waiting call.

The model goes on after the call with its result, or with "Not approved by the user". Calls waiting
in one round are approved together. A delegated task, and an agent with neither a conversation nor
output 3 wired, refuse such calls, since nobody could approve them; the model is told to say what it
would have done. Behind a Dispatcher, an approving message goes straight to the agent that asked,
without a model call; any other message cancels the waiting call. A flow that approves after the
conversation answered gets the answer on output 1 with the message the question came with, so
Conversation Out writes the turn and the channel gets it.

The MCP Client suggests *confirm* for the tools that may change or remove something: all but those
that say they only read (`readOnlyHint`) or only add (`destructiveHint: false`) — the first time, and for tools the server adds later. Nothing changes
until the node is saved, and harmless writes can be left without it.
