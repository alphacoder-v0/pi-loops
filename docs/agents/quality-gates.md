# Quality gates

pi-loops runs a regression-aware quality gate on every pull request. Legacy debt recorded in `.quality-baseline.json` may stay; a change that adds complexity, duplication, or dead code — or makes a baselined finding worse — fails the gate.

The analyzer is [fallow](https://github.com/fallow-rs/fallow) 3.56.0. Like TypeScript here, it is pinned and run through `npx`; pi-loops still has no dependency list of its own. `.fallowrc.json` names the runtime entry points (`src/cli.ts`, `src/host.ts`, and `src/pi-loops.ts`) because the `.mjs` launchers import them through `importTs`.

## Commands

Run these from the repository root. CI runs the same check command.

| Command | What it does |
| --- | --- |
| `npm run quality:report` | Show every finding as new, worsened, stale, improved, or baselined. For a fast local pass, run `python3 scripts/quality-gate.py report --changed-only`. |
| `npm run quality:check` | Fail on new or worsened findings, stale baseline entries, or an unreviewed baseline. Run it before finishing a code change. |
| `npm run quality:prune` | Remove entries for fixed debt and tighten improved metrics. Pruning only shrinks the baseline, so an agent may run it and commit the result. |

## What gates

| Check | What it catches | Threshold |
| --- | --- | --- |
| `complexity` | Cyclomatic and cognitive complexity in a function | Cyclomatic 20, cognitive 15 |
| `duplication` | Duplicate blocks | 50 tokens, at least 5 lines, at least 2 occurrences |
| `dead-code` | Unused files, exports, types, class members, enum members, and dependencies | — |

The gate engine is `scripts/quality-gate.py`; `scripts/fallow-adapter.mjs` turns fallow's JSON into the one-finding-per-line contract in `.quality-gate.json`. Fingerprinting ignores line numbers, so moving code does not make baselined debt look new. The first number in a complexity or duplication message is the tracked metric: raising it is worsened debt. When several occurrences share one fingerprint, their sorted metrics are compared as a group so one occurrence cannot hide another's regression behind the shared maximum. If occurrences disappear, the missing ones are treated as the largest baselined metrics, so a possible regression in a remaining occurrence fails closed instead of being pruned as an improvement.

## When the gate fails

1. Read the finding. It names the file, rule, and whether the file belongs to the current change.
2. Fix the code: reduce the function, extract or remove the duplicate, or delete the dead export.
3. Run `npm run quality:check` again.

Do not add findings to the baseline to pass a change. The baseline records debt that existed when the gate was installed; it is not an escape hatch.

## Fixed debt

When `check` reports stale entries, debt has been fixed and the baseline has not caught up. Run `npm run quality:prune`, inspect `.quality-baseline.json`, and commit the prune with the fix. This locks in the improvement.

## Baseline review

Only a human may create, extend, or approve the baseline. An agent never edits `.quality-baseline.json` by hand, never runs `baseline` or `baseline --extend`, and never runs `baseline --approve`.

A rare accepted addition needs a written reason and review:

```sh
python3 scripts/quality-gate.py baseline --extend --reason "why this debt is accepted"
# Open the PR. The reviewer inspects the accepted entries, then runs:
python3 scripts/quality-gate.py baseline --approve --reviewed-by "Reviewer Name"
```

`check` fails while an unreviewed baseline has entries. `.quality-baseline.json` is CODEOWNERS-protected so extending it requires the named human reviewer.

## Gate self-test

`npm run test:quality-gate` proves the gate itself: a clean tree passes with a reviewed copy of the baseline, a synthetic over-complex function fails, and a stale entry fails until pruned. It uses a temporary baseline copy and never edits the real baseline. `npm test` runs it after the unit suite.
