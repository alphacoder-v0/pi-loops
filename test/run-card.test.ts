import { test } from "node:test";
import assert from "node:assert/strict";
import { CARDED_FIRST_RUNS, burstLine, checkerLines, cronRunsLines, freshRuns, notesCutWords, panelRuns, placeRunCards, runCardDelivery, runCardFor, runCardLines, runCardsHere, runLine, warningWords } from "../src/run-card.ts";
import { previewRedacted } from "../src/redact.ts";
import type { RunRecord } from "../src/store.ts";

const record = (over: Partial<RunRecord> = {}): RunRecord => ({
	runId: `run-${Math.random().toString(16).slice(2, 10)}`,
	jobId: "cron-todo",
	jobName: "todo",
	stateful: true,
	cwd: "/work/api",
	pid: 1,
	startedAt: "2026-11-05T12:00:00.000Z",
	finishedAt: "2026-11-05T12:00:05.000Z",
	ok: true,
	findings: 0,
	droppedFindings: 0,
	stateUpdated: true,
	...over,
});

test("a loop's first run cards in the conversation that made it and its second does not; a loop no conversation made cards neither", () => {
	assert.equal(CARDED_FIRST_RUNS, 1);
	assert.deepEqual([1, 2, 3].map((ordinal) => runCardFor(record({ ordinal, forSession: "conv-a" }))), ["card", "quiet", "quiet"]);
	assert.deepEqual([1, 2].map((ordinal) => runCardFor(record({ ordinal }))), ["quiet", "quiet"], "imported, or made from a shell: no conversation to answer");
	assert.equal(runCardFor(record({ ordinal: 1, ok: false })), "card", "its failure still cards");
});

test("a failed run cards whatever its place, and a stopped run never does", () => {
	assert.equal(runCardFor(record({ ordinal: 40, ok: false, error: "provider 500" })), "card");
	assert.equal(runCardFor(record({ ordinal: 4, ok: false })), "card");
	assert.equal(runCardFor(record({ ordinal: 1, ok: false, aborted: true })), "quiet", "a stop is not a failure, even among the first three");
	assert.equal(runCardFor(record({ ordinal: 9, ok: false, aborted: true })), "quiet");
});

test("a record written before 0.24 has no ordinal and is not one of the first three", () => {
	assert.equal(runCardFor(record()), "quiet");
	assert.equal(runCardFor(record({ ok: false })), "card", "its failure still cards");
});

test("a run line is one line: the loop's label, the time, the cost, the findings, or the error", () => {
	assert.equal(runLine(record({ usage: { input: 1, output: 1, cost: 0.003, turns: 1 }, findings: 1 }), "todo"), "todo · 5s · $0.003 · 1 finding");
	assert.equal(runLine(record({ findings: 2 }), "todo"), "todo · 5s · 2 findings");
	assert.equal(runLine(record({ ok: false, error: "provider 500\nat line 2", finishedAt: "2026-11-05T12:00:04.000Z" }), "todo"), "todo FAILED · 4s · provider 500 at line 2");
	assert.equal(runLine(record({ ok: false, aborted: true }), "todo"), "todo stopped · 5s");
	assert.equal(runLine(record({ jobId: "cron-15c11c9f364f92b42c49f6d15ea2bff6", jobName: undefined, findings: 0 })), "cron-15c11c9f · 5s · 0 findings", "a loop with no name: its label, not its whole id");
	const long = runLine(record({ ok: false, error: "x".repeat(400) }), "todo");
	assert.ok(long.length <= 160, `clipped: ${long.length}`);
	assert.doesNotMatch(runLine(record({ ok: false, error: "key sk-abcdefghijklmnopqrstuvwxyz012345" }), "todo"), /sk-abcdefghijklmnopqrstuvwxyz012345/, "redacted");
});

test("a burst of carded runs shows five cards, oldest first, and folds the rest into one line", () => {
	const fresh = Array.from({ length: 9 }, (_, i) => record({ runId: `r${i}`, ordinal: 10 + i, ok: false, finishedAt: `2026-11-05T12:0${i}:00.000Z` }));
	fresh.push(record({ runId: "quiet", ordinal: 50, finishedAt: "2026-11-05T11:00:00.000Z" }));
	const placed = placeRunCards(fresh.reverse());
	assert.deepEqual(placed.cards.map((r) => r.runId), ["r0", "r1", "r2", "r3", "r4"]);
	assert.deepEqual({ more: placed.more, failed: placed.failed }, { more: 4, failed: 4 });
	assert.equal(burstLine(placed), "+4 more runs finished (4 failed) — /cron runs");
	assert.equal(burstLine({ more: 1, failed: 0 }), "+1 more run finished — /cron runs");
	assert.deepEqual(placeRunCards([record({ ordinal: 7 })]), { cards: [], more: 0, failed: 0 }, "a quiet run is no card and no fold");
});

