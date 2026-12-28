# pi-loops

English · [中文](README.zh-CN.md)

Schedule work in [pi](https://github.com/earendil-works/pi) and read the results when you return. A stateful loop remembers its last run and puts new findings in the project inbox. A plain scheduled job sends its prompt to the conversation that created it.

[Install](#install) · [Run your first loop](#your-first-loop) · [Choose an automation](docs/README.md#set-up-automation) · [Troubleshoot](docs/troubleshooting.md)

![A project inbox with a decision and two reports beside a pi conversation](docs/screenshot.png)

## Install

You need Node ≥ 22.6 on your PATH, pi ≥ 0.84.3, and a working model provider. Open pi and send a message to confirm the provider answers. In your shell, install the extension:

```bash
pi install npm:@alphacoder-v0/pi-loops
```

Start a new interactive pi session in your project. The extension adds the slash commands and attempts to install the `pi-loops` launcher. If your shell cannot find the launcher, follow [Getting the command onto your PATH](docs/cli.md#getting-the-command-onto-your-path). To try a source checkout for one session, use `pi -e .` from the repository. Loading two copies registers the same tools twice.

## Your first loop

In a project with a `TODO.md` file, add an unchecked item such as `- [ ] Review the release notes`. Enter the following commands in pi, one at a time:

```text
/cron add --stateful --name todo-watch "0 9 * * *" Read TODO.md. Report each unchecked item missing from your notes and record it in your notes.
/cron run todo-watch
```

The schedule is 09:00 on this machine. The second command runs the loop now. Once it finishes, use `/cron runs todo-watch` to inspect the run, `/cron state todo-watch` to read its notes, and `/inbox` to see the finding. Run it again with the file unchanged: the loop should recognize the item in its notes and report no new finding. If the result differs, [inspect the run transcript](docs/troubleshooting.md#a-loop-finished-without-the-expected-finding).

In pi, run `/pi-loops web` to open the browser. In the project inbox, find a report under **News**.
On the card, select **Ask pi to investigate** for a follow-up or **Dismiss…** to give a reason.
**Needs you** lists decisions and tool approvals. [Browser inbox actions](docs/loops.md#read-and-answer-in-the-browser)

Repeated failures appear in job status. Loops and trigger checks have no default run deadline. To pause this example, enter `/cron disable todo-watch`. For more ways to use notes, compare the [commit, dependency, and CI examples](docs/loop-examples.md).

A loop can use `head`, `tail` and `wc -l` on files in [its own notes directory](docs/loops.md#a-loops-notes)
without asking for approval. Dangerous commands and other loops' notes remain protected.
If `/cron runs` shows `delivery pending`, pi-loops will
[retry delivery](docs/loops.md#if-a-run-stops-or-cannot-save-its-result) from the saved result without
calling the model again. Wait for delivery before a downgrade.

## Before you leave it running overnight

Run `/cron cost` in pi to see today's automation spending. To set a daily cap, add this to `~/.pi/agent/loops/config.toml`:

```toml
[limits]
daily_budget_usd = 5.0
```

By default, a pi window starts the background process when there is work to run. Closing the window lets stateful loops continue. After a reboot, open pi or arrange for your [service manager](docs/cli.md#running-pi-loops-under-your-own-service-manager) to start the process. Use `/pi-loops status` to check it or `/cron disable --all` to pause every scheduled job in this project.

## The browser window, and the command line

| What you want to do | Where to start |
| --- | --- |
| Open a conversation from your shell | `pi-loops` opens the browser at a local terminal. Use `pi-loops --continue` to resume the latest conversation in this directory. [Terminal, SSH, and script commands](docs/cli.md#open-a-conversation). |
| Open the current pi conversation in a browser | Enter `/pi-loops web` in pi. [Sign in with a fresh link](docs/cli.md#a-fresh-link-pi-loops-open-and-pi-loops-web). |
| Connect a phone | Use a signed-in browser to [pair the device](docs/cli.md#from-a-phone). |
| Check automation after closing pi | Run `pi-loops status`. See [background operation](docs/cli.md#pi-loops-in-the-background). |

Open **Loops → Automation queue** or run `/cron queue` to see which automation runs are active or waiting.
Click **Run** on a waiting loop to keep its place and get one result card in this chat.
Repeated clicks on that wait still run the check once.
Cancel a waiting run with `/cron queue cancel <run_id>`. A running background task has **Stop this run**.
The chat queue at the top holds messages for one conversation. Clearing it leaves the automation queue intact.
Processes that use the same `PI_LOOPS_DIR` share [one automation limit](docs/configuration.md#queue-max_active_runs).
By default, one task runs at a time. To allow more, set `max_active_runs` under `[queue]` in `config.toml`.
With `[queue]` configured, a stateful loop keeps one pending run for all ticks that arrive while it runs.
Without it, pi-loops skips and counts those ticks.

### Keeping it up to date

Run `pi-loops upgrade --check` to look for a release and `pi-loops upgrade` to install it. [Upgrading](docs/cli.md#upgrading) explains how npm and Git installations differ and what happens to runs in progress.

**After upgrading to 0.30.0, restart any open pi windows.** They still use the previous extension.

- To get the new skills for a bundled recipe you installed, run
  [`/recipe update <name>`](docs/recipes.md#editing-updating-removing) in pi. Open a fresh session in
  the trusted project. Updating a recipe keeps existing job prompts.
- If a recurring stateful loop calls `wake_me`, remove that instruction. Start its action with
  [`/skill:loop-follow-up`](docs/loops.md#a-loop-wakes-itself) and describe when and what to check.
  Include a UTC offset or `Z` with a date. The loop needs Bash permission and the matching `pi-loops` on PATH.

### Uninstall

Stop pi-loops and remove the `pi-loops` launcher before removing the extension. pi-loops keeps
running in the background after the extension is removed, and nothing else stops it; the launcher
needs the package to run. `uninstall-launcher` removes only a launcher that pi-loops wrote:

```bash
pi-loops stop
pi-loops uninstall-launcher                       # add --dir <dir> if install-launcher --dir <dir> wrote it
pi remove npm:@alphacoder-v0/pi-loops             # or git:github.com/alphacoder-v0/pi-loops, or the checkout path — whatever you installed
```

State stays in `~/.pi/agent/loops` until you delete it. After a reinstall, `/pi-loops install-launcher`
in pi puts the command back, because a removed launcher is not written again by itself.

Returning to 0.22.8 needs the older job file. [Follow the downgrade procedure](docs/cli.md#return-to-0228) before starting that version. The stop flag in `ui.json` survives the downgrade. After upgrading again, pi-loops stays stopped until `pi-loops start` or until you open the browser with `pi-loops`.

## Commands

Use the [slash command reference](docs/commands.md) inside a conversation and the [command-line guide](docs/cli.md) from a shell. For example, `/inbox claim` in pi requests a follow-up, while `pi-loops inbox claim` records a claim so the calling program can do the work.

## Documentation

- [Choose an automation](docs/README.md#set-up-automation) for a schedule, a condition, a notification, or a goal. To try a local notification source, [receive a heartbeat from the example MCP server](examples/README.md).
- [Look up settings and files](docs/configuration.md) or [diagnose a missing run or finding](docs/troubleshooting.md#jobs-and-findings).
- [Write a local recipe](docs/recipes.md#try-a-local-recipe) to package a check for another project.
- [Understand how scheduled work survives closing the window](docs/design.md#2-work-in-a-window-and-in-the-background) or [integrate another program](docs/downstream.md).
- Read the [changelog](CHANGELOG.md) for release history and the [contributor instructions](https://github.com/alphacoder-v0/pi-loops/blob/main/AGENTS.md) to change pi-loops.

## Acknowledgements

Inspired by, and rewritten from, [pie](https://github.com/c4pt0r/pie).

## License

MIT
