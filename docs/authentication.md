# Access to remote MCP servers

A remote MCP server node sends headers, or uses OAuth in one of two ways.

## OAuth with the agent's own identity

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

## OAuth with delegated access

*Auth: OAuth (delegated access)* is for servers that let people in and not agents: an allowlist of
accounts, or data per account, where an agent's own identity gets refused or sees an empty
database. The agent acts with the access of the person asking. Each person logs in once at each
server, with the device authorization grant (RFC 8628), and the node refreshes the token from then
on. One MCP server node serves everyone. The Agent identity is then only the OAuth client: in the
authorization server, a confidential client with device code allowed and the servers' scopes
granted as user access.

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
- **Any account will do**: the caller `robin` may log in with a work account. Whoever opens the link binds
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