test("a carded run is saved in the conversation from a terminal and from the page's pi alike; a window that does not hold it only says it", () => {
	const failed = record({ ordinal: 9, ok: false, error: "provider 500" });
	const first = record({ ordinal: 1, forSession: "conv-a" });
	assert.deepEqual(runCardDelivery(first, { mode: "tui", mayAppend: true }), { save: true });
	assert.deepEqual(runCardDelivery(failed, { mode: "tui", mayAppend: true }), { save: true, notify: "warning" }, "a terminal's failure is said too, for when the card has scrolled by");
	assert.deepEqual(runCardDelivery(first, { mode: "rpc", mayAppend: true }), { save: true }, "the page's pi saves it: the page draws the entry");
	assert.deepEqual(runCardDelivery(failed, { mode: "rpc", mayAppend: true }), { save: true }, "and a notice would draw the same line twice in the page");
	assert.deepEqual(runCardDelivery(failed, { mode: "rpc", mayAppend: false }), { save: false, notify: "warning" }, "a viewer writes nothing into the conversation another window holds");
	assert.deepEqual(runCardDelivery(first, { mode: "print", mayAppend: true }), { save: false, notify: "info" });
	assert.deepEqual(runCardDelivery(record({ ordinal: 5 }), { mode: "rpc", mayAppend: true }), { save: false }, "a quiet run is neither");
});

test("the panel lists the project's latest loop runs, never a plain job's turn or a /goal evaluator's", () => {
	const all = [record({ runId: "a" }), record({ runId: "goal", stateful: false, jobId: "goal-evaluator" }), record({ runId: "b" }), record({ runId: "elsewhere", cwd: "/work/web" }), record({ runId: "c" }), record({ runId: "plain", stateful: false }), record({ runId: "d" }), record({ runId: "e" })];
	assert.deepEqual(panelRuns(all, (cwd) => cwd === "/work/api", 3).map((r) => r.runId), ["b", "c", "d", "e"], "the latest three, and one more so the panel knows there are others");
});

test("a run in UTC time read after a cursor in local offset time is fresh once, by the instant, and the cursor it gives back finds nothing", () => {
	// 10:00-07:00 is 17:00Z. As text, 16:00Z sorts after it, and a restart carded it again.
	const cursor = "2026-11-05T10:00:00.000-07:00";
	const before = record({ ok: false, finishedAt: "2026-11-05T16:00:00.000Z" });
	const after = record({ ok: false, finishedAt: "2026-11-05T17:30:00.000Z" });
	assert.deepEqual(freshRuns([before], cursor), { fresh: [], cursor }, "finished before the cursor: not fresh");
	const first = freshRuns([before, after], cursor);
	assert.deepEqual(first.fresh, [after]);
	assert.equal(Date.parse(first.cursor), Date.parse(after.finishedAt));
	assert.deepEqual(freshRuns([before, after], first.cursor).fresh, [], "the cursor given back: nothing fresh");
	assert.deepEqual(freshRuns([before, after], first.cursor).fresh, [], "and again, as a second restart reads it");
});

test("a daylight-saving change does not re-card a run or miss one", () => {
	// Clocks go back at 02:00-07:00 to 01:00-08:00.
	const lateSummer = record({ finishedAt: "2026-11-01T01:40:00.000-07:00" }); // 08:40Z
	const cursor = "2026-11-01T01:20:00.000-08:00"; // 09:20Z: after it, though it sorts before it as text
	assert.deepEqual(freshRuns([lateSummer], cursor).fresh, [], "not carded again");
	const winter = record({ finishedAt: "2026-11-01T01:10:00.000-08:00" }); // 09:10Z
	const summerCursor = "2026-11-01T01:50:00.000-07:00"; // 08:50Z: before it, though it sorts after it as text
	const got = freshRuns([winter], summerCursor);
	assert.deepEqual(got.fresh, [winter], "not missed");
	assert.deepEqual(freshRuns([winter], got.cursor).fresh, []);
});

test("a run whose time does not parse is skipped, without throwing or moving the cursor", () => {
	const cursor = "2026-11-05T10:00:00.000+08:00";
	const bad = record({ ok: false, finishedAt: "not a time" });
	const fine = record({ ok: false, finishedAt: "2026-11-05T10:00:01.000+08:00" });
	assert.deepEqual(freshRuns([bad], cursor), { fresh: [], cursor });
	const got = freshRuns([bad, fine], cursor);
	assert.deepEqual(got.fresh, [fine]);
	assert.equal(got.cursor, fine.finishedAt);
	assert.deepEqual(freshRuns([bad, fine], got.cursor).fresh, []);
});

