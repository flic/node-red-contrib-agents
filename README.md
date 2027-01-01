# @frtnbach/node-red-contrib-agents

LLM agents as Node-RED nodes. An agent takes a question, calls the tools it needs, and sends the answer on.

- **Any OpenAI-compatible endpoint**: OpenAI, LiteLLM, Ollama and others.
- **Tools over MCP**: remote MCP servers, or flows in the same Node-RED.
- **You decide what it may do**: a list of approved tools per agent, and a person's yes before the calls you mark.
- **Skills and knowledge**: instructions loaded when a task needs them, and text the agent always has.
- **Conversations** with memory, and a **dispatcher** that picks the right specialist.

There are no model vendors' SDKs and no LangChain.

## Install

Search for `@frtnbach/node-red-contrib-agents` under *Manage palette*, or run this in your Node-RED user directory:

```
npm install @frtnbach/node-red-contrib-agents
```

Requires Node-RED 4.0 or later on Node.js 22.15 or later.

## Quick start

1. Choose *Import* → *Examples* in the editor's menu, and import **1 - First agent** from this package.
2. Open the *Assistant* node and edit its model: the base URL of your endpoint (`https://api.openai.com/v1`, or `http://localhost:11434/v1` for Ollama), the model's name, and the API key.
3. Deploy, and press the first inject node. The answer is in the debug sidebar.

## Examples

Each has a comment node that explains it.

| Example | Shows |
|---|---|
| **1 - First agent** | A question, an answer, and a conversation that is remembered |
| **2 - Skill and knowledge** | What the agent always knows, and what it loads when a task needs it |
| **3 - Dispatcher and trace** | A model that chooses between specialists, and a log of what happened |
| **4 - Tools and approval** | Flows as tools, one of which waits for a person's yes (needs [`@frtnbach/node-red-contrib-mcp-server`](https://github.com/flic/node-red-contrib-mcp-server)) |
| **agent-as-mcp-tool** | An agent behind LiteLLM's MCP gateway, offered as a tool to MCP clients (needs the same package) |

## The nodes

| Node | What it does |
|---|---|
| **LLM-Agent** | Answers a question with the tools, skills and knowledge chosen in it |
| **MCP Client** | The tools of one MCP server: which are approved, and which need a yes |
| **Skill** | A `SKILL.md` the model loads when a task matches |
| **Knowledge** | Text that is always in the prompt, written in the node or sent by a flow |
| **Dispatcher**, **Dispatcher Out** | Chooses which agent answers, or asks several and has the answers summed up |
| **Conversation In**, **Conversation Out** | Turns, sessions and memory around an agent |
| **Trace** | One message per event, and OpenTelemetry if you want it |

The config nodes are **Agent model**, **MCP server**, **Agent identity** and **Conversation**.

Tools, skills and knowledge are chosen in the agent's dialog, not with wires.

## Documentation

Every node has help in the editor's sidebar. The details are here:

- [The nodes](https://github.com/flic/node-red-contrib-agents/blob/main/docs/nodes.md), one by one
- [The agent](https://github.com/flic/node-red-contrib-agents/blob/main/docs/agent.md): the loop, limits, prompt placeholders, tool search, confirmation
- [Tools, skills and knowledge](https://github.com/flic/node-red-contrib-agents/blob/main/docs/tools-and-skills.md)
- [Access to remote MCP servers](https://github.com/flic/node-red-contrib-agents/blob/main/docs/authentication.md): OAuth as the agent, or as the person asking
- [Conversation and memory](https://github.com/flic/node-red-contrib-agents/blob/main/docs/conversation.md)
- [Dispatcher](https://github.com/flic/node-red-contrib-agents/blob/main/docs/dispatcher.md): router and orchestrator
- [Trace](https://github.com/flic/node-red-contrib-agents/blob/main/docs/trace.md)
- [An agent behind LiteLLM's MCP gateway](https://github.com/flic/node-red-contrib-agents/blob/main/docs/litellm-gateway.md)
- [Changelog](https://github.com/flic/node-red-contrib-agents/blob/main/CHANGELOG.md)

## Before you let it loose

- **Text can hold instructions.** A mail or a web page the agent reads may try to make it do something. Approve only the tools it needs, and mark those that change something *Confirm*.
- **What is stored.** Conversations are kept in `.ftb-agents-conversations.db` in the Node-RED user directory, and people's logins, encrypted, in `.ftb-agents-tokens.json`. Keep both out of version control.
- **Questions leave your Node-RED.** They go to the model endpoint you choose, and with *Trace* and OpenTelemetry to the tool you send it to.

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
