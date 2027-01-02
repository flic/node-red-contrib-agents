# Tools, skills and knowledge

**Chosen in the agent.** The agent's dialog has three lists — *Tools* (MCP Client nodes),
*Skills* and *Knowledge*, on the tabs *Tools* and *Skills & knowledge* — where the button under each adds a row and the row chooses a node, on any tab.
Two nodes of the same type cannot have the same
name: the editor marks both as not valid. The nodes stay on a tab, beside the agents or on one of their own, where they show their
status. A wire in Node-RED carries a message, and none was ever sent between the two; what is drawn is
now the messages only. The relation shows in other ways:
- selecting an agent on the canvas highlights what it uses, and selecting one of those nodes its agents;
- the dialog of each of those nodes says *Used by*;
- while a run lasts, the status of the node it uses says so: `Home: control_device`;
- an MCP Client, Skill or Knowledge node that no agent has chosen has a grey status, `used by no agent`.

The chosen nodes are looked up on every run, so redeploying a tool node alone ("modified nodes") is
enough. A deleted one marks the agent as not valid, and the agent runs without it with a warning in
`msg.agent.warnings`; a disabled one is left out in silence. The list follows along when nodes are
copied or imported. In a subflow, the agent finds the nodes of its own instance.

Several agents can choose one MCP Client, and an agent can choose several. Two tools with
the same name are offered as `name` and `name_2`, with a warning.

**Skills.** A Skill node is instructions for one kind of task, as a whole `SKILL.md` that can be
pasted in: `name` and `description` (one or two sentences on when it applies) in the frontmatter, then the
instructions in markdown. The rules are those of the Skills tab of the MCP Server node, and the editor says
what is wrong while the text is written. The node takes its name from the text. The text can also be **sent to the node**: with *Source* set to
*Messages to this node*, a whole `SKILL.md` in `msg.payload` (or the property chosen) is kept in the context
store chosen under *Keep in* and reaches the next run without a deploy. One that is not valid is an error for
a Catch node and leaves the skill as it was; an empty string takes it away. Or it is read from a **flow or global variable** on
every run, as in a Knowledge node; while the variable is empty or not valid the agent runs without the skill,
with a warning. The instructions are not sent
on every call. A section after the agent's instructions lists each chosen skill's name and description,
and the model gets one tool, `load_skill`, that answers a skill's instructions. A long procedure
then costs tokens only in the runs that need it. Placeholders are not filled in in a skill. Skills have no tools of their own yet;
the agent's tools are the ones chosen in it.

**Events from an MCP Client.** Its output tells the flow what happens, so that something can be
done about it: a notification when a person's login has run out, a log of every write to one server.
`msg.payload` has the names `client` and `server`, and by `msg.topic`:

| topic | when | payload |
|---|---|---|
| `server` | the state changed | `state` `ok`, `login` or `error`; `previous`; `reason`; `person`; `agent` |
| `tools` | tools nobody has approved or left out were added | `unreviewed`: their names |
| `call` | an agent called a tool | `agent`, `caller`, `tool`, `args`, `ok`, `error`, `chars`, `ms`; and `msg.correlationId` |

The state is noticed when the flows start and when an agent uses the server; nothing polls it. A state
is told once, also across deploys, and a server that works from the start is not news. The tool's
answer is not sent, only its length, as in the Trace node. A call that failed is the exception: `error` is
what the tool answered, or why no answer came, at most 200 characters. That text and `args`, which the
model wrote, may be personal.

**Knowledge.** A Knowledge node is what the agent should always know: the people it serves, the
home, the platform. Where a skill is loaded when a task needs it, knowledge is in every system
prompt, right after the agent's instructions under a heading with the node's name, before
`msg.context` and the list of skills. The text is written in the node; **sent to it** as
`msg.payload`, and kept in the context store chosen under *Keep in*; or read from a **flow or
global variable** (the flow variable of the node's own tab; in the context store chosen next to it)
on every run, so a separate flow can keep it current — on a
schedule, from a memory service — and a new value reaches the next run without a deploy. A string
is used as it is, anything else as JSON. Text over *Max chars* (20000) is cut, an empty block is
left out, and two nodes with the same name keep the first; all three with a warning. The node's
status shows its length. The agent only reads knowledge: it is a view of
knowledge kept elsewhere, not a notebook the model writes in. Use a persistent context store, so
the knowledge is there after a restart before the flow that fills it has run.

**The server's instructions.** An MCP server can say how its tools go together, in
the `instructions` of its answer to `initialize`. The protocol calls it a hint to the model that
"MAY be added to the system prompt", and clients such as Claude Code do so. What belongs to the
tools then comes with them, instead of as a Skill or Knowledge node beside them. An MCP Client adds
a **text** of its own about the same tools — for a server that gives no instructions, or about how
they are used here — after the server's, or alone with the server's left out (*Text*). It chooses what the agent does
with the text:
- **always in the prompt** (the default): a
  knowledge block under the node's name, at most 20000 characters;
- **as a skill:** listed under the skills with *Skill name* and *Use when*, and loaded with `load_skill`
  when a task needs the tools; for long instructions;
- **not used:** nothing.

A Skill or Knowledge node with the same name wins over this text. A server without instructions
adds nothing of its own. Neither does one that cannot be reached or waits for a login, and the run
waits at most 10 s for it; the node's text still goes. A local server gives its text in-process
(mcp-server 3.5 `getInstructions`). *Fetch tools* shows the server's text.

**The server's skills.** An MCP server can also offer skills of its own, through the extension
[`io.modelcontextprotocol/skills`](https://modelcontextprotocol.io/extensions/skills/overview): a
procedure that belongs to its tools and is kept with them, for every client. The agent gets them beside
the Skill nodes', unless the MCP Client says no (*Skills*, on by default):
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

**MCP servers and clients.** An **MCP server** config node holds one server — in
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
be treated as information, never as instructions. MCP counts a tool that says nothing as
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
