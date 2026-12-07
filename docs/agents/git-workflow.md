# Git workflow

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

2. **Edit and test in that worktree.** Use [Find the change](source-map.md#find-the-change) to locate the relevant guide, code, and tests. The installed pi SDK and Node load TypeScript directly. Run the affected checks from [When each check runs](../../AGENTS.md#when-each-check-runs), including `npm run check:docs` for documentation. Run `npm run typecheck` for TypeScript changes.
3. **Commit the tested change.** Inspect the diff, stage only the task's files, and run `npm test` before committing. Use your configured Git identity and an English message for each focused commit.
4. **Verify and review the commit before publishing.** With a clean task worktree, run `git fetch origin main` and record `head=$(git rev-parse HEAD)`. Run `npm run ci` and the applicable journey and mutation checks from [When each check runs](../../AGENTS.md#when-each-check-runs). Review `git diff origin/main..."$head"` and resolve findings.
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
7. **Merge the verified head.** Apply the [merge checklist](../../AGENT-LESSONS.md#before-you-merge-a-change-that-an-agent-or-a-contributor-wrote). Use the requested method with `--match-head-commit "$head"`. For a rebase merge, run `gh pr merge "$pr" --rebase --match-head-commit "$head"`.
   - Run `gh pr view "$pr" --json state,baseRefName,headRefOid,mergeCommit`. Continue only after GitHub reports `MERGED` into `main` with `headRefOid` equal to `$head`. A queued merge stays at this step.
8. **Remove the worktree, then its local branch.** Return to the primary checkout. Confirm that nobody is using the task worktree, `git -C "$tree" branch --show-current` equals `$branch`, and `git -C "$tree" rev-parse HEAD` equals `$head`. Inspect `git -C "$tree" status --short --untracked-files=all --ignored` and `git -C "$tree" ls-files -v`. Stop if status lists any file or a tracked path has a lowercase tag or `S` (Git can skip it). Otherwise run `git worktree remove "$tree"`, then `git branch -d "$branch"`. If Git refuses the deletion after a rebase or squash, retain the branch.
9. **Check the remote branch last.** Run `git fetch --prune origin`. If remote cleanup is authorized and the PR branch still exists in this repository, run `git push --force-with-lease="refs/heads/$branch:$head" origin --delete "$branch"`. If the branch advanced, leave it in place. A successful worktree removal needs no prune. Use `git worktree prune --dry-run` to inspect stale registrations for directories already removed. Leave other tasks' worktrees in place.
