# Commands in pi

Enter these slash commands in a pi conversation. For shell commands such as `pi-loops status`, see the [command-line guide](cli.md).

## Schedule and inspect jobs

| Command | What it does |
|---|---|
| `/cron add [--stateful] [--verify] "<schedule>" <prompt>` | Schedule a job: a plain job sends its prompt to this conversation; `--stateful` makes a loop that runs in the background, with memory and inbox routing; `--verify` adds the checker |
| `/cron`, `/cron all` | This project's jobs, or every project on this machine |
| `/cron enable\|disable\|remove <ref>` | Enable, pause or remove one job — and write an audit entry into the session, as `add` does. `remove` takes a name of this project or the exact id of a job anywhere, so a name never reaches a checkout you are not in |
| `/cron disable --all` | Pause every job in this project (`--all-projects` for the machine); `/cron enable --all` resumes |
| `/cron run <ref>` | Ask pi-loops to run a loop now; a plain job runs in its conversation: in the window holding it, or in the background when it is closed |
| `/cron state <ref>` | The loop's notes — the Markdown it carries from one run to the next |
| `/cron runs [ref]` | The run log: when it fired, what it cost, what it found |
| `/cron trace <job> [k] [checker]` | The k-th latest run's full sub-agent transcript, maker or checker |
| `/cron set <job> …` | Change a job in place — `--prompt`, `--schedule`, model, thinking, timeout, name — keeping its id, and therefore its notes |
| `/cron cost [today\|7d\|all]` | What automation has cost, against `[limits] daily_budget_usd` |
| `/cron scheduler` | This window, its conversation, and pi-loops status |
| `/pi-loops start\|stop\|restart\|status` | Start, stop, restart or show pi-loops |
| `/cron gc` | Remove plain jobs whose session was deleted (they are parked as disabled first) |
| `/cron panel on\|off` | The panel above the editor: Rules, Loops, Runs, MCP |
| `/cron snapshot` | Write what only this process knows — connected MCP servers and their tools, active tools, hooks, whether pi-loops is running and its pid — into the session as a `pi_loops_snapshot` entry, for a front end that is not a terminal |

## Answer findings and manage a goal

| Command | What it does |
| --- | --- |
| `/inbox [list\|all\|open <n>\|claim <n>\|dismiss <n> [reason]\|cancel [n]\|clear] [--all]` | Triage findings from stateful loops. `cancel` takes back a yes that has not started. This project's by default, `--all` for every project — the same scoping `/cron` and `/triggers` use. A reason given with `dismiss` is shown to the loop's next run |
| `/goal [<condition>]`, `/goal pause\|resume\|clear` | Hold the session to a stop condition: after every turn an evaluator with no tools decides whether it is met, and sends the agent back to work if not (max 8 continuations). Bare `/goal` shows the one in force |

## Manage trigger rules

| Command | What it does |
| --- | --- |
| `/new-trigger --json <object>` | [Propose a condition and action without a model turn](triggers.md#rules) |
| `/new-trigger <natural language>` | Create a condition-based rule ("when ~/build.done exists, run cargo test") |
| `/triggers [status\|rules\|enable\|disable\|remove\|running\|audit [N]\|abort]` | Dynamic rules: what exists, what is running, what happened |
| `/triggers run <id>` | Check one rule now instead of waiting for its poll slot |
| `/triggers set <id> --model\|--thinking\|--timeout` | Change what a rule runs with — the settings that decide how an unattended action behaves |
| `/triggers sources`, `/triggers hooks` | Every source feeding the trigger runtime: each connected MCP server, whose notifications can fire a rule; the local crontab; the dynamic checker |
| `/triggers panel [on\|off]` | The same panel, toggled from the trigger side |

## Move sessions, install recipes, or open the browser

| Command | What it does |
| --- | --- |
| `/session-export [path]`, `/session-import <path>` | Portable `.pisession` archive: transcript + jobs + rules + loop state (in the browser front end, `/session export` and `/session import` too; `/sessions` lists) |
| `/session-share [--public]` | Upload a redacted transcript as a GitHub gist via `gh`, after showing you what it contains. (pi has its own `/share`, which sends the raw session elsewhere first — see [docs/session-archive.md](session-archive.md)) |
| `/recipe [list\|show\|add\|update\|remove <name>]` | Install a packaged way of running this project on loops — the issue tracker as a state machine, or one research experiment per run — with one question and one confirmation ([docs/recipes.md](recipes.md)) |
| `/pi-loops web` | Open this conversation in the browser page, and copy its one-use link |
| `/pi-loops [install-launcher \| uninstall-launcher]` | Version and paths; `install-launcher` puts the `pi-loops` command on your `PATH`, `uninstall-launcher` removes it |

## Schedules and job names

A schedule is a 5-field cron expression, or one of `hourly` / `daily` / `weekly` (also `每天`), or
`every 30m`, `in 10m`, `at <ISO>`. The `@hourly` / `@daily` / `@weekly` / `@monthly` spellings work
too, and they are not the same thing: `daily` is 09:00, `@daily` is midnight. All of it runs on this
machine's clock ([which clock, and what the twice-yearly change does to
it](loops.md#time-and-which-clock-it-is)). A `<ref>` is the number on screen, the job id, an
unambiguous prefix of it, or its name: the `--name` you gave it, else the one made from the
first words of its prompt (`check-new-issues`) — and `/crontab` and `/loop` are aliases of
`/cron`.
