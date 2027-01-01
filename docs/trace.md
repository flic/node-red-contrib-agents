# Trace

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

- `question` is `msg.correlationId`, the same id as in the model endpoint's logs. Conversation In
  sets it, so the whole turn has one.
- The next `turn` in the same `session` is the best sign of how an answer was received: a 👍, a
  correction, the same question again.
- **Texts** off sends only their lengths. Tool results are never sent, only how long they were. The log
  holds what people asked: decide in the flow how long it is kept and who may read it.
- `modelRun` (a dispatcher's choice) and `modelRuns` (an agent's run) are the model calls:
  `{ start, ms, model, ok, usage, finishReason, error }`, failed calls included.
- An event that cannot be built or sent never costs anyone their answer.

**OpenTelemetry.** With *Send with OpenTelemetry* on, the Trace node also sends the questions to a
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
  *Project* is the service name and the project in Phoenix. *Headers* is the same list as in the MCP
  server node, kept as a credential: `Authorization` with `Bearer <key>` for Phoenix, `Basic …` for Langfuse.
- Attributes follow OpenInference, with the main ones of OpenTelemetry's GenAI conventions beside them.
  Cost is not sent: the tool counts it from the tokens and its own price list, so models with names of
  your own need a price there. Prompts and tool results are not sent.
- *Include questions, answers and tool arguments* off leaves them out of what goes to the endpoint,
  while the output keeps them. What the output leaves out or cuts is not sent here either.
- Without a conversation the dispatcher, or the agent, is the root. A turn that has no answer after an hour
  is sent as failed the next time something happens.
- An endpoint that does not answer costs no one an answer: spans wait in a queue of limited length, and the
  node's status says that sending fails.
