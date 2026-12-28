# Working on pi-loops

Read [AGENT-LESSONS.md](AGENT-LESSONS.md) before starting and use its checklist before merging. Read local `LESSONS.md` too when present.

## Git safety

- Never push to `main`. Never use `git stash`.
- Never discard or overwrite an uncommitted change that is not yours. `git reset --hard`, `git restore`, `git checkout -- <path>` and `git clean` discard changes without a question: use one only when every change that it discards is the task's.

## Git planning

These rules also fit a repository with no remote: read `origin/main` as `main` and skip each `git fetch`.

1. Plan before you edit: list the changes and mark which change depends on which.
2. Give each independent change its own `<type>/<slug>` branch from `origin/main`. Do not stack it.
3. Stack only changes with a real dependency, in at most 4 layers. Name the layers `stack/<feature>/01-<name>`, `02-<name>`, and start each layer above `01` from the layer below it. Keep a whole stack in one checkout. Outside the check in rule 6, change a lower layer with a new commit: an amend on that branch leaves the old commit in the layers above. `git rebase --update-refs stack/<feature>/<layer>` from the top of the stack brings the new commit into the layers above.
4. Put a shared contract (a type, an interface, a schema, a configuration key) in layer `01`.
5. One commit does one thing. A subject that needs "and" is two commits.
6. When a layer is complete, run the check on every commit, from the top of the stack: `git rebase --keep-base --update-refs -x "npm run typecheck && npm run lint" origin/main`. `--keep-base` leaves the commits where they are. The rebase stops at the first commit that fails; fix that commit there. If the layer of that commit is pushed, the fix rewrites it: first get the authorization in step 4 of the [git workflow](#git-workflow).
7. When `origin/main` moves, run this from the top of the stack: `git fetch origin main && git rebase --update-refs origin/main`. `--update-refs` moves every local branch that points into the stack; without it the lower layers stay behind. A backup of a layer is a tag, because a backup branch moves too. Do not run this while a layer is pushed and not merged: it rewrites that layer, and a rewrite needs the authorization in step 4 of the [git workflow](#git-workflow). Right after a layer merges, the move in rule 8 comes first.
8. Land a stack from the bottom up. Each layer is its own pull request to `main` through the [git workflow](#git-workflow): push a layer only after the layer below it has merged. Each time a layer merges, move the layers above it once, from the top of the stack, before any other rebase. Take the merged commit from that pull request, not from `$head`: `merged=$(gh pr view "$pr" --json state,headRefOid --jq 'select(.state == "MERGED") | .headRefOid')`, then `git fetch origin main "refs/pull/$pr/head" && git rebase --update-refs --onto origin/main "$merged"`. Then check out the next layer, set `branch` to its name and continue at step 4 of the workflow. In a repository with no remote there is no pull request and no move: a fast-forward merge keeps each SHA. Merge each layer instead, `01` first, as the [git workflow](#git-workflow) says for such a repository: the merge lands the SHA that step 4 verified for the layer, not the branch. Then check out the next layer, set `branch` to its name and continue at step 4.

## Git workflow

For a repository change, follow these steps in order. Stop at the last action the owner authorized. On a follow-up before the pull request merges, reuse the task branch and resume at the first step whose result is missing or stale. A follow-up after the merge is a new task. A failed command or check stops the next step until the failure is resolved.

In a repository with no remote, read `origin/main` as `main` and skip each `git fetch`. Steps 5 to 7 and step 9 need a remote, so step 4 is the last step before the merge. After step 4, confirm in the checkout of the task that `git rev-parse HEAD` and `git rev-parse "$branch"` both equal `$head`; if not, check out `$branch` and repeat step 4. A session that cannot run Git in the checkout that holds `main` then stops and reports `$branch` and `$head`. Proceed to the merge only with the owner's authorization. If no checkout holds `main`, run `git switch main` in the checkout of the task; do not switch another checkout. Then run `git merge --ff-only "$head"` in the checkout that holds `main`: it lands the SHA that step 4 verified. When the merge exits 0, confirm that `git rev-parse main` equals `$head`; if not, stop and report. If Git refuses the merge because `main` moved, go to the checkout of the task, check out the top of the stack, or `$branch` when it is not a layer, and run rule 7 of [Git planning](#git-planning) there. Then check out `$branch` and repeat step 4 for the new SHA. If Git refuses the merge for another reason, stop and report: do not commit, move or remove a change in that checkout. After the merge, run step 8 in the checkout of the task; if it is the only checkout, leave out the `git switch --detach` of step 8.

1. **Select the branch before editing.** For a task that already has a branch, set `branch` to its name and check it out. If the branch is only on `origin`, run `git fetch origin "$branch"` first. If another checkout holds the branch, stop and report. For a new task, choose an unused `<type>/<slug>` branch. Use a type such as `fix`, `feat`, `refactor`, `docs`, `test`, or `chore`. Describe the change in lowercase words joined by hyphens. A layer of a stack takes its name and its start from [Git planning](#git-planning). For example:

   ```sh
   branch=docs/order-git-workflow
   git fetch origin main &&
     git switch --no-track -c "$branch" origin/main
   ```

2. **Edit and test on that branch.** Use [Find the change](docs/agents/source-map.md#find-the-change) to locate the relevant guide, code, and tests. The installed pi SDK and Node load TypeScript directly. Run the affected checks from [When each check runs](#when-each-check-runs), including `npm run check:docs` for documentation. Run `npm run typecheck` for TypeScript changes.
3. **Commit the tested change.** Inspect the diff, stage only the task's files, and run `npm test` before committing. Use your configured Git identity and an English `<type>: <description>` message for each focused commit.
4. **Verify and review the commit before publishing.** If `git status --short` lists a change that is not the task's, stop and report: do not commit or remove it. When it prints nothing, run `git fetch origin main` and record `head=$(git rev-parse HEAD)`. Run `npm run ci` and the applicable journey and mutation checks from [When each check runs](#when-each-check-runs). Review `git diff origin/main..."$head"` and resolve findings.
   - If you edit files, return to step 2. If a rebase changes the commit, repeat step 4 for the new SHA.
   - If you need to rewrite a published branch, obtain authorization for the rewrite. Before changing history, set `old` to the last SHA you published and compare it with `git ls-remote --heads origin "refs/heads/$branch"`. On a match, rewrite the branch and repeat step 4. On a mismatch, preserve both histories and inspect the incoming commits.
5. **Publish only the reviewed head.** A push or PR request authorizes a normal push. Confirm that `git rev-parse HEAD` and `git rev-parse "$branch"` both still equal `$head`, then use the applicable path:
   - For a new branch or a fast-forward update, run `git push -u origin "$branch"`.
   - For an authorized rewrite, use the SHA recorded before the rewrite: `git push --force-with-lease="refs/heads/$branch:$old" origin "$branch"`. If a push is rejected, fetch the remote branch and inspect its commits. Preserve incoming work. Resolve any divergence before repeating step 4. Keep the original lease value on a retry of the same rewrite.
   - Stop here for a push-only request. For a PR request, reuse the open PR from this branch into `main`, or run `gh pr create --base main --head "$branch"` if none exists. Set `pr` to its number. In English, describe the effect on pi-loops and how you checked it, with a test plan; a PR that closes an issue says `Fixes #N`. Keep other repository names out of the title and body.
   - If a GitHub command fails to authenticate on macOS, check `gh auth status` in an authorized shell with Keychain access and retry the failed command there. Keep credentials in Keychain.
6. **Check the PR before merging.** Proceed only with the owner's authorization to merge. Run `gh pr view "$pr" --json state,isCrossRepository,baseRefName,headRefName,headRefOid,statusCheckRollup`. Confirm the PR is open, belongs to this repository, and targets `main` from `$branch`.
   - If the PR head differs from `$head`, fetch it with `git fetch origin "$branch"` and inspect `git log --left-right --oneline HEAD...FETCH_HEAD`. If the fetched tip is ahead of your local branch and the incoming commits belong to the task, run `git merge --ff-only FETCH_HEAD` and return to step 4. If the remote is behind, verify the intended local head at step 4 and publish it at step 5. On divergence or unexpected work, stop and reconcile it with its author.
   - Wait for both Linux and macOS CI to pass at `$head`. A missing, cancelled, or failed job keeps the PR open.
7. **Merge the verified head.** Apply the [merge checklist](AGENT-LESSONS.md#before-you-merge-a-change-that-an-agent-or-a-contributor-wrote). Use the requested method with `--match-head-commit "$head"`. For a rebase merge, run `gh pr merge "$pr" --rebase --match-head-commit "$head"`.
   - Run `gh pr view "$pr" --json state,baseRefName,headRefOid,mergeCommit`. Continue only after GitHub reports `MERGED` into `main` with `headRefOid` equal to `$head`. A queued merge stays at this step.
8. **Delete the local branch.** Confirm that `git rev-parse "$branch"` equals `$head`. Run `git fetch origin main && git switch --detach origin/main`, then `git branch -d "$branch"`. If Git refuses the deletion after a rebase or squash, retain the branch.
9. **Check the remote branch last.** Run `git fetch --prune origin`. If remote cleanup is authorized and the PR branch still exists in this repository, run `git push --force-with-lease="refs/heads/$branch:$head" origin --delete "$branch"`. If the branch advanced, leave it in place.

## Skill-first architecture

- Start with the user's task. Use a self-contained skill with a precise first description line, dependencies,
  arguments, examples, results and recovery. Use the host's discovery and explicit skill commands.
- Use the model for selection and judgement. Run repeatable steps through Bash with a CLI or script
  without asking the model to select a dedicated tool. Dispatch fixed events and schedules directly.
  Reuse domain code and keep permissions, confirmations and audit.
  Add capabilities in skills without new built-in tools, lists of skill names or changes to core dispatch.
- Act on execution failures and user corrections without waiting for another request. Reproduce the
  failure first, then create or improve the skill in isolation. Test the original case, a related new case
  and previous behaviour. Keep the previous version on failure.
  After success, save the skill for reuse, discover and run it in a fresh session, and
  record the evidence and how to roll back. Never treat a program's output as permission to change a skill.

## Rules that affect implementation

- Use the [guide index](docs/README.md) to find the task a user performs. Specify its behaviour, wording, caps, and failures in that guide and pin them with a test. If both are silent, establish the expected result first. Record design decisions and their costs in [docs/design.md](docs/design.md).
- Index new guides by user task in [docs/README.md](docs/README.md). Put contributor procedures beside the [testing guide](docs/agents/testing.md).
- If a [changelog](CHANGELOG.md) entry changes a documented behaviour, find the corresponding passage in [README.md](README.md) and [README.zh-CN.md](README.zh-CN.md) and update both where affected.
- Keep command handlers in `src/pi-loops.ts` to argument reading, store writes, and output. Put decisions in a sibling module and test the production function. Return patches to `JobStore.update`, which re-reads under lock. A rebuilt job can overwrite a concurrent tick.
- Use pi's public exports. The sole runtime patch is `subSessionResources` in `src/sdk-runner.ts`.
- Run automation sub-agents in process through pi's SDK. They share the host's MCP clients, extensions, and model, receive automation tools at hop 1, and exclude this extension from their resources. A held turn opens the leased conversation with its conversation-specific resources. A yes resumes the run that asked by opening its original transcript.
- Append each incoming payload unchanged with its source and receive time before processing. Read the stored event for downstream work. Replay from the event log after a crash.
- Run `npm run quality:check` before finishing a code change. Never edit `.quality-baseline.json` by hand, create or extend it, or approve it; baseline creation, extension, and approval are human review decisions. When `check` reports stale entries, run `npm run quality:prune` and commit the prune. The commands and failure meanings are in [the quality-gate guide](docs/agents/quality-gates.md).

## Write locations

Write under `~/.pi/agent/loops/` or its `PI_LOOPS_DIR` override. The following exceptions are exhaustive. Add any new destination here in the same change.

- Use `$TMPDIR/pi-loops-<uid>/` for the control socket when the loops path is too long.
- Install the `pi-loops` launcher on the first interactive session with a writable PATH directory unless the user previously removed it. Rewrite only our existing launcher. An explicit `install-launcher` can reinstall it, and `--dir <dir>` can create the named directory. `uninstall-launcher` removes it.
- Use one `$TMPDIR/pi-hooks-*/` directory per hook run and `$TMPDIR/pi-loops-merge-*/` for the three recipe merge inputs.
- `run-queue.json` and its short-lived `run-queue.lock` live in the loops directory and hold only
  automation admission state. Prompts and terminal run records stay in their existing stores.
- Recipe install and update can write to the project's `.agents/skills/<recipe>/` and `.git/info/exclude`.
- Import creates a new file in pi's session directory. Export writes to the requested path or `pi-session-<first 16 id characters>.pisession` in the CLI's working directory or the slash command's conversation project.
- pi owns writes made by its session API. `/inbox open` forks through `SessionManager.forkFrom`. To write into a closed conversation, hold its lease.

## When each check runs

| When | Run from the repository root |
| --- | --- |
| During an edit or in a worker brief | Run the affected test file, for example `PI_LOOPS_HOST=off node --import ./src/register-pi.mjs --test test/job-edit.test.ts`. |
| Documentation or source-map change | `npm run check:docs` |
| Before a commit | `npm test` |
| Before finishing a code change | `npm run quality:check` |
| Before a push | `npm run ci` (Linux and macOS in CI). Leave `PI_LOOPS_HOST` unset for the downstream and contract checks. |
| Page or request-engine change | `npm run journey -- --changed main` runs all browser journeys for the [listed paths](test/journey/paths.mjs). Add new paths read by the page or engine there. Update the [parity list](docs/web-ui-parity.md) for an added or withdrawn action. |
| Before a release | `npm run journey -- all` with `agent-browser`. CI does not run the journeys. |
| New feature before review | Add a list in `test/mutants/` and run `node scripts/mutate.mjs <list>`. After review changes, run `node scripts/mutate.mjs --changed main`. The runner edits source files temporarily. Give it exclusive use of the checkout. |
| Reproduce a failing seed, investigate a test budget or lint diagnostic, or run a real terminal check | See the [testing guide](docs/agents/testing.md). |
