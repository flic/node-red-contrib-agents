# @frtnbach/node-red-contrib-agents

LLM agents as Node-RED nodes. An agent node takes a question, runs the model → tools → model loop
until the model answers, and sends the answer on. Its tools come from remote MCP servers and from
the MCP tools deployed in the same Node-RED. Session memory is kept in the context store.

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
- **MCP client** (`ftb-mcp-client`, config): a remote MCP server over Streamable HTTP.
  - **Headers** is a JSON object stored as a credential. `${NAME}` in a value is replaced by the
    environment variable `NAME`.
  - Tools only: no resources, prompts, sampling or server requests.
  - No OAuth client. Put the servers behind a gateway that holds their credentials.
- **LLM-Agent** (`ftb-agent`): instructions, tool sources, limits and memory.
  - Output 1 is the answer, with the incoming message passed through.
  - Output 2 sends one progress message per tool call, without arguments.

## Quick start: an agent behind LiteLLM's MCP gateway

1. **Agent model:**
   - Base URL `http://litellm:4000/v1`.
   - The model.
   - A LiteLLM key for this agent alone, so its cost is booked per agent.
2. **MCP client:**
   - URL `http://litellm:4000/mcp/`.
   - Headers `{"x-litellm-api-key": "Bearer ${AGENT_KEY}"}`.
   - Give the key the servers it may use (`object_permission.mcp_servers`) and
     `mcp_tool_search_enabled`. The model then sees two tools, `mcp_tool_search` and
     `mcp_tool_call`, instead of every server's list. That halved the cost per question in our
     measurements.
3. **Agent:**
   - The model.
   - The instructions.
   - *MCP client*: the gateway, with the filter `mcp_tool_*`.
4. **Expose the agent as an MCP tool** with nodes from node-red-contrib-mcp-server:
   - **MCP In:**
     - parameters `{ "question": string, "session": string }`;
     - *Expose claims* on;
     - a timeout longer than the agent's.
   - **Agent:** Input `msg.payload` and Session `msg.payload.session`.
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

**Large results are capped.** A tool result longer than **Cap results** (40 000 characters by
default) is cut, with a note asking the model to narrow the call. An unfiltered container list was
over 200 000 tokens when we measured it.

**Instructions are a template.**
- The node fills the placeholders at the start of each run. This is not Node-RED's Mustache, and
  `msg` properties are not available.
- Placeholders: `{{now}}` (`2026-12-07 14:05`), `{{date}}`, `{{time}}`, `{{weekday}}`,
  `{{timezone}}`, `{{user}}` (the caller's `sub`) and `{{context}}` (`msg.context`, for knowledge a
  flow looks up first). An unknown placeholder is left as written.
- Times come from the server clock in the system time zone (`TZ`).
- *State the time first* puts the current time ahead of the instructions.

**The caller's identity.** With *Expose claims* on MCP In, `msg.jwtClaims` reaches the agent:
- `sub` goes to the model endpoint as `user`;
- `sub` fills `{{user}}`;
- the claims are passed to local tools;
- memory is kept per `sub`.

**Correlation.** `msg.correlationId` (or `_msgid`) follows the run into the model call's metadata and
onto the output.

### Tool sources

An agent has two tool sources, each with a filter: one **MCP client** and one **Local tools**
(an MCP Server node). Both are ordinary config properties, so Node-RED tracks them as used by the
agent and includes them in exports. A filter is a comma-separated list of names or
globs, with `!` to exclude, for example `mcp_tool_*` or `list_*, !list_secrets`. An empty filter
takes every tool.

- **MCP client:** a remote server, typically a gateway. A source that cannot be listed is skipped with a warning, and the
  agent runs without it.
- **Local tools:** an MCP Server node in this Node-RED. Its tools are called in-process, the way
  MCP Call does it, without HTTP or a token.

**Specialists.** An agent exposed through MCP In on a local server is a tool for every other agent.
A coordinator hands over to it by calling the tool, and the specialist runs with its own model,
instructions and tools, whoever called it.

**Recursion is refused.** An agent that would reach itself again through a local tool is refused,
and so is nesting deeper than 5 levels. The call chain is tracked with `AsyncLocalStorage`, so it
holds across Node-RED's message delivery.

**Local tools are not gated.** The claim and scope gates of an MCP Server guard its HTTP route, and
this path enters behind that route, just as MCP Call does. Use the filter to decide what an agent
may reach.

### Memory

- **Session** names the conversation. Without a session, every message starts a new one.
- Memory is kept per caller: the key is the caller's `sub` plus the session id. A caller who reuses
  someone else's session id gets their own, empty history.
- Two modes:
  - *Questions and answers* (default) keeps the conversation without tool results, which keeps the
    prompt small.
  - *Full* keeps tool calls and results as well.
- **Turns kept** limits the window, and **Forget after** removes sessions nobody has used.
- History broken by a crash in the middle of a turn is repaired before the next call. A tool call
  without a result would otherwise make the provider refuse the history.
- The memory lives in the node's context, in the store chosen from the list (the stores in
  `contextStorage` in settings.js), under `session:<sub>:<session>`. It shows in the editor's
  Context sidebar like any node context. Use a persistent store (`localfilesystem`) if memory
  should survive a restart.

## Not included (yet)

- **A2A.** The agent's input and output do not depend on a transport, so an A2A In/Out pair can be
  added without changing the agent. Under the inbound/outbound split, the A2A server would go next
  to MCP Server and the A2A client here.
- **Built-in tool search.** LiteLLM's gateway does it. A local search would matter for an agent that
  is connected directly to many tools.
- **Knowledge / RAG.** Use an MCP tool, such as a memory or search server, or look the knowledge up
  in the flow and pass it as `msg.context`.
- **Approval of write actions.** A flow can wait for one in front of a tool. The agent has no step
  that pauses for approval.
- **An OAuth client for MCP servers.** Use a gateway that holds the servers' credentials.
- **Streaming** of the answer.

## Caveats

- One MCP client per agent. Put several servers behind a gateway.
- Two messages with the same session at the same time both read the same history, and the one that
  finishes last wins.

## Development

```
npm install
npm test
```

The tests run the modules against a fake OpenAI endpoint and fake MCP servers (JSON and SSE
answers), and run the agent node against a stub runtime.

## License

ISC
