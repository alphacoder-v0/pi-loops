# Working on pi-loops

pi-loops schedules work for pi. Jobs and trigger checks queue requests on disk. A window or the background process drains them. A lease gives one process at a time the right to do a conversation's automated work.

Read [AGENT-LESSONS.md](AGENT-LESSONS.md) before starting and use its checklist before merging. Read local `LESSONS.md` too when present.

## Git workflow

Give each task its own branch and worktree. Keep the primary checkout available for review. For follow-up work on the same task, use its existing worktree (`git worktree list`).

From the primary checkout, choose a short name that describes the change. Use `<type>/<description>` for the branch (for example, `fix/`, `feat/`, `refactor/`, `docs/`, `test/`, or `chore/`) and `.worktrees/<description>` for its directory. Use lowercase words separated by hyphens. For example:

```sh
slug=document-git-workflow
branch="docs/$slug"
tree="$(git rev-parse --show-toplevel)/.worktrees/$slug"
git fetch origin main &&
  git worktree add --no-track -b "$branch" "$tree" origin/main &&
  cd "$tree"
```

- **Develop.** The worktree uses Node and the installed pi SDK to load TypeScript directly. Run `npm run typecheck` and the affected tests there. Follow [When each check runs](#when-each-check-runs) for commit, push, and browser checks.
- **Publish.** Keep each commit focused. Use your configured Git identity and write commits and PRs in English. Push only when the owner requests a push or a PR. To open the PR, run `git push -u origin "$branch"` and `gh pr create --base main --head "$branch"`. Describe what changes for pi-loops and how you verified it. Keep other repository names out of the PR title and body.
- **Check GitHub access.** On macOS, a sandbox can hide Keychain credentials. If authentication fails there, run `gh auth status` in an authorized shell with Keychain access. Keep credentials in Keychain.
- **Merge.** Wait for the owner's approval to merge. Check the PR's base, branch, and head with `gh pr view "$pr" --json baseRefName,headRefName,headRefOid` (`pr` is the PR number). Set `head` to the commit SHA you reviewed. Confirm Linux and macOS CI passed for that SHA. For a rebase merge, run `gh pr merge "$pr" --rebase --match-head-commit "$head"`.
- **Remove the worktree.** After GitHub reports `MERGED` into `main`, return to the primary checkout. Confirm the task has stopped, the worktree is on the PR branch, and its tip still equals the PR's original head. Run `git -C "$tree" status --short --untracked-files=all --ignored` to find modified, untracked, and ignored files. Use `git -C "$tree" ls-files -v | grep -E '^[a-zS] '` to list tracked paths Git can skip. If either command lists files, keep the worktree for inspection. Otherwise, run `git worktree remove "$tree"`, then `git branch -d "$branch"`. If Git refuses after a rebase or squash, keep the branch for inspection.
- **Remove stale refs.** Run `git fetch --prune origin`. If the merged PR's branch still exists on this repository and you intend to remove it, use `git push --force-with-lease="refs/heads/$branch:$head" origin --delete "$branch"`. Git refuses if the remote branch has advanced. Use `git worktree prune --dry-run` to inspect stale entries before pruning. Leave other tasks' worktrees in place.

## Find the change

| Task | Behaviour to preserve | Start here | First check |
| --- | --- | --- | --- |
| Change when a job runs or how `/cron set` edits it | [Changing a job in place](docs/loops.md#changing-a-job-in-place) | [job-edit.ts](src/job-edit.ts) decides the edit, [clock.ts](src/clock.ts) commits the slot | [Job edits](test/job-edit.test.ts) or [clock scenes](test/clock-scenes.test.ts) |
| Fix a lost or repeated MCP push | [Trigger evaluation](docs/triggers.md#evaluation), [MCP notifications](docs/mcp.md#notifications--triggers) | [events.ts](src/events.ts) stores what arrived, [push.ts](src/push.ts) replays it into a lane | [Crash at each write](test/push-crash.test.ts) |
| Fix delivery to an open or closed conversation | [Design decisions](docs/design.md), [lease and held turn](CONTEXT.md) | [engine.ts](src/engine.ts) decides which row to take, [window-executor.ts](src/window-executor.ts) and [background-executor.ts](src/background-executor.ts) deliver it | [Engine](test/engine.test.ts), [held turns](test/sim-held.test.ts) |
| Change what a yes in the inbox permits | [The inbox](docs/loops.md#the-inbox) | [guard.ts](src/guard.ts) judges the call, [ask.ts](src/ask.ts) defines transitions, [answers.ts](src/answers.ts) writes them | [Answer protocol](test/ask.test.ts), [resumed runs](test/answer-lanes.test.ts) |
| Change an Inbox button or another browser action | [Page behaviour and named tests](docs/web-ui-parity.md) | [web/page.js](src/web/page.js) handles input, [page-server.ts](src/page-server.ts) handles requests | [Page interaction](test/web-page.test.ts) or [server response](test/page-server.test.ts), then browser journeys |
| Change how pi's agent chooses a loop or trigger | [Shipped skill](skills/pi-loops/SKILL.md#pick-the-right-primitive) | Keep the skill consistent with the descriptions the model receives in [tools.ts](src/tools.ts). | [Schedule wording and inbox CLI](test/scoping.test.ts), [gate refusal wording](test/tools.test.ts) |
| Write or edit a packaged recipe | [Recipe authoring](docs/recipes.md#writing-a-recipe) | Edit the manifest and playbooks in [recipes/](recipes/). The run reads the playbook unattended. | [Packaged manifests and playbooks](test/recipe.test.ts) |
| Change which project hooks or MCP credentials can load | [Hook settings](docs/hooks.md), [MCP configuration](docs/mcp.md#configuration) | [trust.ts](src/trust.ts) decides project trust. [hooks.ts](src/hooks.ts) gates project hooks. [mcp.ts](src/mcp.ts) distinguishes project and user credential references. | [Project hook trust](test/hooks.test.ts), [credential source](test/mcp-token.test.ts) |
| Change a recipe format, hook payload, or CLI output consumed by another program | [Public contract](CONTRACT.md), [downstream examples](docs/downstream.md) | [recipe.ts](src/recipe.ts), [hooks.ts](src/hooks.ts), or [cli.ts](src/cli.ts) | `npm run check:downstream` and `npm run check:contract` |
| Change when a goal stops | [Goal limits](docs/goal.md#what-bounds-it) | [goal.ts](src/goal.ts) | [Goal evaluation](test/goal.test.ts) |
| Change a session export or import | [Session archives](docs/session-archive.md) | [archive.ts](src/archive.ts) | [Archive round trip](test/archive.test.ts) |
| Raise the minimum supported pi version | [Install requirements](README.md#install) | Set the minimum in [pi-floor.ts](src/pi-floor.ts). Keep the version check before the dynamic import in [extension-entry.ts](src/extension-entry.ts). | [Version refusal, dynamic import, and both READMEs](test/pi-floor.test.ts) |
| Change when the background follows an upgrade | [Upgrading](docs/cli.md#upgrading) | [handover.ts](src/handover.ts) | [Hand-over decisions](test/handover.test.ts) |

For other modules, use the [source map](docs/agents/source-map.md). For a reported symptom, start with [troubleshooting](docs/troubleshooting.md). For configuration and file locations, use [configuration](docs/configuration.md).

## Rules that affect implementation

- Specify user-visible behaviour, wording, caps, and failures in the relevant guide and pin them with a test. If both are silent, establish the expected result first. Record design decisions and their costs in [docs/design.md](docs/design.md).
- If a [changelog](CHANGELOG.md) entry changes a documented behaviour, find the corresponding passage in [README.md](README.md) and [README.zh-CN.md](README.zh-CN.md) and update both where affected.
- Keep command handlers in `src/pi-loops.ts` to argument reading, store writes, and output. Put decisions in a sibling module and test the production function. Return patches to `JobStore.update`, which re-reads under lock. A rebuilt job can overwrite a concurrent tick.
- Keep value imports acyclic. If two modules need the same decision, move it below both or pass it in. The [module graph test](test/module-graph.test.ts) checks for cycles.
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
