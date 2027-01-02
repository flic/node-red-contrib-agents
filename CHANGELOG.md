# Changelog

Changes that matter to whoever uses the nodes. Until 1.0, a minor version (0.x.0) may change how a saved node works; it is then marked **Breaking** here.

## 0.40.1

- **MCP Client**: `error` in a `call` event also holds the text of an error the tool itself answered with, at most 200 characters. Before, it was only there when no answer came. The text may be personal.

## 0.40.0

The first version published on npm.

- **LLM-Agent**: an agent loop against any OpenAI-compatible endpoint, with tool search, limits and a person's approval before the calls you mark.
- **MCP Client** and **MCP server**: tools from remote MCP servers, or from the MCP servers in the same Node-RED. Headers, or OAuth as the agent or as the person asking.
- **Skill** and **Knowledge**: instructions loaded when a task needs them, and text that is always in the prompt.
- **Dispatcher** and **Dispatcher Out**: a model chooses which agent answers, or asks several and has the answers summed up.
- **Conversation In** and **Conversation Out**: turns, sessions and memory in a SQLite database.
- **Trace**: one message per event, and OpenTelemetry.
- Four example flows.

Earlier versions were never published. Flows saved by them may need their nodes opened and saved by 0.39.0 first.
