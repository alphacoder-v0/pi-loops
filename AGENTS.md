# Working on pi-loops

pi-loops schedules work for pi. Jobs and trigger checks queue requests on disk. A window or the background process drains them. A lease gives one process at a time the right to do a conversation's automated work.

Read [AGENT-LESSONS.md](AGENT-LESSONS.md) before starting and use its checklist before merging. Read local `LESSONS.md` too when present.

## Git workflow

For a repository change, follow these steps in order. Stop at the last action the owner authorized. On a follow-up, reuse the task worktree and resume at the first step whose result is missing or stale. A failed command or check stops the next step until the failure is resolved.

1. **Select the worktree before editing.** From the primary checkout, use `git worktree list` to locate the task. If it already has a worktree, confirm its branch, set `branch` and `tree` to the listed branch name and absolute path, and enter it. For a new task, choose an unused `<type>/<slug>` branch and `.worktrees/<slug>` directory. Use a type such as `fix`, `feat`, `refactor`, `docs`, `test`, or `chore`. Describe the change in lowercase words joined by hyphens. For example, from the primary checkout:

   ```sh
   slug=order-git-workflow
   branch="docs/$slug"
   tree="$(git rev-parse --show-toplevel)/.worktrees/$slug"
   git fetch origin main &&
     git worktree add --no-track -b "$branch" "$tree" origin/main &&
     cd "$tree"
   ```

