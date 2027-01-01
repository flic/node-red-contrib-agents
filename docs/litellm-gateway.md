# An agent behind LiteLLM's MCP gateway, as an MCP tool

This needs [`@frtnbach/node-red-contrib-mcp-server`](https://github.com/flic/node-red-contrib-mcp-server) for the nodes that offer the agent as a tool.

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