test("only a loop's runs are fresh: a plain job's turn is not", () => {
	const cursor = "2026-11-05T10:00:00.000Z";
	const plain = record({ stateful: false, finishedAt: "2026-11-05T11:00:00.000Z" });
	assert.deepEqual(freshRuns([plain], cursor), { fresh: [], cursor });
});

test("a run a person asked for cards whatever its run number; a scheduled one keeps the first-three rule", () => {
	// `/cron run` (or the page's run button) on a loop past its third run said only "running … in the
	// background" and nothing after it. 0.22.8 showed the result.
	const asked = { sessionId: "conv-b" };
	assert.equal(runCardFor(record({ ordinal: 4, requestedBy: asked })), "card", "run 4, asked for");
	assert.equal(runCardFor(record({ ordinal: 400, requestedBy: asked })), "card");
	assert.equal(runCardFor(record({ requestedBy: asked })), "card", "with no ordinal too");
	assert.equal(runCardFor(record({ ordinal: 4, requestedBy: asked, ok: false, aborted: true })), "quiet", "a stopped run is still no card");
	assert.equal(runCardFor(record({ ordinal: 4 })), "quiet", "the same run on its schedule");
	assert.deepEqual(runCardDelivery(record({ ordinal: 4, requestedBy: asked }), { mode: "tui", mayAppend: true }), { save: true });
});

test("/cron run on run 4 cards in the conversation that asked, and a run asked from another conversation cards there", () => {
	const inApi = (cwd: string) => cwd === "/work/api";
	const scheduled = record({ runId: "scheduled", ordinal: 1, forSession: "conv-a" });
	const askedHere = record({ runId: "asked-a", ordinal: 4, forSession: "conv-a", requestedBy: { sessionId: "conv-a" } });
	const askedThere = record({ runId: "asked-b", ordinal: 5, forSession: "conv-a", requestedBy: { sessionId: "conv-b" } });
	const fromAnotherProject = record({ runId: "asked-web", ordinal: 6, cwd: "/work/web", forSession: "conv-w", requestedBy: { sessionId: "conv-b" } });
	const fresh = [scheduled, askedHere, askedThere, fromAnotherProject];
	const ids = (sessionId: string) => placeRunCards(runCardsHere(fresh, { sessionId, inProject: inApi })).cards.map((r) => r.runId);
	assert.deepEqual(ids("conv-a"), ["scheduled", "asked-a"], "the loop's own conversation: its scheduled run and the run it asked for");
	assert.deepEqual(ids("conv-b"), ["asked-b", "asked-web"], "the asking conversation gets the runs it asked for, a loop of another project too");
	assert.deepEqual(ids("conv-c"), [], "nobody else");
	const unowned = record({ runId: "unowned", ordinal: 4, ok: false, error: "provider 500" });
	assert.deepEqual(placeRunCards(runCardsHere([unowned], { sessionId: "conv-c", inProject: inApi })).cards.map((r) => r.runId), ["unowned"], "a failure of a loop nobody's conversation made cards in any window of its project");
	assert.deepEqual(placeRunCards(runCardsHere([record({ runId: "unowned-first", ordinal: 1 })], { sessionId: "conv-c", inProject: inApi })).cards, [], "its first run cards nowhere");
});

test("a card for a run someone asked for carries the first line of its reply, screened and clipped; a scheduled run's does not", () => {
	const asked = { sessionId: "conv-b" };
	assert.deepEqual(runCardLines(record({ ordinal: 4, requestedBy: asked, summary: "All clear: no open PRs.\nsecond line" })), ["All clear: no open PRs."]);
	assert.deepEqual(runCardLines(record({ ordinal: 1, summary: "All clear" })), [], "a scheduled run keeps today's card");
	assert.deepEqual(runCardLines(record({ ordinal: 4, requestedBy: asked })), [], "no reply, no line");
	assert.deepEqual(runCardLines(record({ ordinal: 4, requestedBy: asked, summary: "\u001b[31mred\u001b[0m and \u202eflipped" })), ["red and flipped"], "escape codes and bidi overrides are taken out");
	const [long] = runCardLines(record({ ordinal: 4, requestedBy: asked, summary: "y".repeat(400) }));
	assert.ok(long.length <= 120, `clipped to the card: ${long.length}`);
	assert.deepEqual(runCardLines(record({ ordinal: 4, requestedBy: asked, ok: false, error: "provider 500", summary: "partial" })), [], "a failure's card says its error, as it does today");
});

const FELL_BACK = "pinned model anthropic/claude-sonnet-4-5 is unavailable (no auth configured); using fake/fake-model";

