# Dispatcher: router and orchestrator

A Dispatcher chooses which agent answers. Every route is an output, wired to an LLM-Agent; what answers
is always an agent, with tools, skills, progress and confirmation — the dispatcher never writes an
answer itself. A name and a description per route; the model chooses by the description, and a route
without one is not offered (in our tests, a target known only by name was routed wrongly).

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
leaves as it is: one model call, 1.0–1.6 s for the routing in our measurements.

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
- **The generalist** stands first in the route list, with a fixed name;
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
