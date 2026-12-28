# Source map

Paths are relative to the repository root. When you add or move a file under `src/`, update its entry here and run `npm run check:docs`.

## Find the change

| Task | Behaviour to preserve | Start here | First check |
| --- | --- | --- | --- |
| Change when a job runs or how `/cron set` edits it | [Changing a job in place](../loops.md#changing-a-job-in-place) | [job-edit.ts](../../src/job-edit.ts) decides the edit, [clock.ts](../../src/clock.ts) commits the slot | [Job edits](../../test/job-edit.test.ts) or [clock scenes](../../test/clock-scenes.test.ts) |
| Change launcher defaults | [Open a conversation](../cli.md#open-a-conversation) | [resolveUiMode](../../src/cli.ts) chooses web or terminal, and [noTerminalRefusal](../../src/cli.ts) handles a launch without a terminal | [Launcher behavior](../../test/cli.test.ts) |
| Fix a lost or repeated MCP push | [Trigger evaluation](../triggers.md#evaluation), [MCP notifications](../mcp.md#notifications--triggers) | [events.ts](../../src/events.ts) stores what arrived, [push.ts](../../src/push.ts) replays it into a lane | [Crash at each write](../../test/push-crash.test.ts) |
| Fix delivery to an open or closed conversation | [Window and background delivery](../design.md#2-work-in-a-window-and-in-the-background), [lease and held turn](../../CONTEXT.md) | [engine.ts](../../src/engine.ts) decides which row to take, [window-executor.ts](../../src/window-executor.ts) and [background-executor.ts](../../src/background-executor.ts) deliver it | [Engine](../../test/engine.test.ts), [held turns](../../test/sim-held.test.ts) |
| Change what a yes in the inbox permits | [The inbox](../loops.md#the-inbox) | [guard.ts](../../src/guard.ts) judges the call, [ask.ts](../../src/ask.ts) defines transitions, [answers.ts](../../src/answers.ts) writes them | [Answer protocol](../../test/ask.test.ts), [resumed runs](../../test/answer-lanes.test.ts) |
| Change an Inbox button or another browser action | [Page behaviour and named tests](../web-ui-parity.md) | [web/page.js](../../src/web/page.js) handles input, [page-server.ts](../../src/page-server.ts) handles requests | [Page interaction](../../test/web-page.test.ts) or [server response](../../test/page-server.test.ts), then browser journeys |
| Change how pi's agent chooses a loop or trigger | [Shipped skill](../../skills/pi-loops/SKILL.md#choose-the-task) | Keep the skill consistent with the descriptions the model receives in [tools.ts](../../src/tools.ts). | [Schedule wording and inbox CLI](../../test/scoping.test.ts), [gate refusal wording](../../test/tools.test.ts) |
| Write or edit a packaged recipe | [Recipe authoring](../recipes.md#writing-a-recipe) | Edit the manifest and playbooks in [recipes/](../../recipes/). The run reads the playbook unattended. | [Packaged manifests and playbooks](../../test/recipe.test.ts) |
| Change which project hooks or MCP credentials can load | [Hook settings](../hooks.md), [MCP configuration](../mcp.md#configuration) | [trust.ts](../../src/trust.ts) decides project trust. [hooks.ts](../../src/hooks.ts) gates project hooks. [mcp.ts](../../src/mcp.ts) distinguishes project and user credential references. | [Project hook trust](../../test/hooks.test.ts), [credential source](../../test/mcp-token.test.ts) |
| Change a recipe format, hook payload, or CLI output consumed by another program | [Public contract](../../CONTRACT.md), [downstream examples](../downstream.md) | [recipe.ts](../../src/recipe.ts), [hooks.ts](../../src/hooks.ts), or [cli.ts](../../src/cli.ts) | `npm run check:downstream` and `npm run check:contract` |
| Change when a goal stops | [Goal limits](../goal.md#what-bounds-it) | [goal.ts](../../src/goal.ts) | [Goal evaluation](../../test/goal.test.ts) |
| Change a session export or import | [Session archives](../session-archive.md) | [archive.ts](../../src/archive.ts) | [Archive round trip](../../test/archive.test.ts) |
| Raise the minimum supported pi version | [Install requirements](../../README.md#install) | Set the minimum in [pi-floor.ts](../../src/pi-floor.ts). Keep the version check before the dynamic import in [extension-entry.ts](../../src/extension-entry.ts). | [Version refusal, dynamic import, and both READMEs](../../test/pi-floor.test.ts) |
| Change when the background follows an upgrade | [Upgrading](../cli.md#upgrading) and [background hand-over](../design.md#30-background-process-upgrades) | [handover.ts](../../src/handover.ts) | [Hand-over decisions](../../test/handover.test.ts) |

For other modules, use the [layout below](#layout). For a reported symptom, start with [troubleshooting](../troubleshooting.md). For configuration and file locations, use [configuration](../configuration.md).

## Layout

```
src/extension-entry.ts      what pi loads: checks pi's version (src/pi-floor.ts), then imports src/pi-loops.ts
src/pi-loops.ts             the extension: commands, tools, lifecycle, badge, panel
src/cli.ts                  `pi-loops`: the session launcher (web or terminal) and export|import|start|stop|restart|status|abort|recipe|inbox
src/cli-route.ts            how `pi-loops` reads its first words (`cliRoute`: launch, subcommand, help, version), and the flags a launch takes; the command policy asks it too
src/cli-entry.mjs           the bin that loads it
src/ts-entry.mjs            how an .mjs entry point imports this package's .ts: Node's type stripping, or pi's jiti under node_modules
src/pi-floor.ts             the oldest pi this extension loads into, read before anything else is imported

the pipelines
src/backoff.ts              the one table of waits after a failure: a row, a loop, a rule check
src/job-status.ts           what a list shows for one job, folded from its clock, rows and run history; `listedJob`, a loop's run, failures and last error as every list reads them; what `/cron cost` says
src/clock.ts                the schedule cursor in clock.json, pure tick decisions and their compare-and-set writes
src/settle.ts               how a plain job's turn ends, as one table: what becomes of its row and of its job, for each way a run ends
src/loop-result.ts           keep a checked result until both the inbox and the notes have it
src/file-spec.ts            file comparison constraints shared by recipes, edits, dispatch and execution
src/file-change.ts          a recipe that compares numeric fields in one public file without a model
src/loop-run.ts              one loop run, its stop record, and its ordered closing writes
src/notes.ts                a loop's notes: the one cap at the write, the `[reported]` lines, the `[notes-files]` lines
src/ticker.ts               one process timer and its typed, ordered riders
src/stores.ts               stores of a loops directory, opened once, job removal, and a person's on or off of a job (`switchJob`)
src/push.ts                 what a stored push becomes: a row in each project's check lane, decided over the event log and the lane under its lock, or a delivery into a chat; its replay
src/check-run.ts            one check of a project's rules: the sub-agent run, its audit rows and findings, its run record in the check lane, its promotions
src/check-tick.ts           a project's periodic check as a row: the poll interval, the rules' gates, then one `check:` row in the check lane
src/gate.ts                 a gate: a look before a model is asked (a path's `stat`, a command's digest) and whether it wakes; `pathOnlyCondition`
src/triggers.ts             rule store, parsing, prompt, dedup window
src/goal.ts                 /goal: the stop-condition state machine, evaluator prompts, continuation budget
src/ask.ts                  a question from a background run and its answer, as values: the shapes, the table of steps, the pure deciders, and `PROTOCOL`, the writes of each transition in order
src/answers.ts              the writers of every transition of an answer: the one module that holds inbox.lock and a lane's lock together
src/tools.ts                the cron/trigger tool definitions (interactive session and sub-sessions)
src/watch-request.ts        validate watch requests and direct Bash receipts
src/follow-up.ts            validate follow-ups and set the active loop's own wake
src/watch-proposal.ts       validate and store disabled proposals from a window, slash command or tool
src/watch-plan.ts           a watch from one sentence, as the question cron_create and new_trigger ask before they create: the plan, its card, the dialog's title and options, and the one place an answer becomes store fields
src/protocol.ts             <loop-state>/<inbox>/<verdict> protocol, caps
src/schedule.ts             cron / every / once parsing, due computation
src/job-edit.ts             what /cron set decides, as a function: which stamp to anchor, what runs next
src/recipe.ts               what /recipe decides: manifest parsing (each [[job]] checked as the /cron add line it stands for), install, exclude, update merge
src/args.ts                 the arguments of /cron add, /cron set, /cron trace and /inbox claim|dismiss|open
src/thinking.ts             which thinking levels exist, asked wherever one is typed or handed over
src/slots.ts                the one sub-agent concurrency pool both pipelines and /goal draw from
src/run-list.ts             the runs that are going in this process, as one list; a claim on a row is written only through it
src/automation-list.ts      project jobs and rules for the shell and the model
src/job-health.ts           which loops and trigger rules count as failing, and the badge/summary line and `[failing ×N]` mark that say so
src/job-signal.ts           what a loop's runs came to: findings filed, claimed, dismissed, and the quiet streak `/cron` marks
src/job-lines.ts            the `/cron` listing itself, out of the unimportable extension so a marker or column is testable
src/rule-lines.ts           what `/triggers` prints, out of the unimportable extension so a test reads the lines a person reads
src/job-name.ts             the name a loop gets when it is made without one
src/job-owner.ts            where a job runs, as one question the scheduler, the lists and `/cron run` all ask the same way
src/job-tune.ts             the one change the page suggests for a loop, decided from its signal, never applied by itself
src/run-card.ts             what a finished run writes into the conversation, and which runs are fresh (`freshRuns`); what `/cron runs` and `/cron trace … checker` say
src/inbox-card.ts           a finding as a person reads it: card, terminal line, `screenText`, and the claim prompt
src/activity.ts             the page's activity strip and attention counts, computed from the run, audit and inbox files

running a sub-agent
src/runner.ts               SubagentRunner interface, result shape, the parent's inheritable flags
src/sdk-runner.ts           the in-process runner on pi's SDK (createAgentSession per run)
src/danger.ts               the dangerous-command policy for unattended runs
src/guard.ts                the guard of every unattended turn: `judgeCall`, the one decision (declared tools, the dangerous-command policy, which call needs a person) for a background run and a window's scheduled turn; the question a background run files, the one call a yes admits once (seats), and the synthetic extension that applies it inside every sub-session
src/transcript.ts           a sub-agent's session file, folded into readable lines

running with no pi open
src/host.ts                 the always-on pi-loops process: claim, self-check
src/host-entry.mjs          the process pi-loops runs as, loading TypeScript under node_modules
src/host-control.ts         the service record and ensure/spawn/evict decisions
src/host-control-channel.ts the control socket: status, abort, stop, run, upgrade, handover, ring, page-open and pair ops; the snapshot `status` returns and its lines (`renderHostSnapshot`), the notices it keeps, and the stop decision (`stopRunFrom`)
src/handover.ts             the background follows its own copy on disk: the look at the copy, the pure decision (a higher version, quiet files, runs in flight, the retry backoff), what a start does about its claim (`successorStep`: leave, take, or ready with exit 75 under `start --foreground`), when the old process starts no run (`holdsRuns`), every line the hand-over says; what `pi-loops upgrade` does after its install (`afterUpgrade`, its effects passed in) and prints, and the line of a window older than the background
src/page-server.ts          the browser page's server, run by pi-loops on 127.0.0.1:4173: routes under /c/<session>/, the token and Origin checks, pairing, the Background view
src/conversation-rows.ts    the page's conversation list as a file read: pi's session files, leases, requests and the inbox, never a pi
src/session-head.ts         a session file's header, name, first message and message count, without reading it whole
src/session-goal.ts         the latest goal marker in a transcript, read for listed conversations and CLI sessions
src/page-devices.ts         web-devices.json and the per-address keys: how a browser gets the token back without a cookie carrying it
src/open-file.ts            the 0600 file `pi-loops` opens the browser on, so the one-use open key is in no command line
src/browser-open.ts         which command opens a browser on each platform (WSL included), and whether one did
src/page-children.ts        one `pi --mode rpc` per conversation open in the page: spawn, JSONL, idle stop and cap, orphans stopped
src/held-read.ts            how big a conversation this process parses, and whether a conversation's file is readable here
src/host-runtime.ts         what pi-loops runs (the ticker's riders, the loop lanes, triggers, per-request tools), the one list of its runs, and the wiring of the background executor
src/background-executor.ts  what pi-loops in the background does to the queue of a closed conversation: takes its lease, delivers a rule's result, claims a plain job's row, runs its turn and closes it
src/answer-lanes.ts         the answer rows of loop and check lanes: a yes resumes the run that asked, runs its call once, and closes it
src/lease.ts                leases/<session>.json: which instance holds a conversation, taken only from a dead pid, or by a terminal from the page's pi (`page`) while no turn runs (`turnSince`); `writerAlive`, the one rule for whether the process that wrote a record (a lease, a row, the service record, a run marker) still runs
src/requests.ts             requests/<lane>.jsonl: what is addressed to a lane (a conversation's is its session id), kept until it is in it (the row, claimed or not, append, remove, claim)
src/engine.ts               decideDrain, the pure decision for a lane's rows: classify, take the lane, start; drain, which applies it through an executor; the exits, attempts and dead letters
src/window-executor.ts      the engine's executor in a window: a turn row as a `pi-loops:turn` custom message with its mark and cap, the person's page message as a user message, the list of what it gave pi, and the cap of each turn; `windowGuard`, the `tool_call` handler that judges a scheduled turn's calls through `guardCall`
src/window-claim.ts         the window's three decisions over that list: whose a message is, what a settle leaves, the editor without our prompts
src/settle-offer.ts         what a terminal offers when a turn settles: each open question and proposal of its conversation, one at a time
src/mark.ts                 the mark { lane, id } on the entry pi writes for a row: one writer, one reader; `TURN_TYPE` and the row a turn's message names
src/turn-render.ts          how a terminal draws a `pi-loops:turn` message: as a message the person typed
src/register-pi.mjs         node --import hook resolving pi's packages outside pi (pi-loops, tests)
src/pi-resolver.mjs         where that hook looks for them; src/pi-resolver.d.mts declares it

storage
src/lane.ts                 a lane's id and its one grammar: a conversation's session id, `@cron-…` for a loop, `@check-…` for a project's checks; the file name it gives
src/store.ts                jobs.json (version 3: definitions only; version 2's shape, `V2Job` and `fromV2`, which the conversion and an archive's import read through), state/, runs.jsonl, sessions/
src/run-queue.ts            run-queue.json and run-queue.lock: cross-process automation admission, leases and bounded recent queue outcomes; no prompts
src/id.ts                   the two id shapes of CONTRACT.md 2.2: newId (random) and hashId (from a seed), and isId
src/inbox.ts                inbox.jsonl
src/events.ts               events.jsonl: what arrived from outside (an MCP push, a gate's reading), stored as received before anything reads it; rotated by rename to events.1.jsonl
src/archive.ts              .pisession export/import
src/lock.ts                 the mkdir lock, atomic writes, is-that-pid-alive
src/convert-v2.ts           what older versions left in the loops directory, at every start: a version 2 jobs.json converted to version 3 (cursors to clock.json, owed slots to rows), retired files removed
src/upgrade-hold.ts         the upgrade's pause: upgrade-hold.json, which the conversion writes and which ends when no older pi-loops runs here (one look for a person, two in a row for a tick), and the check that pi-loops 0.22 no longer runs here
src/paths.ts                realpathish: the deepest existing ancestor's realpath, so a path that is not there yet resolves as its parent does
src/platform.ts             what differs on Linux, macOS and Windows: the shell pi uses (pi's getShellConfig), ending a process tree, how to start pi
src/snapshot.ts             the pi_loops_snapshot fingerprint, and when a new entry is worth writing
src/config.ts               config.toml and the environment overrides, the loops directory (`defaultLoopsDir`) and pi's agent directory (`piAgentDir`)
src/ui-prefs.ts             ui.json: the preferences that outlive a session, merged one key at a time
src/seen.ts                 seen.json: when each conversation last listed /inbox, and what its loops did since

connections and output
src/mcp.ts                  MCP client (stdio, streamable HTTP), notification mapping, tools
src/mcp-pool.ts             another project's MCP servers, connected on demand for its runs
src/hooks.ts                hooks.toml loading and execution
src/share.ts                /session-share: the transcript as redacted Markdown for `gh gist create`
src/redact.ts               secret redaction for anything user-visible
src/log.ts                  logs/pi-<pid>.log: rotation, and who gets to write
src/trust.ts                whether pi trusts a directory, asked before anything reads that project
src/toml.ts                 TOML subset parser
src/version.ts              the version every archive, payload and `/pi-loops` line reports
src/plural.ts               `1 loop`, `2 loops`: a count a person reads
src/error-text.ts           `errorText`: a caught error as the one line of text a record, a row or a log keeps

src/web.mjs                 the browser page as strings (`renderDoor`, `ICON`, `PAGE`), declared in src/web.d.mts
src/web/page.js             the page's script: plain browser JavaScript, one classic script, no imports
src/web/page.css            the page's stylesheet, with the token block the Background view reads too
skills/pi-loops/            project automation through Bash, confirmation and refusal
skills/loop-follow-up/      set one follow-up from a running loop
recipes/<name>/             a recipe: recipe.toml, the playbooks its jobs read, an optional setup script; _tracker-setup.md and _tracker/ are the prompt and templates the wizard hands to the session
examples/                   a dependency-free MCP push server, and an mcp.toml to point at it
test/                       node --test, run by scripts/test.mjs; test/fake-runner.ts and test/fake-mcp-server.mjs stand in for the model and an MCP server
test/budget.json            the time a test, a file and a run (`npm test`, `npm run test:slow`) may take, and each file allowed more, with its limit and the reason
test/slow/                  `npm run test:slow`: the tests that start pi-loops itself (cli-service.test.ts; the hand-over's scenes, handover-*.test.ts) or boot a real pi and the page (journey-harness.test.ts)
test/downstream/            the contract in docs/downstream.md checked from the outside: sh + jq driving `pi-loops`, a loop run in the background against fake-model.mjs, no import of src/; upgrade.sh starts a directory 0.24.2 left; handover.sh waits for the background to follow a newer copy by its tick; side-by-side.sh runs the checks of both run.sh scripts at once, each in its own root, at most `CHECK_JOBS` at a time, and prints their outputs in order
test/journey/               the journeys J1-J16 (`npm run journey -- J1 …`), `lanes.mjs` (the journeys named, in four `run.mjs` processes side by side), `boot.mjs` and `terminal.mjs`, a sandboxed page with a stand-in model (a journey's seed may script it with `answer`)
test/sim/                   the seeded simulation of the request engine that test/sim.test.ts runs: world.ts (the real engine and stores around a simulated pi, lease, clock and crashes, and what that leaves out), schedule.ts (the steps a seed draws), invariants.ts (what is checked after every step), prng.ts, disk.ts (the directory in memory and no fsync that the simulations of the engine, claims, held turns and the clock write on); claims.ts (a lane the background runs: rows a run claims, runs that end in every way, a process that dies at any write), which test/sim-claims.test.ts runs; held.ts (a held turn in a closed conversation: the real closing and settle table around a simulated runner, a window that takes the conversation, a process that dies at any write), which test/sim-held.test.ts runs; clock.ts (interleaved ticker decisions and T2/T3 writes, crashes, row proofs and loop settlement; checks I1: one row per job and slot), which test/sim-clock.test.ts runs
test/check-lanes.test.ts    the background running a check lane's rows: one record per row, a dead row, the budget, one run at a time, a claim whose process died
test/handover.test.ts       the hand-over's pure parts: the decision, the look at a copy, the claim step, every line, and `pi-loops upgrade` after its install against a world the test drives
test/slow/handover-*.test.ts the hand-over with real processes, in five files that run at the same time, on what test/slow/handover-world.ts gives them. Each scene starts from a copy of the checkout placed as an install is, under node_modules and with no .git, because the background follows no other copy: a take-over, a checkout that is not followed, a version that is not higher, a person's stop (handover-scenes); a copy that does not load or needs a newer pi (handover-failed-scenes); a copy that hangs (and the old process starts no run meanwhile), one that ignores the stop, and one that asks to take over after it was stopped (handover-late-scenes); a run in flight when the hand-over is asked, neither cut nor run again (handover-run-scenes); `start --foreground`, a start stopped before its claim (handover-start-scenes). The scenes that would wait out a timer of the product (the minute a copy has to get ready and the 10 s it then has to end, the 10 s of `start --foreground`) write another number into their copy, and no variable of the product sets one
test/push-wiring.test.ts    a push in the background: stored raw first, its rows written again at start, an injecting push deduped against its own process
test/push-crash.test.ts     a push and a restart after a crash at each write: stored with no row, a row not claimed, a claim with no record, a record with the row still claimed, a closed row; each runs once or not again
test/child-stdin.test.ts    a file of src/ that writes to a child's stdin has an error listener on it (EPIPE would end pi); a source scan
test/module-graph.test.ts   no module of src/ reaches itself through value imports; a source scan. Move what a lower module needs below it, or pass it in
test/cut-text.test.ts       no text in src/ is cut by `.slice` and an ellipsis (half an emoji); a source scan. Cut through fitChars or capRedacted (src/redact.ts)
test/check-tick.test.ts     the periodic check: one row per project and poll, the collapse onto an active check, the gates, the failure backoff, promotion
test/workflows.test.ts      every CI workflow sets its token's permissions and pins each action by commit
test/package-files.test.ts  the package leaves out what this repository's tools write outside git: the tracker wizard's file, the example's __pycache__/
test/mutants/               the mutants that scripts/mutate.mjs puts into src/, one list for each module or feature: file, find text, replacement, and the commands of the tests that kill it
test/mutate.test.ts         scripts/mutate.mjs on a checkout of its own: cheapest command first, the first fail kills, the deadline, INVALID, --changed, a list git does not track, a file outside the repository, a file put back on Ctrl-C and after a test that leaves a read-only directory
test/check-exits.test.ts    what runs the checks exits non-zero when a check fails: scripts/test.mjs (a failed test, a test over its budget, report mode, the load factor), side-by-side.sh, and lanes.mjs beside a stand-in run.mjs (each exit, SIGHUP)
test/extension-harness.ts   the extension as pi loads it: src/pi-loops.ts called with a stand-in ExtensionAPI and context, in a loops directory, agent directory and project of its own; a test fires pi's events, runs commands and reads what it said, appended and wrote
test/tmp.ts                 every test's temporary directory: removed when the test passes, kept and named when it fails (PI_LOOPS_KEEP_TMP=1 keeps all), strays it started ended
scripts/                    typecheck.mjs, lint.mjs, check-docs.mjs, test.mjs, mutate.mjs (the mutation pass over the lists of test/mutants/), quality-gate.py plus fallow-adapter.mjs and quality-gate-test.sh (the regression-aware debt gate) — TypeScript and fallow come through pinned npx package names, nothing is a dependency
```
