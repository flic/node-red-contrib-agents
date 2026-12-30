# @frtnbach/node-red-contrib-agents

LLM agents as Node-RED nodes. An agent node takes a question, runs the model → tools → model loop
until the model answers, and sends the answer on. What it may use is chosen in its dialog:
**MCP Client** nodes — remote MCP servers, or the MCP servers deployed in the same Node-RED,
each with a list of approved tools — **Skill** nodes, instructions the model loads when a task
needs them, and **Knowledge** nodes, text it always has. **Conversation In** and **Conversation Out** around them make a source a conversation:
one turn at a time per thread, sessions, and memory in a SQLite database.

There are no vendor SDKs and no LangChain (the runtime dependencies are a YAML reader and, for the Trace
node, OpenTelemetry's own libraries): the model
endpoint is any OpenAI-compatible `chat/completions` endpoint. LiteLLM is the intended one, since it
puts every model, and every MCP server, behind one key.

It pairs with [`@frtnbach/node-red-contrib-mcp-server`](https://github.com/flic/node-red-contrib-mcp-server),
and each package has one direction:

- **Inbound (that package):** MCP endpoints, OAuth token verification, and the claim and scope gates.
  `MCP In → agent → MCP Out` exposes an agent as an MCP tool, and the caller's verified identity
  reaches the agent.
- **Outbound (this package):** the model, the MCP client and the loop.

Requires Node-RED 4.0 or later on Node.js 22.15 or later.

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
    **OAuth** with an agent identity, the server's own or the asking agent's, or with delegated access (below).
- **MCP Client** (`ftb-agent-mcp`): the tools of one MCP server, for the agents that have chosen it.
  Its **Server** is an MCP server node (required since 0.19.0).
  - **Output, events** (0.30.0): the server's state when it changes (`ok`, `login`, `error`), new tools
    to review, and each call an agent makes, by `msg.topic` `server`, `tools` and `call` (below).
  - **Tools**: the approved ones only (default), or all. **Always**: shown to the model even when
    the agent uses tool search; checked from the start for tools the server marks with
    `_meta["anthropic/alwaysLoad"]` (0.26.0). **Confirm**: a person approves each call first (below).
  - **Tool prefix**: put before each tool name with `__`, so the model can tell servers with the
    same tools apart (`nodered_hemma__list_flows`, `nodered_landet__list_flows`). The server is
    called with the tool's own name, and the approved list uses the own names too.
  - **Instructions**: the server's instructions and a text of the node's own, in the prompt
    (default) or as a skill (below).
  - Tools only: no resources, prompts, sampling or server requests.
- **Agent identity** (`ftb-agent-identity`, config): the agent's own OAuth client — issuer, client
  id and secret (credentials, `${NAME}` allowed) — for MCP Clients with *Auth: OAuth*. One per
  agent, so each agent's access is granted on its own.
- **Skill** (`ftb-agent-skill`): a whole `SKILL.md`, for the agents that have chosen it. The model sees
  the name and description in its frontmatter, and loads the rest with the tool `load_skill` when a task
  matches. Written in the node, or — since 0.39.0 — sent to its input by a flow or read from a flow or
  global variable.
- **Knowledge** (`ftb-agent-knowledge`): text the agents that have chosen it always have in the
  system prompt — written in the node, sent to its input by a flow (0.30.0), or read from a flow or
  global variable.
- **Dispatcher** (`ftb-agent-dispatcher`): a switch whose choice a model makes — one output per
  route, wired to the agent that handles it, and one for the *generalist*, the switch node's *otherwise*. It
  never writes an answer, and keeps the question until an agent has answered it. Two modes (0.23.0):
  **Router** hands the question to one agent, **Orchestrator** asks one or several, in rounds, and has
  the generalist sum up several answers. Outputs as an agent's: answer and progress first (below).
- **Dispatcher Out** (`ftb-agent-dispatcher-out`, 0.21.0): hands an agent's answer, or its progress,
  back to the dispatcher that asked it. Nothing to configure.
- **Conversation** (`ftb-agent-conversation`, config): one conversation layer per source — MCP
  callers, a chat channel — with its memory, sessions, batching and reply protocol (below).
- **Conversation In** (`ftb-agent-conversation-in`): a message becomes a turn, with the session's
  history in `msg.conversation` and the channel's instruction in `msg.context`. Output 2 tells the
  channel when a turn starts (typing) and ends without an answer, and when it was reset.
- **Conversation Out** (`ftb-agent-conversation-out`): the answer to a turn — writes it once,
  whoever answered, and lets the thread's next turn go.
- **Trace** (`ftb-agent-trace`, 0.27.0): one message per event for every question the package's nodes
  handle in this Node-RED, for a file node to keep, and, if you want, the same to a tracing tool over
  OpenTelemetry (0.34.0) (below).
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
  - Output 3, *approval*, sends a request for each call that waits for a person (below).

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
   - Add the MCP Client on the tab *Tools*.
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
- **A call that repeats itself ends the run the same way (0.28.0):** the same tool, with the same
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
  Since 0.15.1, for the model endpoint, MCP servers and token endpoints alike.

**Large results are capped.** **Cap results** (40 000 characters by default) holds for all the
results of one round of tool calls together. Short results stay whole, and the long ones share what
is left; a cut result ends with a note asking the model to narrow the call. An unfiltered container
list was over 200 000 tokens when we measured it. A round on haven with twenty parallel calls gave
84 700 characters, though no single result reached 25 000.

**What is cut can be read (0.27.0).** With *Keep what is cut* (on by default) a result over the cap is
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

### OAuth with delegated access

*Auth: OAuth (delegated access)* is for servers that let people in and not agents: an allowlist of
accounts, or data per account, where an agent's own identity gets refused or sees an empty
database. The agent acts with the access of the person asking. Each person logs in once at each
server, with the device authorization grant (RFC 8628), and the node refreshes the token from then
on. One MCP server node serves everyone. The Agent identity is then only the OAuth client: in the
authorization server, a confidential client with device code allowed and the servers' scopes
granted as user access.

*Breaking in 0.38.0:* until then the node held one named person's login (*Person*, *Their sub*), and
any question that reached the agent used it. Everyone logs in again.

- **User** says who asks: a message property, by default `msg.conversation.caller`, which Conversation
  In sets in every channel. The only demand is that it has a value; each value has a login of its own.
  Empty or missing gives no access, and the model is told why and can say so. A flow without a
  Conversation sets the property itself. A Dispatcher passes on the caller, but not properties of your own.
- **It is a name, not a proof.** Nothing is verified cryptographically: whoever can change the flows,
  or is taken for a person by a channel (a guest who says the wake word), acts as them. Give delegated
  access only to channels you trust to name the person.
- **One login is one person at one server.** Pocket ID ignores `resource` on refresh (measured), so
  a person who uses three servers logs in three times.
- **Scope** is the server's own (`mcp:inbox`); `openid offline_access` is added.
- **The link goes to the one asking.** The agent ends its answer with a line holding the link, the
  code and how long it holds — written by the node, not the model. A delegated task leaves the line
  to the agent that sums up. `msg.agent.logins` says what was offered.
- **Any account will do**: the caller `peggy` may log in as `peggyPeapod`. Whoever opens the link binds
  their account to that user, so the link should only reach the one asking. A refresh that answers for
  another account throws the login away.
- The editor lists the users and the account each is bound to, with *Log out*. *Fetch tools* lists the tools with the latest
  login, since nobody asks there.
- The refresh token rotates on every refresh; the new one is written at once, and only one refresh
  is in flight. It is kept in `.ftb-agents-tokens.json` in Node-RED's user directory, encrypted
  (AES-256-GCM) with the credential secret, mode 0600, written atomically; Node-RED's own
  credentials are only saved at a deploy, which a rotating token cannot wait for. Without a
  `credentialSecret` in the settings, a key file of its own is made beside it. The access token
  is kept in memory. Neither is ever logged or put in a message.

### Tools and skills

**Chosen in the agent (0.30.0).** The agent's dialog has three lists — *Tools* (MCP Client nodes),
*Skills* and *Knowledge*, on the tabs *Tools* and *Skills & knowledge* — where the button under each adds a row and the row chooses a node, on any tab
(0.31.0; 0.30.0 had one list with every node in it). Two nodes of the same type cannot have the same
name: the editor marks both as not valid. The nodes stay on a tab, beside the agents or on one of their own, where they show their
status. A wire in Node-RED carries a message, and none was ever sent between the two; what is drawn is
now the messages only. The relation shows in other ways:
- selecting an agent on the canvas highlights what it uses, and selecting one of those nodes its agents;
- the dialog of each of those nodes says *Used by*;
- while a run lasts, the status of the node it uses says so: `Hemmet: control_device`;
- an MCP Client, Skill or Knowledge node that no agent has chosen has a grey status, `used by no agent` (0.34.2).

The chosen nodes are looked up on every run, so redeploying a tool node alone ("modified nodes") is
enough. A deleted one marks the agent as not valid, and the agent runs without it with a warning in
`msg.agent.warnings`; a disabled one is left out in silence. The list follows along when nodes are
copied or imported. In a subflow, the agent finds the nodes of its own instance.

*Breaking in 0.30.0:* until then the choice was wires from a third output, *tools & skills*, which is
gone; *approval* moved from output 4 to 3. An agent saved before has no list: it says so in its status,
runs without tools and sends nothing on the approval output, until its tools are chosen and it is
deployed. Old wires from an agent to MCP Client nodes, which have no input any more, and to Skill nodes can be deleted.

Several agents can choose one MCP Client, and an agent can choose several. Two tools with
the same name are offered as `name` and `name_2`, with a warning.

**Skills.** A Skill node is instructions for one kind of task, as a whole `SKILL.md` (0.33.0) that can be
pasted in: `name` and `description` (one or two sentences on when it applies) in the frontmatter, then the
instructions in markdown. The rules are those of the Skills tab of the MCP Server node, and the editor says
what is wrong while the text is written. The node takes its name from the text. The text can also be **sent to the node** (0.39.0): with *Source* set to
*Messages to this node*, a whole `SKILL.md` in `msg.payload` (or the property chosen) is kept in the context
store chosen under *Keep in* and reaches the next run without a deploy. One that is not valid is an error for
a Catch node and leaves the skill as it was; an empty string takes it away. Or it is read from a **flow or global variable** on
every run, as in a Knowledge node; while the variable is empty or not valid the agent runs without the skill,
with a warning. The instructions are not sent
on every call. A section after the agent's instructions lists each chosen skill's name and description,
and the model gets one tool, `load_skill`, that answers a skill's instructions. A long procedure
then costs tokens only in the runs that need it. A skill saved before 0.33.0, in three fields, works as
before and becomes a `SKILL.md` when its dialog is saved. Placeholders are not filled in in a skill. Skills have no tools of their own yet;
the agent's tools are the ones chosen in it.

**Events from an MCP Client (0.30.0).** Its output tells the flow what happens, so that something can be
done about it: a notification when a person's login has run out, a log of every write to one server.
`msg.payload` has the names `client` and `server`, and by `msg.topic`:

| topic | when | payload |
|---|---|---|
| `server` | the state changed | `state` `ok`, `login` or `error`; `previous`; `reason`; `person`; `agent` |
| `tools` | tools nobody has approved or left out were added | `unreviewed`: their names |
| `call` | an agent called a tool | `agent`, `caller`, `tool`, `args`, `ok`, `error`, `chars`, `ms`; and `msg.correlationId` |

The state is noticed when the flows start and when an agent uses the server; nothing polls it. A state
is told once, also across deploys, and a server that works from the start is not news. The tool's
answer is never sent, only its length, as in the Trace node, but `args` are what the model wrote and may
be personal.

**Knowledge.** A Knowledge node is what the agent should always know: the people it serves, the
home, the platform. Where a skill is loaded when a task needs it, knowledge is in every system
prompt, right after the agent's instructions under a heading with the node's name, before
`msg.context` and the list of skills. The text is written in the node; **sent to it** (0.30.0) as
`msg.payload`, and kept in the context store chosen under *Keep in*; or read from a **flow or
global variable** (the flow variable of the node's own tab; in the context store chosen next to it)
on every run, so a separate flow can keep it current — on a
schedule, from a memory service — and a new value reaches the next run without a deploy. A string
is used as it is, anything else as JSON. Text over *Max chars* (20000) is cut, an empty block is
left out, and two nodes with the same name keep the first; all three with a warning. The node's
status shows its length. The agent only reads knowledge: it is a view of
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

**The server's skills (0.29.0).** An MCP server can also offer skills of its own, through the extension
[`io.modelcontextprotocol/skills`](https://modelcontextprotocol.io/extensions/skills/overview): a
procedure that belongs to its tools and is kept with them, for every client. The agent gets them beside
the Skill nodes', unless the MCP Client says no (*Skills*, on by default, also for a node saved without
the choice):
- **Listed** in the prompt by name and description, with the server they come from. Only the list is
  asked for before a run; the text is fetched when the model loads the skill with `load_skill`, and a
  skill's other files when it asks for one.
- **Checked:** each file against the size and SHA-256 digest the server listed, and the frontmatter
  against the list's. A skill that changed since it was listed is looked up again, once; what still does
  not match is not used. A skill without digests (`"dynamic"`) is left out, with a warning.
- **Told apart:** a loaded skill says which server wrote it, and that this is not the user or the flow.
  One that shares its name with another is offered as `name (server)`, with a warning, never instead of
  it. A skill gives no tools or rights: `allowed-tools` is ignored, and *Confirm* holds.
- **By URI:** a skill the server does not list, but names in its instructions or another skill, is
  loaded with `server` and `uri`.

The extension exists in protocol version 2026-07-28 only. A remote server is asked in that version,
beside the session its tools use, for at most 10 s; one that does not know it has no skills, and is not
asked again for an hour (*Fetch tools* asks at once). The list is kept as long as the tool list. A
local server gives its skill in-process (mcp-server 4.3 `getSkills`). *Fetch tools* shows the skills
the server has.

**MCP servers and clients (0.18.0, 0.19.0).** An **MCP server** config node holds one server — in
this Node-RED, or remote with its URL, credential and timeout — and the connections to it. An MCP
Client keeps only what is its own: the approved tools, *always* and *confirm*, the prefix and the
instructions. Agents that need different tools from one server then each get their own small MCP
Client. Headers belong to the server, and so do people's logins (delegated access). With OAuth as an agent identity, the server node chooses
whose:
- **the identity of the agent that asks:** the LLM-Agent's *Identity* (an optional field). Each
  identity gets its own token, MCP session and tool list on the server node, since a server may
  filter its tools by the token. An agent without an Identity gets the server as unavailable, with
  the reason, and the MCP Client's status names it;
- **this identity, for every agent:** as with headers.

*Breaking in 0.19.0:* an MCP Client no longer has a connection of its own. One saved with one turns
red (*no MCP server node*) until it is given an MCP server node. To move without typing a credential
again, give the new server node `movedFrom` (the MCP Client's id) in the flow: it then
takes over the client's headers when it starts, and writes them with the next deploy. The MCP Client keeps its old headers credential until it is deployed with an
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
after them make a source a conversation, with the **Conversation** config node they share. Its
**Language** (English by default since 0.25.0, or Swedish) is the language of what agents and
dispatchers write to the person — status lines, logins, timeouts — and goes with the turn as
`msg.conversation.language`. What the nodes tell the model is always English, the notes and the reply
protocol included (its text can be replaced), and the model answers in the language of the question. The
reset answer, the one text the Conversation writes to the person, has a field of its own:

```
                        ┌─ typing, reset ─────────────────────────────────▶ channel out
source ─▶ [Conversation In] ─▶ [Dispatcher] ─▶ [agents] ─▶ [Conversation Out] ─▶ channel out / MCP Out
```

- **Caller** (on the config node) says whose conversation it is: by default `msg.jwtClaims.sub`,
  the verified identity MCP In passes on, or a fixed name for a channel of one person. It lives on
  the config node because every Conversation In of one config must read it the same way. Without
  one the caller is empty (`anonymous` before 0.38.0).
- **Thread** says what belongs together: `payload.session` from MCP In, a chat's id.
- **One turn at a time per caller and thread.** While an agent works on a turn, the same person's
  new messages on that thread wait for the next one, so two runs never write the same conversation
  at once; two people on one thread do not wait for each other. Conversation Out ends the turn, or
  *Turn timeout* (330 s) does.
- **Batch** (ms): lines that come within the window of each other are one turn. 0 for MCP callers,
  where every call needs its own answer.
- **New session** after silence and at the day's change, if set; without either a thread is one
  session. *Reset with* (`^/nystart$`, say) starts over, memory and all.
- **Memory**: questions and final answers, per caller and session, in a SQLite database that all
  Conversation nodes share: `.ftb-agents-conversations.db` in Node-RED's user directory, readable by
  its user only and made with the SQLite built into Node. Before 0.35.0 they were in global context; 0.35.0 moves
  them at its first start, later versions leave them there and start anew. The turn leaves Conversation In with the
  history in `msg.conversation`; dispatchers and agents read it, and Conversation Out writes the
  turn once, whoever answered: an agent, or a dispatcher's answer output. Each turn carries its
  Conversation (`msg.conversation.source`, 0.24.0), and a Conversation Out passes over turns of another
  one and messages with no turn — so a dispatcher's answer output can be wired to the Conversation Out
  of every channel without a switch. Also kept: the tools tool search loaded, per agent, and a call waiting for approval.
  **Turns kept** limits the window, **Forget after** removes sessions nobody has used, and history
  broken by a crash in the middle of a turn is repaired. Memory can be off, for an agent outside Node-RED with a memory of its own.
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
and a call that needs confirmation is refused unless output 3 is wired (below).

### Confirmation before a call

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
that say they only read (`readOnlyHint`) or only add (`destructiveHint: false`, 0.20.0) — the first time, for a node saved before 0.7.0, and for tools the server adds later. Nothing changes
until the node is saved, and harmless writes can be left without it.

### Dispatcher: router and orchestrator

A Dispatcher chooses which agent answers. Every route is an output, wired to an LLM-Agent; what answers
is always an agent, with tools, skills, progress and confirmation — the dispatcher never writes an
answer itself. A name and a description per route; the model chooses by the description, and a route
without one is not offered (in a LibreChat lab, a target known only by name was routed wrongly).

```
MCP In ─▶ Conversation In ─▶ [Dispatcher] ─┬─ 1 answer ───▶ Conversation Out ─▶ MCP Out
                                 ▲         ├─ 2 progress ─▶ MCP Out / Spectrum Out
                                 │         ├─ 3 generalist ▶ [General] ─▶ Dispatcher Out
                                 │         ├─ 4 Docker ───▶ [Docker]   ─▶ Dispatcher Out
                                 │         └─ 5 Node-RED ─▶ [Node-RED] ─▶ Dispatcher Out
                                 └──────────────── found by msg._dispatchId ◀──────┘
```

- **The dispatcher keeps where to answer.** It keeps the message it got — `_mcpCallId`,
  `msg.spectrum`, the conversation's turn and anything else on it — and sends the agent a new message
  with only what it needs: the question or a task in `payload`, who asks (`jwtClaims`, `msg.caller`),
  `msg.dispatch` with the mode and a `kind` (`question`, `task`, `summary` or `approval`), and
  `_dispatchId`. A question gets the conversation's history (read only, no turn to write) and the
  channel's instruction (`msg.context`); a task gets neither. What is not on that list never reaches an
  agent, so a new channel cannot be answered past the dispatcher.
- **Dispatcher Out** hands the answers and progress back, by `_dispatchId` alone, like MCP Out finds a
  call. The other Out nodes pass such messages over quietly: Conversation Out (anything with
  `_dispatchId`), MCP Out (no `_mcpCallId`, mcp-server 4.0.2) and Spectrum Out (a status line without
  a thread, spectrum 0.4.1). An agent's own direct path — MCP In, its own Conversation In and Out, MCP
  Out — stays where it is, and the agent stands on its own.
- **Outputs**, the same in both modes and as on an LLM-Agent: 1 answer (the message as it came in), 2
  progress, 3 the generalist, and the routes from 4. Changing the mode moves no wire.

**Router.** The model hands the question to one route with a `transfer_to_` tool, and the answer
leaves as it is: one model call, 1.0–1.6 s for the routing on haven.

**Orchestrator** — the orchestrator-workers pattern: routing once fails when a question was routed
wrongly, or needs more than one specialist can do, and the specialists keep their own narrow tools and
permissions.
- **Round 1**: a handoff, or a task each for several routes with `delegate` (at most 10). A single
  task becomes a handoff. Beside the specialists' tasks the *generalist* can get one for a part none of them
  covers (news for a general agent with web search).
- **One answer goes on as it is**, without a model call, when it was not handed back: a question for
  one specialist costs what it costs with a router.
- **report_back.** From an orchestrator, and only then, the agent gets the tool `report_back` and a
  few lines in its prompt. A specialist that cannot do all of it calls the tool with what it found and
  what is missing; that ends its turn (no extra model call), and its answer carries
  `msg.dispatchReport = { done, missing }`.
- **Rounds.** When a specialist handed the question back, the model chooses again: `delegate` the
  missing part (a task that stands on its own, never the same task twice), or `sum_up`. Several answers
  that nobody handed back are summed up at once. **Rounds** (3) limits the model's rounds; at the limit
  the answers are summed up.
- **Summing up** is a `summary` task for the route under **Sums up** — the *generalist* by default, so it
  answers what no specialist covers *and* sums up. It gets the question and the answers and writes the
  answer to the person, with the persona that agent has. The summing up can hand back too.

In both modes:
- **The generalist** (called *other* before 0.24.0) stands first in the route list, with a fixed name;
  its description says what that agent handles. The model must call a tool (`tool_choice: required`), so the routing call writes no answer.
- **When routing fails** (a timeout, a model error, a choice that names no route) the question goes
  to the generalist with a warning, unless *On error* raises it to Catch. A message already in `chain` is
  always an error.
- **Time budget** (240 s): after it, what has come in is the answer — one answer as it is, several
  under their routes' names, with who did not answer. Keep it below the caller's own limit (MCP In's
  timeout). A later answer is passed over.
- **Progress** reaches the person through the dispatcher: wire the agents' progress outputs to a
  Dispatcher Out (one where they meet is enough). The status lines leave on the dispatcher's progress
  output with the reply addresses back and the agent's name first, after the dispatcher's own ("Frågar
  Docker", "Sammanfattar"; in English "Asking", "Summing up"). A line after the answer is passed over.
- **Approval.** An agent's call that needs approval: its request is the answer for now, and the call
  waits in the dispatcher's conversation (`msg.conversation.pending`). The approving message goes
  straight to that agent, without a model call; the dispatcher's model never approves.
- `msg.dispatch` on the answer carries `{ from, route, mode, chain, session, agent }`: the route that
  answered, the dispatchers passed, the conversation's id, and the dispatcher's figures (rounds, the
  routes asked, time, usage).
- **Memory:** put Conversation In before the dispatcher and Conversation Out after its answer output.
  The dispatcher reads the history to route a follow-up afresh, and writes nothing.
- **Lost on restart:** questions in flight are held in memory, as MCP calls are.
- **Before 0.23.0** the dispatcher could also send the message itself on to the agent, and tasks with
  `msg.parts` to a Join and a summing agent; both are gone. A node saved with *Owns the question* is an
  orchestrator, any other a router — and its wires need the answer and progress outputs first (open
  it in the editor and save, or move them by hand).

### Trace

A **Trace** node sends what the nodes do with each question, one message per event. Wired to a file node
that appends one JSON object per line, it answers why a question went where it did, what it cost, and what
the person said next. It hears every tab, keeps nothing, and without one deployed nothing is told.

| `topic` | From | Holds, besides `time`, `question` and `session` |
|---|---|---|
| `turn` | Conversation In | `conversation`, `turn`, `caller`, `input` |
| `route` | Dispatcher, each choice | `round`, `kind`, `tasks`, `reason` (when it is a fallback), `offered`, `usage`, `modelRun`, `ms` |
| `agent` | LLM-Agent, each run | `from`, `route`, `kind`, `input`, `answer`, `modelRuns`, `toolCalls` with `args` and `start`, `report`, `pending`, `error`, `usage`, `ms` |
| `answer` | Dispatcher | `route`, `rounds`, `routedTo`, `answer`, `usage`, `ms` |
| `end` | Conversation Out | `conversation`, `turn`, `answer` |

- `question` is `msg.correlationId`, the same id as in the model endpoint's logs. Conversation In now
  sets it, so the whole turn has one.
- The next `turn` in the same `session` is the best sign of how an answer was received: a 👍, a
  correction, the same question again.
- **Texts** off sends only their lengths. Tool results are never sent, only how long they were. The log
  holds what people asked: decide in the flow how long it is kept and who may read it.
- `modelRun` (a dispatcher's choice) and `modelRuns` (an agent's run) are the model calls (0.34.0):
  `{ start, ms, model, ok, usage, finishReason, error }`, failed calls included.
- An event that cannot be built or sent never costs anyone their answer.

**OpenTelemetry (0.34.0).** With *Send with OpenTelemetry* on, the Trace node also sends the questions to a
tracing tool — Phoenix, Langfuse, any OTLP collector — as one trace per question:

```
iMessage                    the turn, from Conversation In to Conversation Out
├─ Dispatcher → Home        the choice
│  └─ gpt-6-luna            its model call: tokens, time
└─ Home                     the agent's run
   ├─ gpt-6.1-terra
   ├─ control_device        a tool call: arguments, time
   └─ gpt-6.1-terra
```

- *Endpoint* is the whole address (`http://phoenix:6006/v1/traces`), OTLP over HTTP in protobuf.
  *Project* is the service name and the project in Phoenix. *Headers* (0.37.0) is the same list as in the MCP
  server node, kept as a credential: `Authorization` with `Bearer <key>` for Phoenix, `Basic …` for Langfuse.
- Attributes follow OpenInference, with the main ones of OpenTelemetry's GenAI conventions beside them.
  Cost is not sent: the tool counts it from the tokens and its own price list, so models with names of
  your own need a price there. Prompts and tool results are not sent.
- *Include questions, answers and tool arguments* (0.36.0) off leaves them out of what goes to the endpoint,
  while the output keeps them. What the output leaves out or cuts is not sent here either.
- Without a conversation the dispatcher, or the agent, is the root. A turn that has no answer after an hour
  is sent as failed the next time something happens.
- An endpoint that does not answer costs no one an answer: spans wait in a queue of limited length, and the
  node's status says that sending fails.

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
- **Delegated access with authorization code and a callback** (and dynamic client registration),
  for authorization servers without device authorization. Device code is in.
- **Files beside a Skill node's `SKILL.md`, and tools per skill** (offered only once the skill is loaded).
  A skill with files is served by an MCP server for now.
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
