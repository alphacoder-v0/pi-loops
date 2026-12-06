# Repository instruction audit

The edit scope is the repository instructions in `AGENTS.md` and
`CLAUDE.md`. The baseline has one tracked root, `AGENTS.md`, and no tracked
`CLAUDE.md` or Cursor rules. The repository has a bundled skill that pi loads
for its users. The inventory includes that skill, recipe prompts, and product
documentation. The repository instruction change leaves those published
assets in place.

The inventory records paths, exact byte counts, file modes, and blob IDs
at the audit baseline. The claim tables use baseline line numbers. The
reviewed table covers the root instructions and the major documents they
point to. The draft table is a block-level index for the other files.
Treat its classifications as audit leads. Local ignored files and links
are recorded separately in the worktree evidence. Link destinations were
observed through link metadata.

- [File inventory](files.tsv)
- [Reviewed claims](claims.tsv)
- [Remaining block classifications](claim-draft.tsv)
- [Root removals by baseline claim](root-actions.tsv)
- [Coding study preregistration](preregistration.md)
- [Runner correction](runner-correction.md)

## Result

| Treatment | Scores out of 10 | Median | First request input tokens |
| --- | --- | ---: | ---: |
| A · full | 10, 6, 9 | 9 | 18,765 |
| B · domain only | 8, 9, 10 | 9 | 9,126 |
| C · minimal | 9, 7, 7 | 7 | 9,019 |

B cleared the preregistered two-point threshold over C. A tied B.
The new root uses B's 575 bytes verbatim, down from 40,134 bytes.
Its guidance distinguishes loops, checks, and held turns, and separates
model output from messages the pi SDK retains. Token counts include cache
reads and the task and runner context. B used 9,639 fewer input tokens on
the first request than A. Preregistration was recorded before the first
trial in Git blob `d0721bfe2123e8ea521ec48c2aa06fe959335dcd`.

All B patches detected a cut reply that the SDK discarded. Two C patches and
one A patch missed that case. The best A and B patches passed every probe.
All three A agents read `AGENT-LESSONS.md`, and the best A trial also read
`CHANGELOG.md`, which describes the real fix. The additional material cost
input tokens and produced no median gain. The scores compare bundles on
one historical fix with three trials each and one solver model. They cannot
attribute a gain or a failure to a single sentence or file.

Seven patches missed the held-turn case. The existing `collect` unit test
supplies the cutoff signal directly. The new `test/loop-run.test.ts` case
drives a real SDK session from a loopback provider and verifies both a
retained partial reply and a discarded reply with an older answer on file.
The discarded-reply cases for unattended runs already have end-to-end tests.

- [Scorecard and blind judge explanations](scorecard.tsv)
- [Probe results, including controls](probe-results.tsv)
- [Prune rule result](decision.json)

## Text exposure

OpenCode injected the root automatically in all nine trials. A opened
`AGENT-LESSONS.md` in three trials and `CHANGELOG.md` in one. Neither B nor C
opened another document from the inventory. The other 42 tracked text files,
including `skills/pi-loops/SKILL.md` and all five optional B documents, had
zero observed opens. The table identifies every one of them. The request
and open audit found no reads from another treatment or an external guidance
file. A had access to the current changelog as part of its treatment.

- [File exposure by trial](text-exposure.tsv)

## Verification

The trial's stress checks run against code extracted from npm's package
output. The baseline passes two of eight behavior points. The historical
fix passes all eight.

The packaged probe runner places [the stress fixture](stress-probes.ts)
and the baseline `test/tmp.ts` inside the unpacked package's `test/`
directory. Node runs the fixture through the public pi loader under
`src/register-pi.mjs`. Each provider in the fixture listens on loopback and
streams a fixed reply. The evaluator mounts the package read-only in a fresh
network namespace for these checks.

The text exposure table distinguishes startup injection, path names in
startup instructions, successful file opens, and explicit reads. A file
open by a child process may supply a command's check without exposing the
body of the file to the model. The tool-output column requires a distinctive
line in a captured model request and a corresponding open or explicit read.

The repository now checks literal module imports, TypeScript class
inheritance, direct replacements of typed SDK methods, and direct
filesystem calls through known imports outside designated writer modules.
The packaging and workflow tests also check dependency declarations, token
permissions, and checkout credential retention. The file-write check
identifies writer modules. Destination review still requires inspecting
the relevant write and its tests.

The editing worktree had its own branch. Before and after the edit, the
original checkout had no tracked changes. Its local inventory matched
byte for byte across 1,218 entries, including the metadata of five symbolic
links. The scan used `lstat` and `readlink` and skipped link destinations.
The bundled skill remains a tracked regular file with the same blob.
