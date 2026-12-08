# MCP: notification sources and tools

pi-loops connects to Model Context Protocol (MCP) servers over stdio or streamable HTTP.
A server can register tools with pi and send notifications between turns.
To see a tool and its first notification in pi, run the [heartbeat example](../examples/README.md).

## Configuration

Add a `[[server]]` block to the file for the scope you need.

| Scope | File | When pi-loops reads it |
| --- | --- | --- |
| User | `mcp.toml` in the loops directory, normally `~/.pi/agent/loops/` | In any project that uses this loops directory. |
| Project | `<project>/.pi/mcp.toml` | When the project is trusted. Its servers replace user entries with the same name. |

Within one file, a later entry with the same name replaces the earlier one and produces a diagnostic.
If pi asks about trust at startup, the window uses your decision. If the project has only pi-loops
configuration and pi skips the prompt, use `/trust` and restart pi to load that configuration.
Starting pi with `--approve` also permits it for that session. A window reports when it ignores a project file.

```toml
[[server]]
name = "filesystem"                    # kind defaults to stdio
command = "npx"
args = ["-y", "@modelcontextprotocol/server-filesystem", "/path"]
# env = { FOO = "bar" }                # extra environment for the server process

[[server]]
name = "hub"
kind = "streamable_http"
endpoint = "https://example.com/mcp"   # https required, 127.0.0.1 excepted
auth = { kind = "bearer", token_keychain_ref = "PI_MCP_TOKEN_HUB" }
request_timeout_ms = 30000
sse_idle_timeout_ms = 60000            # reconnect when the event stream goes silent
body_cap_bytes = 1048576
reconnect = { initial_ms = 500, max_ms = 30000, max_attempts = 10 }
inject_summary = true                  # summary straight into the chat, no model call
# inject_and_run = true                # summary into the chat + one agent turn
```

If a server entry fails validation, pi-loops reports the error and continues with the other entries.
For stdio, set `command` and omit `endpoint` and `auth`. For HTTP authentication, set `auth.kind` to `"bearer"`.
Set positive values for timeouts, size limits, and reconnect delays.

For a bearer token, `auth.token_keychain_ref` can name a `PI_MCP_TOKEN_*` environment variable.
In the user file, pi-loops also checks pi's credential store if the environment supplies no token. A trusted project's stdio
server inherits the process environment. If you set `auth.token` directly, the file contains the
token in plain text. A nonempty reference takes precedence over an inline token. If the reference
cannot be resolved, the connection fails.

## Notifications → triggers

Choose how pi-loops handles an incoming notification.

| Setting | What happens |
| --- | --- |
| Neither flag (default) | The background process checks the push against enabled rules in each applicable project. |
| `inject_summary = true` | Deliver the summary without a model call. |
| `inject_and_run = true` | Queue a user message for one scheduled turn when the agent is idle. |

If both flags are set, pi-loops uses `inject_and_run` and reports the conflict. If a command
needs approval during the scheduled turn, pi-loops asks in the conversation and inbox. The turn
continues without running that command. See [scheduled turn settings](configuration.md#the-cap-on-a-scheduled-turn)
and [how to answer a tool approval](loops.md#the-inbox).

For a custom notification, supply a string at `params._meta.pi_dedup_key`. A missing key leaves the stored
event available for inspection and prevents rule evaluation or injection. To label it, set `params._meta.pi_summary`.
The displayed summary includes the method and up to 200 characters of redacted metadata. A
`listChanged` notification for tools, resources, or prompts uses a key for that list.
A `notifications/resources/updated` notification uses a key for the resource URI. Within the five-minute
deduplication window, a newer list or resource update replaces a matching update that is still waiting for evaluation.

## Tools

After the handshake each server's `tools/list` is registered with pi:
original names (prefixed with `<server>_` on collision), schemas passed through, `tools/call` text /
image / resource content mapped to tool results, `isError` surfaced as a tool error, and
`notifications/cancelled` sent when the user interrupts. `/triggers sources` lists the tools per
server.

## Processes

A sub-agent shares the live clients of the process that runs it rather than opening its own. Loops
and rule checks run in the background, so a loop sees pi-loops' clients from the user-level `mcp.toml`,
not a browser tab or database session opened in a chat. A run's own project's `.pi/mcp.toml`
servers are connected on demand and lent to the run (only if the user has trusted that project).
A sub-agent ignores what its own connection pushes: sub-agents register no notification hooks. A
push that injects into the chat (`inject_summary` / `inject_and_run`) reaches every window that
holds a conversation and has the server; pi-loops files it in the inbox only when no window lists
that server on its lease. A push evaluated against dynamic rules is evaluated once per project, by
pi-loops. That includes a project's own `.pi/mcp.toml` servers: pi-loops keeps the push servers of
every trusted project that has enabled rules connected (the first eight such projects), and a push
from one is checked against that project's rules only. A project whose trust is revoked, or whose
last rule is removed or disabled, has its servers stopped within a minute.

### Queued pushes and recovery

Each push is stored in `events.jsonl` as it arrives, before anything acts on it. A push evaluated
against the rules then waits on disk as a row in each project's check lane, so it survives a
restart. At most 32 pushes wait in one lane; when one more arrives, the oldest waiting push is
dropped with a `dropped` audit row. A push with the same idempotency key as one in the last 5
minutes counts once: per project for rule evaluation, and per process for an injected push. The
window is read from `events.jsonl`, not kept beside it. When pi-loops starts in the background, it
writes the rows again for the pushes it stored in the last 5 minutes whose rows a stop or a crash
kept from being written: each stored push names the project its own server pushed for, and whether
its server checks it or injects it, so only that project's rules see it and an injecting push is never
checked. While a row waits, the event it names stays in the log, whatever else arrives. `pi-loops events replay
<id>` runs a stored push again ([cli.md](cli.md#events)). A rule's result goes to the conversation
that created it (see [triggers.md](triggers.md)).

### Connection status

Crashed stdio servers are reconnected with
exponential backoff, 20 attempts by default, each distinct error reported once (rather than marking them
disconnected). `/triggers sources` lists MCP servers first, then the cron hook, then the dynamic
checker, in registration order; a stdio server's last stderr line is shown as `stderr:`
(diagnostic only — a successful push clears `last error`, stderr never sets it).
