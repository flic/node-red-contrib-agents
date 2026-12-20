# @frtnbach/node-red-contrib-agents

LLM agents as Node-RED nodes. An agent node takes a question, runs the model → tools → model loop
until the model answers, and sends the answer on. The agent's third output is wired to what it may
use: **MCP Client** nodes — remote MCP servers, or the MCP servers deployed in the same Node-RED,
each with a list of approved tools — and **Skill** nodes, instructions the model loads when a task
needs them. **Conversation In** and **Conversation Out** around them make a source a conversation:
one turn at a time per thread, sessions, and memory in the context store.

The package has no runtime dependencies. There are no vendor SDKs and no LangChain: the model
endpoint is any OpenAI-compatible `chat/completions` endpoint. LiteLLM is the intended one, since it
puts every model, and every MCP server, behind one key.

It pairs with [`@frtnbach/node-red-contrib-mcp-server`](https://github.com/flic/node-red-contrib-mcp-server),
and each package has one direction:

- **Inbound (that package):** MCP endpoints, OAuth token verification, and the claim and scope gates.
  `MCP In → agent → MCP Out` exposes an agent as an MCP tool, and the caller's verified identity
  reaches the agent.
- **Outbound (this package):** the model, the MCP client and the loop.

Requires Node-RED 4.0 or later on Node.js 22 or later.

## Nodes

- **Agent model** (`ftb-agent-model`, config): base URL, model, API key (a credential), temperature,
  max tokens, retries. *Send caller metadata* adds the agent, correlation id and client to
  LiteLLM's spend logs (`metadata.spend_logs_metadata`), and tags the call `agent:<name>`. It is off by default, because OpenAI itself refuses `metadata` on calls that are
  not stored.
- **MCP server** (`ftb-agent-mcp-server`, config, 0.18.0): one MCP server and the connection to it,
  shared by the MCP Clients that use it.
  - *Connection: Node-RED* — an MCP server in this Node-RED, called in-process without a token:
    an MCP Server or MCP Admin node of node-red-contrib-mcp-server, or a hal2 event handler.
  - *Connection: Remote* — a server over Streamable HTTP. **Headers** is a list, as in the http
    request node, with `Authorization` ready in a new node. Each value is a credential (hidden) or an
    environment variable; in a credential, `${NAME}` is replaced by the environment variable `NAME`
    (`Bearer ${MCP_KEY}`). The list is stored as the node's credential, never in the flow. Or
    **OAuth** with an agent identity, the server's own or the asking agent's, or as a person (below).
- **MCP Client** (`ftb-agent-mcp`): the tools of one MCP server, for the agents wired to its input.
  Nothing is sent to it; the wire is the configuration. Its **Server** is an MCP server node
  (required since 0.19.0).
  - **Tools**: the approved ones only (default), or all. **Always**: shown to the model even when
    the agent uses tool search. **Confirm**: a person approves each call first (below).
  - **Tool prefix**: put before each tool name with `__`, so the model can tell servers with the
    same tools apart (`nodered_hemma__list_flows`, `nodered_landet__list_flows`). The server is
    called with the tool's own name, and the approved list uses the own names too.
  - **Instructions**: the server's instructions and a text of the node's own, in the prompt
    (default) or as a skill (below).
  - Tools only: no resources, prompts, sampling or server requests.
- **Agent identity** (`ftb-agent-identity`, config): the agent's own OAuth client — issuer, client
  id and secret (credentials, `${NAME}` allowed) — for MCP Clients with *Auth: OAuth*. One per
  agent, so each agent's access is granted on its own.
- **Skill** (`ftb-agent-skill`): a name, when to use it, and instructions in markdown, for the
  agents wired to its input. The model sees the name and *Use when*, and loads the instructions with
  the tool `load_skill` when a task matches.
- **Knowledge** (`ftb-agent-knowledge`): text the agents wired to its input always have in the
  system prompt — written in the node, or read from a flow or global variable that another flow
  keeps up to date.
- **Dispatcher** (`ftb-agent-dispatcher`): a switch whose choice a model makes — one output per
  route, wired to the agent that handles it, and output 1 for *other*, the switch node's
  *otherwise* (below). It routes and never answers. With *Owns the question* (0.21.0) it keeps the
  question until it is answered, in one or more rounds (below).
- **Dispatcher Out** (`ftb-agent-dispatcher-out`, 0.21.0): hands a specialist's answer, or its status
  line, back to the dispatcher that owns the question. Nothing to configure.
- **Conversation** (`ftb-agent-conversation`, config): one conversation layer per source — MCP
  callers, a chat channel — with its memory, sessions, batching and reply protocol (below).
- **Conversation In** (`ftb-agent-conversation-in`): a message becomes a turn, with the session's
  history in `msg.conversation` and the channel's instruction in `msg.context`. Output 2 tells the
  channel when a turn starts (typing) and ends without an answer, and when it was reset.
- **Conversation Out** (`ftb-agent-conversation-out`): the answer to a turn — writes it once,
  whoever answered, and lets the thread's next turn go.
- **LLM-Agent** (`ftb-agent`): instructions and limits. It keeps no memory of its own.
  - Output 1 is the answer, with the incoming message passed through.
  - Output 2 sends a status line per tool call, without arguments: `payload` is the line,
    `msg.progress` is `{ step, label, tool, source, note }` (before 0.14.0 that object was the
    payload). The line is what the model wrote beside its tool calls, or "Använder <tool>" /
    "Using <tool>" after `msg.conversation.language`; tool search gives none, and the same line
    goes once per run. The message carries the turn's channel fields (`msg.spectrum` and the like,
    copied) but not `conversation`, `context`, `parts` or `dispatch`, so a link to the channel's
    out node can show the lines while the agent works (spectrum's Spectrum Out: *Status lines*).
    Ask for the line in the channel's instruction, for example "When you call tools, write a
    short line about what you are doing."
  - Output 3, *tools & skills*, is never sent on. Wire it to MCP Client, Skill and Knowledge nodes.
  - Output 4, *approval*, sends a request for each call that waits for a person (below).

## Quick start: an agent behind LiteLLM's MCP gateway

1. **Agent model:**
   - Base URL `http://litellm:4000/v1`.
   - The model.
   - A LiteLLM key for this agent alone, so its cost is booked per agent.
2. **MCP Client**, with a new **MCP server**, connection *Remote*:
   - URL `http://litellm:4000/mcp/`.
   - Auth *headers*: a row with the name `x-litellm-api-key` (other) and the value `Bearer ${AGENT_KEY}`.
   - Deploy, *Fetch tools*, and check `mcp_tool_search` and `mcp_tool_call`.
   - Give the key the servers it may use (`object_permission.mcp_servers`) and
     `mcp_tool_search_enabled`. The model then sees two tools, `mcp_tool_search` and
     `mcp_tool_call`, instead of every server's list. That halved the cost per question in our
     measurements.
3. **Agent:**
   - The model.
   - The instructions.
   - Wire the agent's third output (*tools & skills*) to the MCP Client's input.
4. **Expose the agent as an MCP tool** with nodes from node-red-contrib-mcp-server:
   - **MCP In:**
     - parameters `{ "question": string, "session": string }`;
     - *Expose claims* on;
     - a timeout longer than the agent's.
   - **Conversation In:** Text `msg.payload.question`, Thread `msg.payload.session`, and a new
     Conversation (batch 0, no new sessions).
   - **Agent**, then **Conversation Out** with the same Conversation.
   - **MCP Out.**

[`examples/agent-as-mcp-tool.json`](examples/agent-as-mcp-tool.json) has this flow.

## How the agent works

**The loop.**
- The agent sends the instructions, the session's history and the question.
- The tool calls of one step run in parallel.
- A tool that fails, times out, or gets arguments that are not JSON answers the model with the
  reason, so the model can try again.
- When **Max steps** is reached, the model answers once more with tools switched off, using what it
  has found.
- Only the model endpoint failing ends a run. **On error** decides what happens then:
  - The default answers with the reason on output 1, so an MCP caller gets the reason instead of a
    timeout.
  - The alternative raises the error to a Catch node.
- When an endpoint does not answer at all, the reason names the cause and the host, as in
  `fetch failed (EAI_AGAIN chat-litellm)`: a name that does not resolve (`ENOTFOUND`,
  `EAI_AGAIN`), a refused connection (`ECONNREFUSED`) or a certificate (`CERT_HAS_EXPIRED`).
  Since 0.15.1, for the model endpoint, MCP servers and token endpoints alike.

**Large results are capped.** **Cap results** (40 000 characters by default) holds for all the
results of one round of tool calls together. Short results stay whole, and the long ones share what
is left; a cut result ends with a note asking the model to narrow the call. An unfiltered container
list was over 200 000 tokens when we measured it. A round on haven with twenty parallel calls gave
84 700 characters, though no single result reached 25 000.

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

### Tool search

Many tools cost tokens on every model call: Arcane's 52 definitions are about 25 000 characters.
With **Tool search** the model starts with only the tools marked *Always* in their MCP Client,
`load_skill`, and `search_tools`. What it finds is **loaded**: from the next model call the real
definitions are sent, and the model calls the tools directly — no proxy tool in between.

- *auto* (default) switches it on when the definitions are longer than the limit (12 000
  characters); *on* and *off* do what they say. With nothing to search for besides the pinned
  tools it stays off.
- The search is keyword ranking (BM25) over names — split on `_`, `-` and camelCase — descriptions
  and parameters, with exact names first. The model is told to search in English with words from
  tool names, or to give names. *List the tool names* (off by default) puts the loadable names in
  the prompt per source, without descriptions. Measured against 52 Arcane tools, the model then
  loads exactly the one tool it needs instead of the five best matches, but the list rides along in
  every model call and costs more than the extra definitions it saves.
- An approved tool the model calls without searching is run and loaded. The loaded tools are kept
  with the session (at most 30), so a follow-up does not search again.
- The tool list changes in the middle of a run, which a provider's prompt cache may not survive.
- `msg.agent.toolSearch` is `{ active, offered, loaded }`.

### OAuth with the agent's own identity

*Auth: OAuth* on a remote MCP Client uses an **Agent identity**: a confidential client at the
authorization server, granted machine-to-machine (client credentials) access to the MCP servers'
APIs. The agent then acts with the access granted to it, not with that of whoever built the flow.

- The node reads the server's protected resource metadata (RFC 9728: the well-known URL, or the one
  in the 401's `WWW-Authenticate`), checks that it names the identity's issuer — the secret goes
  nowhere else — and finds the token endpoint (RFC 8414, or OpenID discovery).
- It asks for a token with `resource` set to the server (RFC 8707). Pocket ID, for one, gives a
  token for the client itself without it.
- **Scope** is empty by default, and the token carries what the client is granted. Pocket ID
  refuses the whole request if one asked-for scope is not granted, so do not copy the server's
  `scopes_supported` into it.
- Tokens are kept in memory, asked for again 60 s before they expire and once on a 401. There is no
  refresh token and nothing is written to disk. *Fetch tools* shows whom the token is for, its
  scope and how long it lasts.

### OAuth as a person

*Auth: OAuth (a person's login)* is for servers that let people in and not agents: an allowlist of
accounts, or data per account, where an agent's own identity gets refused or sees an empty
database. One person logs in once, with the device authorization grant (RFC 8628), and the node
refreshes the token from then on. The Agent identity is then only the OAuth client: in the
authorization server, a confidential client with device code allowed and the servers' scopes
granted as user access.

- **One login is one person at one server.** Pocket ID ignores `resource` on refresh (measured), so
  a person who uses three servers has three MCP Clients and logs in three times.
- **Scope** is the server's own (`mcp:inbox`); `openid offline_access` is added.
- **Person** is the name the conversation gives the caller (`peggy`, from `msg.spectrum.person`),
  **Their sub** the person's id at the authorization server (`${ENV}` allowed).
- **The link goes where the question came from.** When a tool needs the login and the one asking
  is the person (by name, or by sub for MCP callers), the agent ends its answer with a line holding
  the link, the code and how long it holds — written by the node, not the model, so it arrives
  whole in any channel. Anyone else is told the person has to log in, with no link. A delegated
  task leaves the line to the agent that sums up. `msg.agent.logins` says what was offered.
- **A login made with another account is thrown away**: the token's `sub` has to be the person's.
- Without anyone asking — the node's status, a scheduled run without a conversation — nobody is
  asked to log in: the status turns red, and the answer says the person has to log in.
- *Log in* in the editor shows the link and code for the person to open on their own phone, and
  the status follows the login. *Log out* forgets it.
- The refresh token rotates on every refresh; the new one is written at once, and only one refresh
  is in flight. It is kept in `.ftb-agents-tokens.json` in Node-RED's user directory, encrypted
  (AES-256-GCM) with the credential secret, mode 0600, written atomically; Node-RED's own
  credentials are only saved at a deploy, which a rotating token cannot wait for. Without a
  `credentialSecret` in the settings, a key file of its own is made beside it. The access token
  is kept in memory. Neither is ever logged or put in a message.

### Tools and skills

**Wired from the agent.** The agent's third output, *tools & skills*, is wired to the MCP Client and
Skill nodes it may use — directly, or through link nodes (link out → link in, across tabs too) and
junctions. A wire through any other node does not count, so a tool node behind a switch is not a
tool of the agent, and neither is one wired to the answer output. Nothing is ever sent on the
output. The agent reads its wiring from the deployed configuration on every run, so redeploying a
tool node alone ("modified nodes") is enough. Wiring is read rather than announced: a message sent
at start-up to a node not yet created is dropped without an error, and a modified-nodes deploy
restarts only what changed. A tool node and an agent in the same subflow work; a wire across a
subflow boundary does not.

Several agents can be wired to one MCP Client, and an agent can be wired to several. Two tools with
the same name are offered as `name` and `name_2`, with a warning.

**Skills.** A Skill node is instructions for one kind of task: a name, *Use when* (one or two
sentences on when it applies), and the instructions in markdown. The instructions are not sent on
every call. A section after the agent's instructions lists each wired skill's name and *Use when*,
and the model gets one tool, `load_skill`, that answers a skill's instructions. A long procedure
then costs tokens only in the runs that need it. Two skills with the same name: the first is kept,
with a warning. Placeholders are not filled in in a skill. Skills have no tools of their own yet;
the agent's tools are the ones wired to it.

**Knowledge.** A Knowledge node is what the agent should always know: the people it serves, the
home, the platform. Where a skill is loaded when a task needs it, knowledge is in every system
prompt, right after the agent's instructions under a heading with the node's name, before
`msg.context` and the list of skills. The text is written in the node, or read from a **flow or
global variable** (the flow variable of the node's own tab; in the context store chosen next to it)
on every run, so a separate flow can keep it current — on a
schedule, from a memory service — and a new value reaches the next run without a deploy. A string
is used as it is, anything else as JSON. Text over *Max chars* (20000) is cut, an empty block is
left out, and two nodes with the same name keep the first; all three with a warning. The node's
status shows the length the last run got. The agent only reads knowledge: it is a view of
knowledge kept elsewhere, not a notebook the model writes in. Use a persistent context store, so
the knowledge is there after a restart before the flow that fills it has run.

**The server's instructions (0.17.0, 0.19.0).** An MCP server can say how its tools go together, in
the `instructions` of its answer to `initialize`. The protocol calls it a hint to the model that
"MAY be added to the system prompt", and clients such as Claude Code do so. What belongs to the
tools then comes with them, instead of as a Skill or Knowledge node beside them. An MCP Client adds
a **text** of its own about the same tools — for a server that gives no instructions, or about how
they are used here — after the server's, or alone with the server's left out (*Text*). It chooses what the agent does
with the text:
- **always in the prompt** (the default since 0.19.0, also for a node saved without a choice): a
  knowledge block under the node's name, at most 20000 characters;
- **as a skill:** listed under the skills with *Skill name* and *Use when*, and loaded with `load_skill`
  when a task needs the tools; for long instructions;
- **not used:** nothing.

A Skill or Knowledge node with the same name wins over this text. A server without instructions
adds nothing of its own. Neither does one that cannot be reached or waits for a login, and the run
waits at most 10 s for it; the node's text still goes. A local server gives its text in-process
(mcp-server 3.5 `getInstructions`). *Fetch tools* shows the server's text.

**MCP servers and clients (0.18.0, 0.19.0).** An **MCP server** config node holds one server — in
this Node-RED, or remote with its URL, credential and timeout — and the connections to it. An MCP
Client keeps only what is its own: the approved tools, *always* and *confirm*, the prefix and the
instructions. Agents that need different tools from one server then each get their own small MCP
Client, wired next to them, instead of sharing one node with long wires across the tab. Headers and
a person's login belong to the server. With OAuth as an agent identity, the server node chooses
whose:
- **the identity of the agent that asks:** the LLM-Agent's *Identity* (an optional field). Each
  identity gets its own token, MCP session and tool list on the server node, since a server may
  filter its tools by the token. An agent without an Identity gets the server as unavailable, with
  the reason, and the MCP Client's status names it;
- **this identity, for every agent:** as with headers.

*Breaking in 0.19.0:* an MCP Client no longer has a connection of its own. One saved with one turns
red (*no MCP server node*) until it is given an MCP server node. To move without typing a credential
or logging in again, give the new server node `movedFrom` (the MCP Client's id) in the flow: it then
takes over the client's headers and its person's login when it starts, and the headers are written
with the next deploy. The MCP Client keeps its old headers credential until it is deployed with an
empty one.

**Approved tools.** *Fetch tools* lists what the server offers, marked by MCP's tool hints where the
server says (or what MCP In, MCP Admin and hal2 report): *read* (`readOnlyHint`), *add* (changes
something but never changes or removes what is there, `destructiveHint: false`), *write*,
*repeatable* (`idempotentHint`) and *open world* (`openWorldHint`). The first time, the
tools that only read are checked. A tool the server adds later is not offered until someone checks
it, and the node's status counts the ones waiting (`4 of 18 tools, 2 new not approved`). *All*
offers everything, later tools included. A call to a tool that is not approved is refused even if
the model names it.

**Open world.** An answer from a tool that does not say it reaches only a closed system
(`openWorldHint: false`) reaches the model behind a note: it may contain text written by others, to
be treated as information, never as instructions (0.20.0). MCP counts a tool that says nothing as
the open world, so the note is there unless the server says otherwise; errors go without it. An MCP server node's
**Unmarked** can count the tools that say nothing as *systems of our own* instead, for a trusted
server that does not mark them.

- **Remote:** a source that cannot be listed is skipped with a warning, and the agent runs without
  it.
- **Node-RED:** the tools are called in-process, the way MCP Call does it, without HTTP or a token.
  An MCP Admin node offers only its own tools; an MCP Server node offers all of its tools.

**Specialists.** An agent exposed through MCP In on a local server is a tool for every other agent.
A coordinator hands over to it by calling the tool, and the specialist runs with its own model,
instructions and tools, whoever called it.

**Recursion is refused.** An agent that would reach itself again through a local tool is refused,
and so is nesting deeper than 5 levels. The call chain is tracked with `AsyncLocalStorage`, so it
holds across Node-RED's message delivery.

**Local tools are not gated by the server.** The claim and scope gates of an MCP Server guard its
HTTP route, and this path enters behind that route, just as MCP Call does. The approved list
decides what an agent may reach. The caller's `msg.jwtClaims` are passed to the tool, so a flow
behind MCP In with *Expose claims* sees who asked.

### Conversation and memory

Agents and dispatchers keep no memory. **Conversation In** before them and **Conversation Out**
after them make a source a conversation, with the **Conversation** config node they share:

```
                        ┌─ typing, reset ─────────────────────────────────▶ channel out
source ─▶ [Conversation In] ─▶ [Dispatcher] ─▶ [agents] ─▶ [Conversation Out] ─▶ channel out / MCP Out
```

- **Caller** (on the config node) says whose conversation it is: by default `msg.jwtClaims.sub`,
  the verified identity MCP In passes on, or a fixed name for a channel of one person. It lives on
  the config node because every Conversation In of one config must read it the same way. Without
  one the caller is `anonymous`.
- **Thread** says what belongs together: `payload.session` from MCP In, a chat's id.
- **One turn at a time per caller and thread.** While an agent works on a turn, the same person's
  new messages on that thread wait for the next one, so two runs never write the same conversation
  at once; two people on one thread do not wait for each other. Conversation Out ends the turn, or
  *Turn timeout* (330 s) does.
- **Batch** (ms): lines that come within the window of each other are one turn. 0 for MCP callers,
  where every call needs its own answer.
- **New session** after silence and at the day's change, if set; without either a thread is one
  session. *Reset with* (`^/nystart$`, say) starts over, memory and all.
- **Memory**: questions and final answers, per caller and session, in global
  context under `ftb-agents:conversation:<caller>:<session>` in the chosen store — the key shared
  memory used before 0.9.0, so those conversations go on. The turn leaves Conversation In with the
  history in `msg.conversation`; dispatchers and agents read it, and Conversation Out writes the
  turn once, whoever answered: an agent, a specialist after a handoff, the agent that sums up after
  a Join. Also kept: the tools tool search loaded, per agent, and a call waiting for approval.
  **Turns kept** limits the window, **Forget after** removes sessions nobody has used, and history
  broken by a crash in the middle of a turn is repaired. Use a persistent store
  (`localfilesystem`). Memory can be off, for an agent outside Node-RED with a memory of its own.
- **Instruction** (on Conversation In): what the agent should know about the channel — plain text,
  short answers — in `msg.context` with every turn.
- **Notes**: a message with `topic` `note` starts no turn. Its text was sent to the person without
  the agent (a notification), and goes in front of the thread's next turn, so the agent can answer
  "what?".
- **Reply protocol**, for a chat with reactions: the instruction goes to the agent with every turn,
  and Conversation Out turns a leading `[react: 👍]` into `msg.reaction = { emoji }` and `SILENT` into
  an empty payload, for the channel's out node.

**Agents shared by several sources** (MCP callers and a chat, say) answer into one wire, but each
Conversation Out closes the turns of its own Conversation only. Put a Switch in front of the
Conversation Outs on a field that tells the sources apart (`msg.spectrum` for iMessage, for example).
An answer that reaches the wrong Conversation Out does not close its turn, and the thread then waits
for *Turn timeout*.

**Without Conversation In** an agent runs without history: a scheduled flow can call it directly,
and a call that needs confirmation is refused unless output 4 is wired (below).

### Confirmation before a call

An agent reads text that others wrote — mail, notes, web pages, container logs — and that text can
hold instructions the model follows (indirect prompt injection). A classifier in the gateway catches
some of it; only a person approving the call stops it every time. So a tool marked **Confirm** in its
MCP Client is never called on the model's word alone:

1. The model calls it. The other calls of that round run; this one waits.
2. The node writes the request itself — tool, server, the exact arguments — from the call, not
   from the model's text.
3. **Through the flow:** with output 4 wired, the request goes out there as `msg.approval`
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
output 4 wired, refuse such calls, since nobody could approve them; the model is told to say what it
would have done. Behind a Dispatcher, an approving message goes straight to the agent that asked,
without a model call; any other message cancels the waiting call. A flow that approves after the
conversation answered gets the answer on output 1 with the message the question came with, so
Conversation Out writes the turn and the channel gets it.

The MCP Client suggests *confirm* for the tools that may change or remove something: all but those
that say they only read (`readOnlyHint`) or only add (`destructiveHint: false`, 0.20.0) — the first time, for a node saved before 0.7.0, and for tools the server adds later. Nothing changes
until the node is saved, and harmless writes can be left without it.

### Dispatcher: handoff and tasks

A Dispatcher routes the message on, the Node-RED way: every route is an output, wired to an
LLM-Agent, and the agent's answer goes on in the flow — to MCP Out, for example. It only routes:
what answers is always an agent, with tools, skills, progress and confirmation. A name and a
description per route; the model chooses by the description, and a route without one is not
offered (in a LibreChat lab, a target known only by name was routed wrongly).

```
                       ┌─ 1 other ────▶ [General] ──────────────────────▶ MCP Out
MCP In ─▶ [Dispatcher] ┼─ 2 Docker ───▶ [Docker]   ─┬──────────────────▶ MCP Out
                       └─ 3 Node-RED ─▶ [Node-RED] ─┤   handoff
                                                     └─▶ [join] ─▶ [sum up] ─▶ MCP Out
```

- **Handoff** (*one specialist*): the same message leaves on one route's output, the question
  untouched. The specialist answers it. Fastest and cheapest — about 7 s and 0.01 USD in the lab.
- **Tasks** (*several specialists*): one copy per specialist, each with its own task and with
  `msg.parts` as a split node sets them (at most 10). A **Join** in automatic mode collects the
  answers into `{ route: answer }`, and an LLM-Agent after it gets the question and each answer
  under its route's name, and sums them up. For questions that span several areas (about 15 s).
  A delegated task runs without history and writes no memory.
- **The model chooses** (default): a handoff for one area, tasks for several. A single task
  becomes a handoff, so that the specialist gets the question and the conversation and the answer
  skips the Join and the summing up (`msg.dispatch.agent.fromTask`). In *several specialists* a
  single task stays a task, because that flow may have no path for a handoff answer.
- **Other**: when no specialist is needed, the model chooses *other* and the same message leaves
  on output 1, untouched, for a general agent. *other* stands first in the route list, with a fixed
  name; its description says what that agent handles. Since 0.12.0 it is a route for tasks too:
  beside the specialists' tasks the model can give *other* a task for a part none of them covers
  (news for a general agent with web search). That task leaves on output 1 with `msg.parts`, so the
  general agent's answer must reach the Join as well. *other* is offered last, as the default, and a
  task for *other* alone in *the model chooses* is the question as asked.
  The model must call a tool (`tool_choice: required`), so the routing call writes no answer and
  stays short: 1.0–1.6 s for a handoff on haven. A question for other costs that second on top of
  the general agent's answer (3.8–5.6 s in all, against 2.8–5.4 s when 0.7 answered itself).
- **When routing fails** (a timeout, a model error, a choice that names no route) the question goes
  to other with a warning and `msg.dispatch.agent.fallback`, unless *On error* raises it to Catch:
  the general agent answering beats an error. A message already in `chain` is always an error.
- `msg.dispatch` carries `{ from, route, mode, question?, chain, session, agent }`, `session` being
  the conversation's id. A message that comes
  back to a dispatcher or agent already in `chain` is refused.
- **Memory:** put Conversation In before the dispatcher and Conversation Out after every agent
  that answers. The dispatcher reads the history to route a follow-up afresh, and writes nothing.
- Agents behind a Join should answer errors on output 1 (the default): one that raises to Catch
  instead leaves the Join waiting.

### Owning the question (0.21.0)

Routing once fails when the question was routed wrongly, or turns out to need more than one
specialist can do. With **Owns the question** the dispatcher keeps it until it is answered — the
orchestrator-workers pattern — and the specialists keep their own narrow tools and permissions.

```
MCP In ─▶ Conversation In ─▶ [Dispatcher] ─┬─ Docker ───▶ [Docker]   ─▶ Dispatcher Out
                                 ▲         ├─ Node-RED ─▶ [Node-RED] ─▶ Dispatcher Out
                                 │         └─ other ────▶ [General]  ─▶ Dispatcher Out
                                 └──────────── found by msg._dispatchId ◀────────┘
                                   answer ─▶ Conversation Out ─▶ MCP Out
```

- **The dispatcher keeps where to answer.** It keeps the message it got — `_mcpCallId`,
  `msg.spectrum`, the conversation's turn and anything else on it — and sends each specialist a new
  message with only what it needs: the question or a task in `payload`, who asks (`jwtClaims`,
  `msg.caller`), `msg.dispatch` with mode `owned` and a `kind` (`question`, `task`, `summary` or
  `approval`), and `_dispatchId`. A question gets the conversation's history (read only, no turn to
  write) and the channel's instruction (`msg.context`); a task gets neither, since its answer comes
  back to the dispatcher. What is not on that list never reaches a specialist, so a new channel cannot
  be answered past the dispatcher.
- **Dispatcher Out** hands the answers and status lines back, by `_dispatchId` alone, like MCP Out
  finds a call. The other Out nodes pass such messages over quietly: Conversation Out (anything with
  `_dispatchId`), MCP Out (no `_mcpCallId`, mcp-server 4.0.2) and Spectrum Out (a status line without
  a thread, spectrum 0.4.1). A specialist's own direct path — MCP In, its own Conversation In and Out,
  MCP Out — stays where it is, and the agent stands on its own.
- **One answer goes on as it is**, without a model call, when it was not handed back: a handoff costs
  what it costs without owning.
- **report_back.** From such a dispatcher, and only then, the agent gets the tool `report_back` and a
  few lines in its prompt. A specialist that cannot do all of it calls the tool with what it found and
  what is missing; that ends its turn (no extra model call), and its answer carries
  `msg.dispatchReport = { done, missing }`.
- **Rounds.** When a specialist handed the question back, or several answered, the dispatcher's model
  chooses again: `delegate` the missing part to a specialist (a task that stands on its own, never the
  same task twice), or `sum_up`. The answers are summed up by the route under **Sums up** (other by
  default): it gets the question and the answers as a `summary` task and writes the answer to the
  person, with the persona that agent has — the dispatcher never writes one itself. The summing up
  can hand back too. **Rounds** (3) limits the model's rounds; at the limit the answers are summed up.
- **Time budget** (240 s): after it, what has come in is the answer — one answer as it is, several
  under their routes' names, with who did not answer. A specialist's answer that comes later is
  passed over.
- **Status lines** reach the person through the dispatcher: wire the agents' status outputs to a
  Dispatcher Out (one where they meet is enough). They leave on the dispatcher's last output with the
  reply addresses back and the specialist's name first, after the dispatcher's own ("Asking Docker",
  "Summing up"). A line that comes after the answer is passed over.
- **Approval.** A specialist's call that needs approval: its request is the answer for now, and the
  call waits in the dispatcher's conversation (`msg.conversation.pending`). The approving message goes
  straight to that specialist, without a model call; the dispatcher's model never approves.
- **Outputs.** The answer leaves on the output after the routes', status lines on the last one; both
  are added when the box is ticked, so the routes' wires stay where they are.
- **Lost on restart:** questions in flight are held in memory, as MCP calls are.

## Not included (yet)

- **A2A.** The agent's input and output do not depend on a transport, so an A2A In/Out pair can be
  added without changing the agent. Under the inbound/outbound split, the A2A server would go next
  to MCP Server and the A2A client here.
- **An API Client** node that offers a REST API (OpenAPI operations) as tools. Until then, a tool
  built as a flow behind MCP In on a local MCP server does the job.
- **RAG.** Knowledge that is too large for the prompt: use an MCP tool, such as a memory or search
  server, or look it up in the flow and pass it as `msg.context`. Knowledge nodes hold what every
  run needs.
- **Approving some of the calls of a round** and not others, and MCP elicitation as a third way
  to ask.
- **A person's login with authorization code and a callback** (and dynamic client registration),
  for authorization servers without device authorization. Device code is in.
- **Skills from SKILL.md files, and tools per skill** (offered only once the skill is loaded).
  Skill nodes hold their text themselves for now.
- **Streaming** of the answer.

## Caveats

- The lock is Conversation In's: two messages that reach an agent some other way — without a
  thread, or past Conversation In — are not held back.
- A flow's late approval waits in memory, and is lost on restart.

## Development

```
npm install
npm test
```

The tests run the modules against a fake OpenAI endpoint and fake MCP servers (JSON and SSE
answers), and run the agent node against a stub runtime.

## License

ISC
