# Working on pi-loops

pi-loops schedules work for pi. Jobs and trigger checks queue requests on disk. A window or the background process drains them. A lease gives one process at a time the right to do a conversation's automated work.

Read [AGENT-LESSONS.md](AGENT-LESSONS.md) before starting and use its checklist before merging. Read local `LESSONS.md` too when present.

## Git workflow

Start the [Git workflow](docs/agents/git-workflow.md) before editing. Follow its steps in order and stop at the last action the owner authorized. On a follow-up, resume in the task worktree at the first missing or stale step.

## Find the change

Use the [source map](docs/agents/source-map.md#find-the-change) to locate the relevant guide, code, and tests.

## Rules that affect implementation

- Use the [guide index](docs/README.md) to find the task a user performs. Specify its behaviour, wording, caps, and failures in that guide and pin them with a test. If both are silent, establish the expected result first. Record design decisions and their costs in [docs/design.md](docs/design.md).
- Add new user guides to the index under the task they support. Put contributor procedures beside the [testing guide](docs/agents/testing.md).
- If a [changelog](CHANGELOG.md) entry changes a documented behaviour, find the corresponding passage in [README.md](README.md) and [README.zh-CN.md](README.zh-CN.md) and update both where affected.
- Keep command handlers in `src/pi-loops.ts` to argument reading, store writes, and output. Put decisions in a sibling module and test the production function. Return patches to `JobStore.update`, which re-reads under lock. A rebuilt job can overwrite a concurrent tick.
- Keep [value imports acyclic](docs/design.md#31-acyclic-module-imports). If two modules need the same decision, move it below both or pass it in. The [module graph test](test/module-graph.test.ts) checks for cycles.
- Use Node built-ins and pi's public exports. Keep runtime dependencies at zero. The one runtime patch belongs to `subSessionResources` in `src/sdk-runner.ts`. It replaces `runtime.invalidate` with a no-op on every loaded resource set so disposal cannot invalidate the next run.
- Run automation sub-agents in process through pi's SDK. They share the host's MCP clients, extensions, and model, receive automation tools at hop 1, and exclude this extension from their resources. A held turn opens the leased conversation with its conversation-specific resources. A yes resumes the run that asked by opening its original transcript.
- Append each incoming payload unchanged with its source and receive time before processing. Read the stored event for downstream work. Replay from the event log after a crash.

## Write locations

Write under `~/.pi/agent/loops/` or its `PI_LOOPS_DIR` override. The following exceptions are exhaustive. Add any new destination here in the same change.

- Use `$TMPDIR/pi-loops-<uid>/` for the control socket when the loops path is too long.
- Install the `pi-loops` launcher on the first interactive session with a writable PATH directory unless the user previously removed it. Rewrite only our existing launcher. An explicit `install-launcher` can reinstall it, and `--dir <dir>` can create the named directory. `uninstall-launcher` removes it.
- Use one `$TMPDIR/pi-hooks-*/` directory per hook run and `$TMPDIR/pi-loops-merge-*/` for the three recipe merge inputs.
- Recipe install and update can write to the project's `.agents/skills/<recipe>/` and `.git/info/exclude`.
- Import creates a new file in pi's session directory. Export writes to the requested path or `pi-session-<first 16 id characters>.pisession` in the CLI's working directory or the slash command's conversation project.
- pi owns writes made by its session API. `/inbox open` forks through `SessionManager.forkFrom`. To write into a closed conversation, hold its lease.

## When each check runs

| When | Run from the repository root |
| --- | --- |
| During an edit or in a worker brief | Run the affected test file, for example `PI_LOOPS_HOST=off node --import ./src/register-pi.mjs --test test/job-edit.test.ts`. |
| Documentation or source-map change | `npm run check:docs` |
| Before a commit | `npm test` |
| Before a push | `npm run ci` (Linux and macOS in CI). Leave `PI_LOOPS_HOST` unset for the downstream and contract checks. |
| Page or request-engine change | `npm run journey -- --changed main` runs all browser journeys for the [listed paths](test/journey/paths.mjs). Add new paths read by the page or engine there. Update the [parity list](docs/web-ui-parity.md) for an added or withdrawn action. |
| Before a release | `npm run journey -- all` with `agent-browser`. CI does not run the journeys. |
| New feature before review | Add a list in `test/mutants/` and run `node scripts/mutate.mjs <list>`. After review changes, run `node scripts/mutate.mjs --changed main`. The runner edits source files temporarily. Give it exclusive use of the checkout. |
| Reproduce a failing seed, investigate a test budget or lint diagnostic, or run a real terminal check | See the [testing guide](docs/agents/testing.md). |
