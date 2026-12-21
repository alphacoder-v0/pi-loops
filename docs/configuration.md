# Configuration

Everything lives under `~/.pi/agent/loops/` (override: `PI_LOOPS_DIR`).

| File | Purpose |
|---|---|
| `config.toml` | `[queue] max_active_runs` (default 1), `[cron] catch_up = true` / `max_concurrent_runs` (fallback) |
| | `[triggers] poll_interval_secs = 600` (optional `run_timeout_secs`), `[limits] daily_budget_usd = 0` |
| | `allow_project_hooks`, `[hooks] mode = "sync"`, `[host] auto = true`, `[danger] allow = []` |
| | `[page] port = 4173` / `host = "127.0.0.1"` / `allow_host = []` |
| `logs/pi-<pid>.log` | what each pi process diagnosed: jobs disabled, writes that failed, sub-agent warnings. Rotated at 2 MB, newest 5 processes kept |
| `mcp.toml` | MCP servers — see [mcp.md](mcp.md) |
| `hooks.toml` | lifecycle hooks — see [hooks.md](hooks.md) |
| `ui.json` | preferences that outlive a session: `panel` (written by `/cron panel on\|off`); `model` / `thinking` — the last ones you chose in the browser page, applied to the next session that does not say otherwise; `host` (`"stopped"` after a manual stop); `launcher` (`"declined"` after `uninstall-launcher`, so the launcher is not written again; `"failed"`, with `launcherFailedIn`, the directory a write failed in, so it is retried only when that changes); `heldJobsNotice` (the one-time notice about plain jobs of closed conversations); `lastPage` (the conversation `GET /` opens) |
| `jobs.json`, `triggers.json` | cron jobs and trigger rules (machine-global, each with a `cwd`) |
| `jobs.json.bak` | the last `jobs.json` that read cleanly, kept so a damaged store can be restored |
| `clock.json` | each job's cursor: the slot it last fired or owes, when it last ran, how many runs, skipped overlaps |
| `jobs.json.v2.bak` | the `jobs.json` that 0.24.2 or earlier left, kept by the start that converted it to version 3 |
| `state/<id>.md` | loop notes; plain Markdown, editable |
| `inbox.jsonl` | the inbox (past 1 MB the oldest triaged findings are dropped; nothing still new) |
| `runs.jsonl`, `triggers-audit.jsonl` | run log (halved past 1 MB) and trigger audit (2 MB) |
| `run-queue.json` | persistent automation admission items and recent terminal queue outcomes. It references existing request rows and never stores prompts |
| `run-queue.lock` | short-lived lock used while claiming, heartbeating or completing a RunQueue item |
| `spend.json` | per-day totals of what rotation dropped from the run log, so a daily budget still counts it |
| `sessions/<job-id>/`, `sessions/triggers-<project>-<hash>/` | sub-agent transcripts (20 per job, 40 per project's checks; the hash of the project's path keeps two projects named alike apart) |
| `host-service.json`, `host.log` | pi-loops process record (pid, version, heartbeat, the page's address and token, or why the page is waiting; 0600) and log |
| `host-spawns.json` | pi-loops start attempts, the retry backoff and the crash pause |
| `host-service.sock` | pi-loops' control socket (0600): status, abort, run, stop, and opening a conversation in the page. On Windows a named pipe instead (`\\.\pipe\pi-loops-<hash>`), with no file in this directory |
| `pages/<session>.json` | one per conversation open in the page: its pi's pid and start time, and when a tab last used it (0600). A pi-loops that restarts stops the pis these name, rather than adopt them |
| `pages/args/<session>.json` | the pi arguments of the launch that last opened that conversation in the page (0600). Kept after its pi stops: a pi the page starts again for it gets the same ones |
| `upgrade-hold.json` | written when an upgrade converts the directory: while it is there nothing automated runs; it is removed when no older pi-loops runs here |
| `leases/<session>.json` | which process holds each conversation |
| `requests/<session>.jsonl` | requests addressed to a conversation (rule results), each kept until it is in the conversation or in the inbox as a dead letter. The file is named for the queue's lane: a conversation's lane is its session id; a name that starts with `@` (`@cron-…`, `@check-…`) is a loop's or a project's checks' lane: a project's pushes and periodic checks wait there. A line is version 3; a version 2 line that 0.24.2 wrote is read as it is |
| `seen.json` | when each project was last looked at (`/inbox`, or the page's Mark project seen), for the terminal's "since you last looked" line and the page's New since you last looked line |
| `*.lock` | short-lived locks around writes |
| `clock.json` `checks` | when each project's rules were last checked, so a project is not checked twice in one interval (0.24.2 kept this in `polls.json`, and its push dedup window in `dedup.json`; pi-loops removes both at start) |
| `clock.json` `pushes` | `derived`: the number (`seq`) of the last push in `events.jsonl` whose rows pi-loops in the background wrote. At start it writes the rows of the pushes numbered after it that were received in the last five minutes (a crash came between the two writes), and of no push numbered before it, whatever became of that push's rows. The first start of this version, a start that finds no `pushes`, or one that finds a number past the last one stored (`events.seq` and the log were removed), sets it to the last number given (0 when none was) and writes no rows |
| `events.jsonl`, `events.1.jsonl`, `events.seq` | what arrived from outside (an MCP push, a gate's reading), one line per event as received, each with its `seq`: larger than any number given before it (a failed append or a crash skips one). Past 2 MB the log is renamed to `events.1.jsonl` (the one before is dropped), and the events a waiting row names are copied into the new file with their numbers. `events.seq` holds the last number given |
| `web-token` | the browser page's token, mode 0600. It lives in a file rather than being made per start so the address stays the same one and a signed-in device stays signed in across restarts and upgrades. Delete it and run `pi-loops restart` to sign every device out. The first 0.24 start replaces a token from an earlier version once, and writes `web-token.v024` beside it to record that; a token you write into `web-token` after that is kept. A `web-token.v024` that is not a regular file (a symlink, even a dangling one) stops pi-loops from starting, as a `web-token` symlink does |

Project-level: `<project>/.pi/mcp.toml` (trusted projects only) and `<project>/.pi/hooks.toml`
(when allowed, and for trusted projects only).
An invalid `[triggers] poll_interval_secs` is reported at startup
and ignored.

## `[cron] max_concurrent_runs`

This setting still applies when `[queue] max_active_runs` is absent. To keep the previous limit of
three and continue to skip ticks while a loop runs, set `max_concurrent_runs = 3` under `[cron]`
without adding a `[queue]` section.

## `[queue] max_active_runs`

By default, one automation task runs at a time per `PI_LOOPS_DIR`, including after an upgrade.
Scheduled loops, conversation jobs, checks, pushes, goal evaluations and manual runs share that
limit. A maker and its inline checker use one place together.

Set `max_active_runs` to a positive integer to override `[cron] max_concurrent_runs`.
This example lets two tasks run at a time.

```toml
[queue]
max_active_runs = 2
```

Processes that use the same `PI_LOOPS_DIR` share a persistent queue.
An open window and the background process read the limit again before each start. Lowering the limit
lets active runs finish. New runs wait until the active count falls below the new limit.
An ordinary chat can still use the model at the same time. To limit all sessions, set a limit at the
provider or endpoint too.

The next eligible task starts when a place opens. The normal tick also checks for waiting work.
Adding a `[queue]` section also changes what happens when a stateful loop is due while it runs.
The first new tick queues one more run. Later ticks join that waiting run. The two runs never
run together, even if the limit exceeds 1. Failure pauses still apply. **Run** joins a waiting check.

An empty `[queue]` section keeps the existing limit and enables that behavior. Without the section,
or if `max_active_runs` is invalid, an overlapping tick is skipped and counted as before.
See [automation controls](loops.md#automation-queue) for waiting positions and cancellation.

If a process exits during a run, another process can recover its work after the lease expires.
A late heartbeat from a live process keeps the run active. This gives at-least-once execution.
Use an idempotency key or reconcile prior results before repeating an external write, such as
sending a message, deploying a build or placing an order.

## `[host] auto`

`true`, the default: a pi window starts pi-loops in the background when there is a loop, a rule, a
push server or a closed conversation's plain job to run, and pi-loops keeps running after every
window has closed. `false` means what it meant in 0.22.8: loops run only while a pi window is open.
The first window still starts pi-loops; loops, rule checks and `/cron run <loop>` work in that
window; and pi-loops leaves once the last window has closed, after giving the window that started it
a minute to announce itself. Nothing runs with no window open, and the line a quitting window prints
says so. The browser page counts as a window: `pi-loops` opening it starts pi-loops, and a
conversation open in the page, or a tab on one, keeps it running. pi-loops leaves once the last
terminal window, page conversation and tab are gone. A `pi-loops start --foreground` run by a service manager, or a `pi-loops start` /
`/pi-loops start` you typed, is yours to stop, and stays either way. An invalid value is reported at startup and leaves the default.

## The cap on a scheduled turn

A plain job's prompt runs under the job's own `--tools` and the dangerous-command policy
([loops.md](loops.md)) wherever it runs, and so does the turn an MCP server's `inject_and_run` push
starts, under the dangerous-command policy alone ([mcp.md](mcp.md)). A dangerous command, or a
command outside them, is not run: pi-loops asks you, in the conversation and in the inbox, and the
turn goes on without it. A yes runs it once, after the current turn ([loops.md](loops.md)). A tool
outside them that is not a command is refused, since a card cannot show what it would do. This is
the same in an open window and in the background. `[danger] allow` applies in both places. The guard
asks nothing about three of pi-loops' own tools: `cron_list` and `list_triggers` only read;
`cron_create` in such a turn makes a job capped to the turn's tools, so it widens nothing; and
`new_trigger` writes a proposal. `cron_remove`, `set_cron_job_state`, `remove_trigger` and
`set_trigger_state` are asked about at every call in a scheduled turn, in a window or in a closed
conversation, with the tool's name and its input on the card, and are refused in a loop's or a
check's run. The cap holds until the turn settles, through pi's own retries and follow-ups. A row
written into `requests/<session>.jsonl` by anything but this window, with a source that would make
it yours, runs as a scheduled turn with no declared tools: the danger check asks you. Your own
turns, a `/goal` continuation, a recipe hand-off and `/new-trigger` never ask:
they are yours, and a message you send into a scheduled turn makes the rest of it yours too.

Nothing turns the cap off. `[engine] window_guard` is no longer a setting in 0.24.3: a
`config.toml` that still sets it is read, the key is ignored, and pi-loops reports one line at
startup that asks you to remove it.

### Allow a command

In `config.toml` in the loops directory, the `[danger]` table can allow a command that would
otherwise require approval under the dangerous-command policy.

```toml
[danger]
allow = ["rm -rf /var/cache/mybuild"]
```

This entry covers the named directory and paths inside it, such as `/var/cache/mybuild/tmp`.
An extra argument such as `/`, a path that escapes the directory, or a second command after
`;` puts the command back through the policy check.

## Flags and environment

| | |
|---|---|
| `--trigger-poll-secs <n>` | ignored: pi-loops checks rules every `[triggers] poll_interval_secs`; passing it warns at session start |
| `PI_LOOPS_DIR` | relocate the data directory |
| `PI_ALLOW_PROJECT_HOOKS=1` | allow project hooks. `true` works too; anything else is off |
| `PI_LOOPS_HOST=off` | prevent this process from starting pi-loops (any case) |
| `PI_LOOPS_HOST=1` | in a `pi -p` run, make sure pi-loops runs in the background, as a window does. `true` works too. A window and the page always do; one variable, two meanings, read in `src/config.ts` (`hostEnv`) |
| `PI_LOOPS_PAGE_PORT=<n>` | the browser page's port, 0 to 65535 (0 takes a free one); it wins over `[page] port`. Read when pi-loops in the background starts, so set it for `pi-loops restart` |
| `PI_LOOPS_DEBUG=1` | add a line per provider retry, compaction and tool call of a sub-agent run to `logs/pi-<pid>.log` |
| `PI_BIN` | the pi executable to start for `pi-loops --tui` and for each conversation in the page; without it the page starts the pi that pi-loops in the background runs on, never the one on `PATH` |

## What is remembered between sessions

A session opens on pi's default model, so choosing the same one every morning was the first thing
the browser page asked of anybody. Changing the model or the thinking level there records it in
`ui.json`, and `pi-loops` applies it when it starts the next session — the terminal window too,
since the launcher is what applies it.

It is not applied when you said which model yourself (`pi-loops --model …`), and not when the
session already has one: `--continue`, `--resume`, `--session` and `--session-id` keep the model
their conversation was had with. Delete the keys from `ui.json` to go back to pi's default.

A `--model` — yours or the remembered one — lasts as long as the process, not as long as the
session: pi re-resolves it every time the session inside the process is replaced. So **resume** in
the browser page re-applies the model the session it is going back to was last using, which is
what a fresh `pi --resume` would have done.

## When an error in a file is shown

A window reads `config.toml`, `hooks.toml` and `mcp.toml` when it starts and shows each error as a
warning. pi-loops in the background reads `config.toml` again every minute and `mcp.toml` again when
it changes: an error that an edit adds is written to its log and shown in the open windows.

## `[page]`

The browser page's address. pi-loops in the background serves it, so it is set here rather than on
the command line, and a change takes effect after `pi-loops restart`. Full explanation in
[cli.md](cli.md#the-address).

```toml
[page]
port = 4173
host = "127.0.0.1"
allow_host = []
```

| | |
|---|---|
| `port` | default 4173, fixed on purpose so the address is worth bookmarking. Unset, only the default loops directory uses 4173: a loops directory moved with `PI_LOOPS_DIR` takes a free port, so two of them do not fight over one, and asks for the same one again at the next start (kept as `pagePort` in its `ui.json`), so a page left open finds it after a restart. Set here, it is used for any loops directory, so a moved one keeps its address across restarts. `PI_LOOPS_PAGE_PORT` wins over both. A port another program holds costs the page, never the loops: `pi-loops status` and `host.log` say so |
| `host` | the address to bind. Anything but loopback puts the page on the local network, unencrypted: `host.log` says `page on the local network, unencrypted: http://<ip>:<port>/`, and anyone on the wire can read the cookie. `tailscale serve` gets a phone in over TLS with the page still on loopback |
| `allow_host` | names the page answers to in the `Host` header besides loopback and a tailnet's, for a reverse proxy in front. A name resolved by public DNS puts the token alone in charge of keeping strangers out |

Tailnet names (`*.ts.net`) are accepted from a tailnet connection without `allow_host`, which is
what makes `tailscale serve --bg 4173` work with the page still on loopback. An invalid value is
reported at startup and leaves the default.

### The browser page

`pi-loops` takes these for itself and passes everything else to pi. Full explanation in
[cli.md](cli.md); this is the list.

| | |
|---|---|
| `--web` / `--tui` | which window, when the guess is wrong |
| `--no-open` | print the page's address without opening a browser |
| `--loops-dir <dir>` | the same thing `PI_LOOPS_DIR` does |
| `--port`, `--host`, `--allow-host` | refused (exit 2) with the `[page]` lines that replace them |
| `--no-auth` | refused (exit 2): gone in 0.24, the page is always behind its token |

## Per-job options (`/cron add`)

`--name` (without it, the job is named from the first words of its prompt, such as
`check-new-issues`, with `-2` added when that name is taken), `--cwd <dir>`, `--model provider/id`, `--thinking <level>`, `--tools a,b`
(allowlist for the sub-agent), `--timeout 20m` (no time limit by default), `--catchup` / `--no-catchup` (default: loops on, plain jobs off), `--stateful` (or `--loop`),
`--inject` (a plain job — the default, spelled out), `--verify`, `--checker-model provider/id`. Change model, thinking, timeout or name later with
`/cron set <id> …` (`-` = follow the running session). Sub-agents run inside the interactive pi
(pi's SDK) and share its live MCP servers, its `-e` extensions, system-prompt and skill flags, its
model unless the job pins one, and the project's trust when they run in the same project.
