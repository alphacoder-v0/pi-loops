# Troubleshooting

- [Jobs and findings](#jobs-and-findings)
- [Startup and upgrades](#startup-and-upgrades)
- [Browser access and conversations](#browser-access-and-conversations)
- [Integrations and session export](#integrations-and-session-export)

## Jobs and findings

### A job did not run

In pi, run `/pi-loops status`. If the window shows `loops paused: pi-loops could not start`, the command gives the reason and log path. Run `/cron` to check the job.

| What the job shows | What to do |
| --- | --- |
| `next …` | Check the scheduled time. The job can run in this window, another window, or the background. |
| `paused: <why>` | Read the reason in `/pi-loops status`. If an upgrade paused the scheduler, [check for an older process](#pi-loops-is-paused-after-an-upgrade). |
| `[session <id> — resume it to run]` | Resume the conversation once with `pi --resume`, or add the job again in this chat. |
| `[orphan: cwd missing]` | [Move the loop to its new project directory](#a-project-moved-or-changed-name). |

### A project moved or changed name

Loops and rules stay with the old path; `/cron all` and `/triggers`
from another project show them by id. A loop whose directory is gone is disabled after 30 minutes
and marked `[orphan: cwd missing]`. From a pi opened in the new directory, move each one with
`/cron set <loop> --cwd <new>` or `/triggers set <id> --cwd <new>`, then `/cron enable <loop>` or
`/triggers enable <id>` if it was disabled. pi saves trust per path, so the new directory may need
to be trusted again. Findings stay in the directory where they were found.

### A run failed

`/cron runs` shows the error; `/cron trace <job> 1` shows the sub-agent's
transcript; `pi --session <file>` resumes it. Loop runs and rule checks run in the background. They
use the credentials pi saved, the built-in tools of the chat the loop was made in (or the job's
`--tools`), the MCP servers in `mcp.toml`, and the project's own servers and settings only when pi
has saved trust for that exact directory (`/trust` in a pi opened there). A plain job's run in its
closed conversation uses pi's saved trust for that directory or a parent of it. They do not get `-e` extensions or flags from your pi
window, and they cannot answer permission prompts. The background process has the environment of
the process that started it: a pi window's, whose shell's exported keys it then has, or a service
manager's, which has none of them. `pi-loops status` names that process; `pi-loops restart` from a
shell gives it that shell's environment. Keys saved with pi's `/login` always reach it.

### A loop finished without the expected finding

Open the latest run with `/cron trace <job> 1`. A loop can finish without findings. If you expected a finding, check the reply for a complete `<inbox>…</inbox>` block. If the job uses `--verify`, run `/cron trace <job> 1 checker` to see which findings the checker dropped and why.

### A job costs more than expected

Run `/cron cost` to see the spend by job. Reduce how often the job runs or set `daily_budget_usd` under `[limits]` in `config.toml`. If a run reaches the daily cap, pi-loops interrupts it and keeps its scheduled run due. Dispatch can resume when the day changes or you raise the cap. See [costs and budget limits](loops.md#what-it-costs-and-capping-it).

## Startup and upgrades

### pi-loops is paused after an upgrade

After an upgrade from 0.24.2 or earlier, pi-loops is paused while an older
pi-loops still runs here. `pi-loops status` then prints this line first, with the pid it sees:

```text
pi-loops is paused after the upgrade, so that a pi that still runs an older pi-loops does not run your loops and rules a second time. An older pi-loops still runs here (pid 4242): close that pi, or end it (kill 4242). The pause ends by itself once no older pi-loops is seen here.
```

Close the pi process named in the message. The pause ends within about a minute.
`pi-loops resume` (or `/pi-loops resume`, or **Resume pi-loops** on the page) ends it at once, and
refuses while that pi still runs. A pi that is stopped (Ctrl-Z) or hangs still runs for this, as
long as its process is there. It cannot see a 0.24.2 terminal that you did not restart, so close
or restart those yourself.

### The background process still runs the old version

Run `pi-loops status`. An npm install under `node_modules` with no `.git` entry can switch to the newer version automatically. If a run or page turn is still in progress, status shows what the background process is waiting for. If the newer version fails to start, status shows the reason after a `!`. For a checkout or a Git install, run `pi-loops restart` to load the new version. See [Upgrading](cli.md#upgrading).

### pi exits with a tool conflict

If pi reports `Tool "cron_create" conflicts with …`, check the packages in `~/.pi/agent/settings.json`. A local checkout and an installed copy both register the same tools. Older versions could show the duplicate as `/cron:1`.

Choose the copy you want to keep. For each extra copy, run the command that matches how you installed it.

To remove an extra npm package, run this command.

```sh
pi remove npm:@alphacoder-v0/pi-loops
```

To remove an extra GitHub install, run this command.

```sh
pi remove git:github.com/alphacoder-v0/pi-loops
```

For an extra local checkout, use `pi remove /path/to/your/checkout` with the path in the package list.

Start pi with the copy you kept. Run `/pi-loops install-launcher` there so the launcher points to that copy.

### The background process is running but does not answer

If `pi-loops status` says the process “is not answering”, check `host.log`. If a temporary-file cleaner removed the control socket, pi-loops creates it again on its next 30-second tick and logs the repair. Run `pi-loops status` again. If the socket exists and the process still does not answer, inspect the last log entry. To stop the process, use `pi-loops stop`, which can send SIGTERM when the control channel fails.

### The background process started by itself

A window starts pi-loops when there is work to run, and
`pi-loops status` shows its state; `pi-loops stop`
stops it until `pi-loops start`, or until `pi-loops` opens the page. `[host] auto = false` prevents windows from starting it.
After testing with a throwaway `PI_LOOPS_DIR`, remember that pi-loops it started outlives the pi
that spawned it — it is polling and billing against *that* directory until stopped.

## Browser access and conversations

### A new browser asks you to sign in

“This browser has not been here before” means the browser has no sign-in cookie for this address. This can happen in a private window or after you clear site data.

- On the host machine, run `pi-loops open` in a terminal or `/pi-loops web` in pi. Open the link in the browser you want to use.
- For another device, run `pi-loops pair` on the host and enter the code on the device. You can also press **add device** in a signed-in browser, scan the QR code, and enter the six digits.

### A phone cannot reach the page

By default, the server listens on the host's loopback address. For a phone on your tailnet, run `tailscale serve --bg 4173` on the host. For a phone on a trusted local network, set `host = "0.0.0.0"` under `[page]` in `config.toml`, then run `pi-loops restart`. See [access from a phone](cli.md#from-a-phone) for addresses, pairing, and transport security.

### The QR code does not open the page on a phone

The QR encodes the address *the browser you
pressed the button in* is using. Press it in a window that is on `127.0.0.1` and there is no
address a phone could use — it says so instead of drawing one. Open the tailnet or LAN address on
the desktop first, then press it there. Where the machine has several addresses, the dialog lists
them with the interface each belongs to; a docker or libvirt bridge is not the one.

### The port is already in use

If the message says “an older pi-loops page is still open on 127.0.0.1:4173”, press Ctrl-C in the terminal running that page. The background process takes the port within 30 seconds.

If the message says the port “is used by another program”, set `port` under `[page]` in `config.toml`, then run `pi-loops restart`. Run `pi-loops` to open a signed-in window. Pair your other browsers again because the port is part of the address.

### A pairing code stopped working

Press **Add a device** again to get a new code. A code lasts up to ten minutes and works once.
Closing the dialog or requesting a new code retires the previous code.
After twenty incorrect guesses, request another code.

### Every device was signed out

Something removed `~/.pi/agent/loops/web-token`, or
`PI_LOOPS_DIR` points somewhere new — the token is that file, and every paired device is recorded
against it in `web-devices.json`.

### A conversation stops showing replies

Reload the page at its usual address. After a server restart, a tab can still have the event number from the previous process. Since 0.12.2 the page detects this and displays “the conversation above was reloaded”. An older tab needs a manual refresh. Since 0.12.4 a bar at the top tells you when a newer page is installed.

### The browser refuses a slash command

The browser runs `pi --mode rpc`. You can type extension commands and skills there. For a pi built-in command, the page points to the corresponding button if one exists. To log in, run `/login` in a pi terminal, then start the browser.

## Integrations and session export

### An MCP server shows `disconnected` or `auth_failed`

`/triggers sources` has the last error.
Bearer tokens come from a `PI_MCP_TOKEN_*` variable or, for a server in your own `mcp.toml`, pi's
credential store; endpoints must be https except
127.0.0.1. See [MCP configuration](mcp.md#configuration).

### A custom notification never triggers a rule

Check the notification for `_meta.pi_dedup_key`. Without a key, pi-loops records and counts the event but skips rule evaluation. See [MCP notifications](mcp.md#notifications--triggers).

### Hooks do not run

Startup warnings list malformed rules. Project hooks need
`allow_project_hooks = true` and a project that pi trusts (`/trust` and restart pi, or `--approve`). `agent_*`, `turn_*`, `message_*`, `tool_*` and `compaction` fire in the pi you are talking to.
`run_start` / `run_end` fire only in pi-loops in the background, for loop runs (output in
`host.log`); a plain job fires neither. Sub-agents fire nothing. See [hooks.md](hooks.md).

### Session export says the session is ephemeral

Send a message in a saved session, then run `/session-export` again. pi writes the session file after the first message. A session started with `--no-session` has no file to export.
