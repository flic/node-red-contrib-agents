# Conversation and memory

Agents and dispatchers keep no memory. **Conversation In** before them and **Conversation Out**
after them make a source a conversation, with the **Conversation** config node they share. Its
**Language** (English by default, or Swedish) is the language of what agents and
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
  one the caller is empty.
- **Thread** says what belongs together: `payload.session` from MCP In, a chat's id.
- **One turn at a time per caller and thread.** While an agent works on a turn, the same person's
  new messages on that thread wait for the next one, so two runs never write the same conversation
  at once; two people on one thread do not wait for each other. Conversation Out ends the turn, or
  *Turn timeout* (330 s) does.
- **Batch** (ms): lines that come within the window of each other are one turn. 0 for MCP callers,
  where every call needs its own answer.
- **New session** after silence and at the day's change, if set; without either a thread is one
  session. *Reset with* (`^/new$`, say) starts over, memory and all.
- **Memory**: questions and final answers, per caller and session, in a SQLite database that all
  Conversation nodes share: `.ftb-agents-conversations.db` in Node-RED's user directory, readable by
  its user only and made with the SQLite built into Node. The turn leaves Conversation In with the
  history in `msg.conversation`; dispatchers and agents read it, and Conversation Out writes the
  turn once, whoever answered: an agent, or a dispatcher's answer output. Each turn carries its
  Conversation (`msg.conversation.source`), and a Conversation Out passes over turns of another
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
and a call that needs confirmation is refused unless output 3 is wired
(see [Confirmation](agent.md#confirmation-before-a-call)).
