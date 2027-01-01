# The nodes

- **Agent model** (`ftb-agent-model`, config): base URL, model, API key (a credential), temperature,
  max tokens, retries. *Send caller metadata* adds the agent, correlation id and client to
  LiteLLM's spend logs (`metadata.spend_logs_metadata`), and tags the call `agent:<name>`. It is off by default, because OpenAI itself refuses `metadata` on calls that are
  not stored.
- **MCP server** (`ftb-agent-mcp-server`, config): one MCP server and the connection to it,
  shared by the MCP Clients that use it.
  - *Connection: Node-RED* — an MCP server in this Node-RED, called in-process without a token:
    an MCP Server or MCP Admin node of node-red-contrib-mcp-server, or a hal2 event handler.
  - *Connection: Remote* — a server over Streamable HTTP. **Headers** is a list, as in the http
    request node, with `Authorization` ready in a new node. Each value is a credential (hidden) or an
    environment variable; in a credential, `${NAME}` is replaced by the environment variable `NAME`
    (`Bearer ${MCP_KEY}`). The list is stored as the node's credential, never in the flow. Or
    **OAuth** with an agent identity, the server's own or the asking agent's, or with delegated access ([Authentication](authentication.md)).
- **MCP Client** (`ftb-agent-mcp`): the tools of one MCP server, for the agents that have chosen it.
  Its **Server** is an MCP server node (required).
  - **Output, events**: the server's state when it changes (`ok`, `login`, `error`), new tools
    to review, and each call an agent makes, by `msg.topic` `server`, `tools` and `call` ([Events](tools-and-skills.md)).
  - **Tools**: the approved ones only (default), or all. **Always**: shown to the model even when
    the agent uses tool search; checked from the start for tools the server marks with
    `_meta["anthropic/alwaysLoad"]`. **Confirm**: a person approves each call first ([Confirmation](agent.md#confirmation-before-a-call)).
  - **Tool prefix**: put before each tool name with `__`, so the model can tell servers with the
    same tools apart (`nodered_home__list_flows`, `nodered_cabin__list_flows`). The server is
    called with the tool's own name, and the approved list uses the own names too.
  - **Instructions**: the server's instructions and a text of the node's own, in the prompt
    (default) or as a skill ([Tools, skills and knowledge](tools-and-skills.md)).
  - Tools only: no resources, prompts, sampling or server requests.
- **Agent identity** (`ftb-agent-identity`, config): the agent's own OAuth client — issuer, client
  id and secret (credentials, `${NAME}` allowed) — for MCP Clients with *Auth: OAuth*. One per
  agent, so each agent's access is granted on its own.
- **Skill** (`ftb-agent-skill`): a whole `SKILL.md`, for the agents that have chosen it. The model sees
  the name and description in its frontmatter, and loads the rest with the tool `load_skill` when a task
  matches. Written in the node, or sent to its input by a flow or read from a flow or
  global variable.
- **Knowledge** (`ftb-agent-knowledge`): text the agents that have chosen it always have in the
  system prompt — written in the node, sent to its input by a flow, or read from a flow or
  global variable.
- **Dispatcher** (`ftb-agent-dispatcher`): a switch whose choice a model makes — one output per
  route, wired to the agent that handles it, and one for the *generalist*, the switch node's *otherwise*. It
  never writes an answer, and keeps the question until an agent has answered it. Two modes:
  **Router** hands the question to one agent, **Orchestrator** asks one or several, in rounds, and has
  the generalist sum up several answers. Outputs as an agent's: answer and progress first ([Dispatcher](dispatcher.md)).
- **Dispatcher Out** (`ftb-agent-dispatcher-out`): hands an agent's answer, or its progress,
  back to the dispatcher that asked it. Nothing to configure.
- **Conversation** (`ftb-agent-conversation`, config): one conversation layer per source — MCP
  callers, a chat channel — with its memory, sessions, batching and reply protocol ([Conversation and memory](conversation.md)).
- **Conversation In** (`ftb-agent-conversation-in`): a message becomes a turn, with the session's
  history in `msg.conversation` and the channel's instruction in `msg.context`. Output 2 tells the
  channel when a turn starts (typing) and ends without an answer, and when it was reset.
- **Conversation Out** (`ftb-agent-conversation-out`): the answer to a turn — writes it once,
  whoever answered, and lets the thread's next turn go.
- **Trace** (`ftb-agent-trace`): one message per event for every question the package's nodes
  handle in this Node-RED, for a file node to keep, and, if you want, the same to a tracing tool over
  OpenTelemetry ([Trace](trace.md)).
- **LLM-Agent** (`ftb-agent`): instructions and limits. It keeps no memory of its own.
  - Output 1 is the answer, with the incoming message passed through.
  - Output 2 sends a status line per tool call, without arguments: `payload` is the line,
    `msg.progress` is `{ step, label, tool, source, note }`. The line is what the model wrote beside its tool calls, or "Använder <tool>" /
    "Using <tool>" after `msg.conversation.language`; tool search gives none, and the same line
    goes once per run. The message carries the turn's channel fields (`msg.spectrum` and the like,
    copied) but not `conversation`, `context`, `parts` or `dispatch`, so a link to the channel's
    out node can show the lines while the agent works (spectrum's Spectrum Out: *Status lines*).
    Ask for the line in the channel's instruction, for example "When you call tools, write a
    short line about what you are doing."
  - Output 3, *approval*, sends a request for each call that waits for a person ([Confirmation](agent.md#confirmation-before-a-call)).
