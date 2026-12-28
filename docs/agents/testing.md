# Testing pi-loops

Use the [check schedule](../../AGENTS.md#when-each-check-runs) to choose a command. Commands run from the repository root.

## Choose a test that observes the change

| Change | How to see the result |
| --- | --- |
| Extension command or lifecycle event | Drive the extension through `test/extension-harness.ts`. Fire pi's event or run the command and check what the extension said, appended, or wrote. |
| Command or JSON another program consumes | Run `npm run check:downstream`. The shell and jq drive the CLI against a loopback model. Run `npm run check:contract` for the refinement checks in [CONTRACT.md](../../CONTRACT.md#5-refinement-checks). These need Python 3.11+ for `tomllib`. |
| Host startup or hand-over | Start with `test/handover.test.ts` for the decision. Run `npm run test:slow` for real processes and the journey harness. |
| Browser action | Exercise the handler in `test/web-page.test.ts`, which runs the page script with a DOM stub. In a browser journey, wait for the visible condition and assert what a person can read or do. Record a new action in [the parity list](../web-ui-parity.md). Move a withdrawn one to its held section with the reason. |
| Time passing or an event that must never fire | Drive time in `test/clock-scenes.test.ts`. A deterministic scene can prove what a browser waiting for a tick cannot. |

## Reproduce an interleaving

Use the suite that owns the invariant. The engine, claims, held-turn, clock, and answer suites are `test/sim.test.ts`, `test/sim-claims.test.ts`, `test/sim-held.test.ts`, `test/sim-clock.test.ts`, and `test/sim-asks.test.ts`. The clock suite checks one row per job and slot. The answer suite checks that a granted call runs once in the lane that asked.

A failure prints the seed, step, invariant, and a shorter failing schedule. Replace 42 with the reported seed and use the failing test file. Set `SIM_STEPS` to the original value if the failing run set it.

```sh
SIM_SEED=42 SIM_SCHEDULES=1 PI_LOOPS_HOST=off node --import ./src/register-pi.mjs --test test/sim.test.ts
```

Run the engine simulation with its defaults to exercise its pinned seeds and `MUST_REACH` checks. If a schedule change puts a required case beyond seed 400, run with `SIM_SCHEDULES=2700` and pin the first seed that reaches it. Give each pinned regression its reason. A `KNOWN` entry marks an unfixed defect as a test TODO. Remove the entry when the defect is fixed.

Measure real pi behaviour before changing its simulated behaviour in `test/sim/world.ts`. Capture the observation as a scene in `test/sim-model.test.ts`.

## Diagnose a failed check

- **Time budget.** `scripts/test.mjs` applies the test, file, and suite limits in `test/budget.json`, scaled by load per core. Speed up, split, or move a slow file to `test/slow/` before requesting an exception. CI sets `TEST_BUDGET=report` and reports times while still failing a failed test. A failed test's sandbox path is printed for inspection. `PI_LOOPS_KEEP_TMP=1` also keeps passing sandboxes.
- **Memory limit.** `scripts/test.mjs` and `scripts/mutate.mjs` kill a test process whose resident memory passes 4096 MB and fail the run. `PI_LOOPS_TEST_MEMORY_MB` sets another limit; `0` turns it off. A failed assertion prints both values and diffs them, so a test that compares a large object can use more memory than the heap limit allows. The page stub keeps its parent links and accessors hidden from that print for this reason.
- **Mutation.** `node scripts/mutate.mjs --check` checks that each find string matches once. An INVALID mutant needs a corrected list or a reviewed removal. Run a new untracked list by name. After a restore failure (exit 2), inspect the named file before continuing.
- **Lint.** Await promises or handle their rejections. An unhandled rejection can end the pi process. Explain deliberately ignored exceptions, render local times with `stamp()`, and attach each doc comment to its declaration. Add a correctness rule when the same class of mistake has cost the project twice.

### Measure page startup

Compare the same checkout on its own and alongside the other slow tests. Keep the time limits in place.

```sh
PI_LOOPS_HOST=off node --import ./src/register-pi.mjs --test test/slow/journey-harness.test.ts
npm run test:slow
```

Use the first `get_state` line for the checkout and the second for the archive. Each reports the system-wide
one-minute load average before and after boot. `cores` gives the parallelism available to the test process.
`setup` runs from the call to start the page child until the host asks for its state. `wait` runs from that
request until the reply or failure. The child can still be loading during `wait`. The 15-second limit
applies to this wait.

The page launcher in the sandbox gets `NODE_DEBUG=pi-loops-page`. The test copies only the result and durations
from `loops/host.log`. A missing line can mean the host did not get that far or the archive predates the trace.
Keep the original error with the timings. Report a budget overrun separately, even if every test passed.

## Exercise the browser or terminal

The journey runner uses a sandbox and a stand-in model. Run one journey with `npm run journey -- J1`. The full run uses four lanes by default. Use `--lanes <n>` to change the count or `--receipt <file> --criterion journeys --produced-by <name>` to write a receipt from one process. Some existing journeys also inspect private files as evidence of progress. For a new journey, check the result through the page, terminal, or CLI. For local page development, start the host with `PI_LOOPS_PAGE_DEV=1` to reload `src/web/` on each page load.

### Rehearse the previous release's journeys

Before a rewrite of the request engine merges, run the previous release's own journey suite against this checkout:

```sh
npm run journey:release
```

The command extracts the newest `vX.Y.Z` tag with `git archive` and builds a disposable rehearsal tree. That tree is this checkout as the ordinary journey runner would copy it — committed, uncommitted and untracked product files included — except that `test/journey/` is the release's own suite byte for byte. The command then runs the release's own `lanes.mjs` there, so each journey boots its own sandboxed host and page from head through the release's runner. Select journeys or pass runner flags as with `npm run journey`, with the selection first: `npm run journey:release -- J1 J7 --lanes 1`. `--changed <ref>` is a selection too. `--against` is the one runner flag the wrapper refuses: comparison mode would boot another ref, while this rehearsal exists to boot head. Use `--tag vX.Y.Z` for another release.

This needs the same local tools as a browser journey (`pi`, `agent-browser` and its browser) and is a pre-merge rehearsal, not part of CI. The boundary is exact about what is old: the release's `test/journey/` runner, helpers and scenarios. Test support outside that directory (for example `test/downstream/fake-model.mjs`), Node, pi and the browser are the current checkout and machine. Those pieces are part of the environment head must run in, not behavior the rehearsal claims to preserve.

### Compare the previous release and head

A PR that claims head behaves as the previous release can point at the base/head differential:

```sh
npm run differential
```

The command extracts the newest `vX.Y.Z` tag and seeds one loops directory with the release's own writers: two loops and two inbox findings. It boots the release on that state, restores the loops, agent and project directories byte for byte, boots this checkout on them, and runs the same probes against both. The probes are the host snapshot projection, `pi-loops status`, `pi-loops inbox list` as text and JSON, and `GET /inbox`, `/automation` and `/background.json`. `/automation` is the loop-list projection; interactive `/cron` output inside a pi conversation is not probed. Volatile host facts — pid, host, boot and snapshot times, versions and the page address — are not behavior, and the report says they are normalized.

Every difference is printed with its probe, path and both values; differences exit 1. Use `--tag vX.Y.Z` for another release. The boundary is deliberately small and honest: no loop is run, no model is called, no browser rendering or interactive slash-command output is compared, and raw HTML or JavaScript is outside the probe set. Both boots use this checkout's host-control client and the machine's current Node and pi; those are the shared harness environment, not compared behavior. Write a scenario test for behavior a claim needs outside that boundary. Like the release-journey rehearsal, this is a pre-merge tool and not part of CI.

For an explicitly live terminal check, use a scratch loops directory. A live model run can incur charges.

```sh
PI_LOOPS_DIR="$(mktemp -d)" pi --no-session -e "$PWD"
```

Type `/cron add --stateful every 1m List src/*.ts; report each file as a finding`. After the first run, type `/inbox` and inspect the finding. For scripted terminal input, use `openTerminal` in `test/journey/terminal.mjs`. Redirect stdin from `/dev/null` when scripting `pi -p` in text mode.

## Skill discovery and execution

Run these checks from the repository root with the installed pi SDK. The tests use temporary projects
and a loopback model. They make no assertion about a provider's ability to choose a skill.

```sh
PI_LOOPS_HOST=off node --import ./src/register-pi.mjs --test test/skills.test.ts test/skill-session.test.ts
PI_LOOPS_HOST=off node --import ./src/register-pi.mjs --test \
  test/proposal.test.ts test/loop-run.test.ts test/extension.test.ts
npm run journey -- J8
node scripts/mutate.mjs skill-first skill-execution
```

- The former digest installed a playbook that pi could not discover. Check the shell install through
  pi's loader, then test the installed script with a quiet project, consecutive failures, a different
  project, an overdue finding and an absent executable. No shell install schedules work.
- For a follow-up use the actual loop runner and Bash. Verify the SDK expands the explicitly named
  skill, no extra tool appears, the schedule belongs to the active claim and a shell draft alone
  changes nothing. A read-only job must still have only its declared tool. Journey J14 checks the
  receipt, page and subsequent run.
- The runner starts independent sessions with only Bash. Inspect the actual request for 200 names,
  zero unrelated bodies, natural selection by a scripted reply, exact expansion via `/skill:`,
  a new nested skill and a changed description. An old loader kept the original description.
  Compare a new sibling in an existing nested directory with a fresh load. A missing program must
  fail after discovery. Add the program and check the file it creates on retry.
  A refusal to dismiss an inbox entry must still leave the inbox untouched.
- For a draft inspect both the session result and the disabled record before cancelling on the page.
  For a scheduled comparison the former version used the model on its first sample. The test runner
  counts calls and fails on any attempt. A retry must reuse the recorded input.
- Test edits on a copy first. Keep the installed version on failure. After success, save the revised
  skill with the regression test. To roll back, restore the previous tested files in a new commit and
  reload pi. Preserve local playbook edits. A recipe file update leaves saved job prompts unchanged.

### Reproduce a skill correction

Use the skill tests above with `--test-name-pattern='build-state|skill-reload|release-range|direct-rule'`
before the test paths. Include `test/extension.test.ts` for the direct rule.

- A fake `gh` puts a fork's failed PR first and a successful push second. The earlier one-row command
  selects the PR. Check the candidate in a temporary project with `test/skills.test.ts`. Require the
  push, then test another PR event, a failed rerun, a cancellation, invalid input and a missing CLI.
  Leave the installed files alone on any failure.
- In `test/skill-session.test.ts`, check a separate candidate with the CLI missing. Confirm that
  the old skill remains intact. Only update the fixture after the candidate selects the push.
  A new session must select the push through Bash without the original correction. Another session
  must see the failed rerun. The same suite changes a description without changing file size or
  modification time. Check both the directory and the actual command result.
- The release test creates local commits and an annotated tag. Check the tag, counts, subjects,
  unchanged working tree and a revision containing shell syntax. A local bare repository lets
  the test compare a stale default branch alias with the fetched commit without a network.
- The direct rule test enters JSON through the extension command and inspects the disabled rule
  and audit before answering it. No model message or queued turn may appear on submission.
