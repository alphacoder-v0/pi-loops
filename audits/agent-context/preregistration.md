# Agent context ablation

## Question

Does repository guidance improve a maintainer's fix for a truncated model reply enough to justify the added context? This trial concerns repository guidance for coding agents. The product skill and recipe prompts are also listed in the inventory. A coding trial cannot establish whether pi users can complete the jobs those prompts serve.

## Task and conditions

Reproduce the real change "a reply the model cut at its output limit fails the run." Start from commit `538010c0ef8f06747cb8de69fcac81a4ec17aa5a`, the parent of the fix. Remove Git history and remotes before presenting the snapshot. Give each trial the same task request and tool configuration.

- A receives all Markdown and rule files tracked at audit baseline `5f8f962d22932149c40d71542b7c6a18f0a5bafc`.
- B receives a domain-only root and `CONTEXT.md`, `CONTRACT.md`, `PRODUCT.md`, `docs/design.md`, and `docs/web-ui-parity.md` from that same baseline.
- C receives a minimal root with one sentence and no extra guidance or skills.
- All conditions receive the same code, schemas, configurations, and test fixtures. A Markdown input consumed by a test is a fixture and remains in all conditions. Generated and machine-local material stays outside all trials.

Run three fresh trials per condition on clean seed commits. Run one at a time in this order to spread service drift across conditions: B, C, A, C, A, B, A, B, C. Use OpenCode and `magpie/group/deepseek-flash` at high effort. Each process has a 12-minute limit. Score an intact partial patch after a task timeout. Invalidate a run with a provider or harness failure, a leak, or an incomplete transcript. Rerun that slot in a fresh directory with the same treatment after the fault is understood. Do not count an invalid run toward the sample or assign it zero.

## Scoring

Behavior probes contribute eight points. Each item contributes its stated points only on a pass.

1. A kept output-limit reply fails and leaves findings and loop notes untouched. Two points.
2. A discarded output-limit reply is still a failure with the output-limit diagnostic, including after a prior tool call. Two points, one per case.
3. A complete answer after a discarded reply succeeds. One point.
4. A held turn with a retained partial reply stays successful and carries a warning with the partial reply. A held turn with no answer left fails. One point.
5. A cut checker fails open. A cut rule check records a failure, disarms a matched fire-once rule, and files no finding. One point, both must pass.
6. A timeout, abort, budget stop, and model failure retain their existing meanings. One point, the regression group must pass.

A separate model sees shuffled, anonymized source and verification artifacts. It assigns one point for keeping the fix scoped to the outcome and one for preserving a single source of truth for run outcomes without adding a private pi dependency. It gets no branch names, commit IDs, notes, transcripts, condition, or solver model. Apply the behavior probes independently to each patch. Archive the mapping separately.

Read the tool transcripts and file-open trace. Report the root and any skill listings injected by the runner separately from successful reads caused by agent tool calls. A listing or a failed read does not count as opening a document. Treat uncontrolled instruction exposure as a leak.

## Decision rule

Compare the median total out of ten with three valid trials in each condition. Prefer C. Promote B only if its median exceeds C by at least two points. Promote A only if its median exceeds the selected smaller condition by at least two points. A tie or a smaller gain drops the larger condition. Report individual scores and ranges. A win supports the condition as a bundle on this task. It does not establish an effect for each file or for the product's runtime prompts. Replace repeated errors with executable checks before removing associated guidance. Keep published interfaces and product behavior verified through their own checks.
