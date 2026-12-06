# Coding trial runner correction

The initial runner lacked the offline npm cache that `typecheck` and `lint`
use to load TypeScript. The first two sessions hit that dependency failure.
The driver stopped the third session and retained all three transcripts under
`.audit/results-invalid-offline-tools/`. No attempt from that batch enters
the scorecard.

The replacement runner starts from audit baseline `5f8f962` and rewinds the
five implementation and test files changed by the real fix `438638e` to its
parent. Those five files are identical at `438638e` and `5f8f962` before
the rewind. This keeps the original defect while aligning the rest of the
codebase with the current full documentation in A. Among other differences,
current `AGENTS.md` lists a source file that the older tree lacked. The
current CHANGELOG may describe the result of the fix as part of A. The actual
patch, its added tests, and source history are absent.

The offline TypeScript cache is copied into each fresh trial profile. The
task, model, effort, stress cases, weights, trial order, and median threshold
stay as preregistered. The source digest must agree across all nine fresh
seed commits. The package probes run against the packaged source in an
offline, read-only source mount.

Each seed retains tracked Markdown fixtures under `test/`. Some unrelated
repository tests also read published Markdown that B and C withhold, such as
the README and bundled skill. Those documentation checks fall outside the
trial's task and grading. The trial logs contain no solver invocation of
the full suite or those documentation tests. The stress probes and the
task-specific test files have the same inputs across all three treatments.