test("[run-warning-visible] a run card says the run fell back from its pinned model, redacted and clipped", () => {
	assert.deepEqual(runCardLines(record({ ordinal: 1, warning: FELL_BACK })), [`! ${FELL_BACK}`], "a scheduled run's card");
	assert.deepEqual(runCardLines(record({ ordinal: 4, ok: false, error: "provider 500", warning: FELL_BACK })), [`! ${FELL_BACK}`], "a failure's card too");
	assert.deepEqual(runCardLines(record({ ordinal: 4, requestedBy: { sessionId: "conv-b" }, summary: "All clear", warning: FELL_BACK })), [`! ${FELL_BACK}`, "All clear"], "before the reply's first line");
	const [secret] = runCardLines(record({ ordinal: 1, warning: "pinned model x is unavailable (key sk-abcdefghijklmnopqrstuvwxyz012345)" }));
	assert.doesNotMatch(secret, /sk-abcdefghijklmnopqrstuvwxyz012345/, "redacted");
	const [long] = runCardLines(record({ ordinal: 1, warning: "w".repeat(400) }));
	assert.ok(long.length <= 123, `clipped to the card: ${long.length}`);
});

test("[run-warning-visible] /cron runs says the run fell back from its pinned model, and a clean run says nothing more", () => {
	assert.equal(warningWords(record({ warning: FELL_BACK })), `, ! ${previewRedacted(FELL_BACK, 80)}`);
	assert.equal(warningWords(record()), "");
	assert.doesNotMatch(warningWords(record({ warning: "key sk-abcdefghijklmnopqrstuvwxyz012345" })), /sk-abcdefghijklmnopqrstuvwxyz012345/, "redacted");
});

test("[notes-cut-visible] /cron runs says a run's notes were cut, by how much, and where the whole text is", () => {
	assert.equal(notesCutWords(record({ notesCut: { from: 3200, to: 1890 } })), ", notes cut 3200→1890 (whole text in overflow.md)");
	assert.equal(notesCutWords(record()), "", "a run whose notes fit says nothing more");
});

test("[cron-runs] /cron runs: newest first, each run's outcome, and where its transcript is", () => {
	assert.deepEqual(cronRunsLines([]), { title: "Runs: none yet", lines: [] });
	const runs = [
		record({ findings: 2, usage: { cost: 0.0123 } as RunRecord["usage"], checker: { ok: true, kept: 1, dropped: [{ text: "x" }], unreviewed: 0 } as RunRecord["checker"], sessionFile: "/s/a.jsonl" }),
		record({ ok: false, stoppedBy: "person", stoppedFrom: "page", stateUpdated: false }),
		record({ ok: false, aborted: true, stateUpdated: false, sessionFile: "/s/c.jsonl" }),
		record({ ok: false, error: "boom", stateUpdated: false, sessionFile: "/s/d.jsonl" }),
	];
	const mine = cronRunsLines(runs, { id: "cron-todo", name: "todo" });
	assert.equal(mine.title, "Recent runs of todo (4, newest first)");
	assert.match(mine.lines[0], /^ 1\. .* 5s · FAILED: boom$/);
	assert.match(mine.lines[1], /^ 2\. .* 5s · stopped$/);
	assert.match(mine.lines[2], /^ 3\. .* 5s · stopped by you from the page \(no transcript\)$/);
	assert.match(mine.lines[3], /^ 4\. .* 5s \$0\.012 · 2 findings, checker kept 1\/2, state updated$/);
	assert.equal(mine.lines[4], "transcript: /cron trace todo <k>");
	const said = cronRunsLines([record({ jobName: "a\u001b[2Jb", notesCut: { from: 9000, to: 8000 }, warning: "w" } as never)]);
	assert.doesNotMatch(said.lines[0], /\u001b/, "each line is plain: no escape reaches the terminal");
	assert.match(said.lines[0], /notes cut 9000→8000/, "and says the notes were cut");
	assert.ok(said.lines[0].includes(warningWords({ warning: "w" } as never)), "and the run's warning");
	const all = cronRunsLines(runs.slice(0, 1));
	assert.equal(all.title, "Recent runs (1, newest first)");
	assert.match(all.lines[0], / todo 5s /, "every job's runs name the job");
	assert.equal(all.lines[1], "transcript: /cron trace <job> <k>");
});

test("[checker-lines] /cron trace … checker: how the checker ended, what it kept and why it dropped each", () => {
	assert.deepEqual(checkerLines({ ok: true, kept: 1, dropped: [{ text: "a", reason: "not real" }], unreviewed: 0, durationMs: 2400, cost: 0.0042, model: "m" } as never), ["checker ok · kept 1 · dropped 1 · unreviewed 0 · 2s $0.004 · m", "  dropped: a — not real"]);
	assert.deepEqual(checkerLines({ ok: false, error: "timeout", kept: 0, dropped: [], unreviewed: 2, durationMs: 0 } as never), ["checker FAILED: timeout · kept 0 · dropped 0 · unreviewed 2 · 0s"]);
});