2. **Edit and test in that worktree.** Use [Find the change](#find-the-change) to locate the relevant guide, code, and tests. The installed pi SDK and Node load TypeScript directly. Run the affected checks from [When each check runs](#when-each-check-runs), including `npm run check:docs` for documentation. Run `npm run typecheck` for TypeScript changes.
3. **Commit the tested change.** Inspect the diff, stage only the task's files, and run `npm test` before committing. Use your configured Git identity and an English message for each focused commit.
4. **Verify and review the commit before publishing.** With a clean task worktree, run `git fetch origin main` and record `head=$(git rev-parse HEAD)`. Run `npm run ci` and the applicable journey and mutation checks from [When each check runs](#when-each-check-runs). Review `git diff origin/main..."$head"` and resolve findings.
   - If you edit files, return to step 2. If a rebase changes the commit, repeat step 4 for the new SHA.
   - If you need to rewrite a published branch, obtain authorization for the rewrite. Before changing history, set `old` to the last SHA you published and compare it with `git ls-remote --heads origin "refs/heads/$branch"`. On a match, rewrite the branch and repeat step 4. On a mismatch, preserve both histories and inspect the incoming commits.
5. **Publish only the reviewed head.** A push or PR request authorizes a normal push. Confirm `git rev-parse HEAD` still equals `$head`, then use the applicable path:
   - For a new branch or a fast-forward update, run `git push -u origin "$branch"`.
   - For an authorized rewrite, use the SHA recorded before the rewrite: `git push --force-with-lease="refs/heads/$branch:$old" origin "$branch"`. If a push is rejected, fetch the remote branch and inspect its commits. Preserve incoming work. Resolve any divergence before repeating step 4. Keep the original lease value on a retry of the same rewrite.
   - Stop here for a push-only request. For a PR request, reuse the open PR from this branch into `main`, or run `gh pr create --base main --head "$branch"` if none exists. Set `pr` to its number. In English, describe the effect on pi-loops and how you checked it. Keep other repository names out of the title and body.
   - If a GitHub command fails to authenticate on macOS, check `gh auth status` in an authorized shell with Keychain access and retry the failed command there. Keep credentials in Keychain.
6. **Check the PR before merging.** Proceed only with the owner's authorization to merge. Run `gh pr view "$pr" --json state,isCrossRepository,baseRefName,headRefName,headRefOid,statusCheckRollup`. Confirm the PR is open, belongs to this repository, and targets `main` from `$branch`.
   - If the PR head differs from `$head`, fetch it with `git fetch origin "$branch"` and inspect `git log --left-right --oneline HEAD...FETCH_HEAD`. If the fetched tip is ahead of your local branch and the incoming commits belong to the task, run `git merge --ff-only FETCH_HEAD` and return to step 4. If the remote is behind, verify the intended local head at step 4 and publish it at step 5. On divergence or unexpected work, stop and reconcile it with its author.
   - Wait for both Linux and macOS CI to pass at `$head`. A missing, cancelled, or failed job keeps the PR open.
7. **Merge the verified head.** Apply the [merge checklist](AGENT-LESSONS.md#before-you-merge-a-change-that-an-agent-or-a-contributor-wrote). Use the requested method with `--match-head-commit "$head"`. For a rebase merge, run `gh pr merge "$pr" --rebase --match-head-commit "$head"`.
   - Run `gh pr view "$pr" --json state,baseRefName,headRefOid,mergeCommit`. Continue only after GitHub reports `MERGED` into `main` with `headRefOid` equal to `$head`. A queued merge stays at this step.
8. **Remove the worktree, then its local branch.** Return to the primary checkout. Confirm that nobody is using the task worktree, `git -C "$tree" branch --show-current` equals `$branch`, and `git -C "$tree" rev-parse HEAD` equals `$head`. Inspect `git -C "$tree" status --short --untracked-files=all --ignored` and `git -C "$tree" ls-files -v`. Stop if status lists any file or a tracked path has a lowercase tag or `S` (Git can skip it). Otherwise run `git worktree remove "$tree"`, then `git branch -d "$branch"`. If Git refuses the deletion after a rebase or squash, retain the branch.
9. **Check the remote branch last.** Run `git fetch --prune origin`. If remote cleanup is authorized and the PR branch still exists in this repository, run `git push --force-with-lease="refs/heads/$branch:$head" origin --delete "$branch"`. If the branch advanced, leave it in place. A successful worktree removal needs no prune. Use `git worktree prune --dry-run` to inspect stale registrations for directories already removed. Leave other tasks' worktrees in place.

## Find the change

| Task | Behaviour to preserve | Start here | First check |
| --- | --- | --- | --- |
| Change when a job runs or how `/cron set` edits it | [Changing a job in place](docs/loops.md#changing-a-job-in-place) | [job-edit.ts](src/job-edit.ts) decides the edit, [clock.ts](src/clock.ts) commits the slot | [Job edits](test/job-edit.test.ts) or [clock scenes](test/clock-scenes.test.ts) |
| Fix a lost or repeated MCP push | [Trigger evaluation](docs/triggers.md#evaluation), [MCP notifications](docs/mcp.md#notifications--triggers) | [events.ts](src/events.ts) stores what arrived, [push.ts](src/push.ts) replays it into a lane | [Crash at each write](test/push-crash.test.ts) |
| Fix delivery to an open or closed conversation | [Window and background delivery](docs/design.md#2-work-in-a-window-and-in-the-background), [lease and held turn](CONTEXT.md) | [engine.ts](src/engine.ts) decides which row to take, [window-executor.ts](src/window-executor.ts) and [background-executor.ts](src/background-executor.ts) deliver it | [Engine](test/engine.test.ts), [held turns](test/sim-held.test.ts) |
| Change what a yes in the inbox permits | [The inbox](docs/loops.md#the-inbox) | [guard.ts](src/guard.ts) judges the call, [ask.ts](src/ask.ts) defines transitions, [answers.ts](src/answers.ts) writes them | [Answer protocol](test/ask.test.ts), [resumed runs](test/answer-lanes.test.ts) |
| Change an Inbox button or another browser action | [Page behaviour and named tests](docs/web-ui-parity.md) | [web/page.js](src/web/page.js) handles input, [page-server.ts](src/page-server.ts) handles requests | [Page interaction](test/web-page.test.ts) or [server response](test/page-server.test.ts), then browser journeys |
| Change how pi's agent chooses a loop or trigger | [Shipped skill](skills/pi-loops/SKILL.md#pick-the-right-primitive) | Keep the skill consistent with the descriptions the model receives in [tools.ts](src/tools.ts). | [Schedule wording and inbox CLI](test/scoping.test.ts), [gate refusal wording](test/tools.test.ts) |
| Write or edit a packaged recipe | [Recipe authoring](docs/recipes.md#writing-a-recipe) | Edit the manifest and playbooks in [recipes/](recipes/). The run reads the playbook unattended. | [Packaged manifests and playbooks](test/recipe.test.ts) |
| Change which project hooks or MCP credentials can load | [Hook settings](docs/hooks.md), [MCP configuration](docs/mcp.md#configuration) | [trust.ts](src/trust.ts) decides project trust. [hooks.ts](src/hooks.ts) gates project hooks. [mcp.ts](src/mcp.ts) distinguishes project and user credential references. | [Project hook trust](test/hooks.test.ts), [credential source](test/mcp-token.test.ts) |
| Change a recipe format, hook payload, or CLI output consumed by another program | [Public contract](CONTRACT.md), [downstream examples](docs/downstream.md) | [recipe.ts](src/recipe.ts), [hooks.ts](src/hooks.ts), or [cli.ts](src/cli.ts) | `npm run check:downstream` and `npm run check:contract` |
| Change when a goal stops | [Goal limits](docs/goal.md#what-bounds-it) | [goal.ts](src/goal.ts) | [Goal evaluation](test/goal.test.ts) |
| Change a session export or import | [Session archives](docs/session-archive.md) | [archive.ts](src/archive.ts) | [Archive round trip](test/archive.test.ts) |
| Raise the minimum supported pi version | [Install requirements](README.md#install) | Set the minimum in [pi-floor.ts](src/pi-floor.ts). Keep the version check before the dynamic import in [extension-entry.ts](src/extension-entry.ts). | [Version refusal, dynamic import, and both READMEs](test/pi-floor.test.ts) |
| Change when the background follows an upgrade | [Upgrading](docs/cli.md#upgrading) and [background hand-over](docs/design.md#30-background-process-upgrades) | [handover.ts](src/handover.ts) | [Hand-over decisions](test/handover.test.ts) |

For other modules, use the [source map](docs/agents/source-map.md). For a reported symptom, start with [troubleshooting](docs/troubleshooting.md). For configuration and file locations, use [configuration](docs/configuration.md).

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
