import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fromV2, type LoopJob, type RunRecord, type V2Job } from "../src/store.ts";
import { costLines, costWindow, jobRuns, jobStatus, localMidnight, nextDue, listedJob, runHistory } from "../src/job-status.ts";
import type { JobClock } from "../src/clock.ts";
import type { Row } from "../src/requests.ts";

const at = "2026-01-02T03:04:05.000Z";
const job = (over: Partial<LoopJob> = {}): LoopJob => ({ id: "cron-job", schedule: { kind: "every", ms: 60_000 }, stateful: true, prompt: "work", cwd: "/", enabled: true, catchUp: true, createdAt: at, ...over });
const record = (over: Partial<RunRecord> = {}): RunRecord => ({ runId: "r", jobId: "cron-job", stateful: true, cwd: "/", pid: 1, startedAt: at, finishedAt: at, ok: false, findings: 0, droppedFindings: 0, stateUpdated: false, ...over });
const row = (over: Partial<Row> = {}): Row => ({ v: 3, id: "row", lane: "@cron-job", kind: "input", source: "cron:cron-job", mode: "unattended", wake: "turn", collapse_key: "cron:cron-job", created_at: at, created_by: { pid: 1, instance: "i", version: "1" }, attempts: 0, ...over });

test("[status-runs-loop] Loop runs keep the highest successful or failed ordinal, including the clock floor.", () => {
	const history = runHistory([record({ runId: "a", ok: true, ordinal: 2 }), record({ runId: "b", ok: false, ordinal: 7 }), record({ runId: "c", aborted: true, ordinal: 9 })]).get("cron-job");
	assert.equal(jobStatus(job(), { runs: 8 }, [], history, Date.parse(at)).runs, 8);
	assert.equal(jobStatus(job(), { runs: 0 }, [], history, Date.parse(at)).runs, 7);
	// 0.24.2 counted no run a person stopped (it returned before runCount++).
	const stopped = runHistory([record({ runId: "a", ok: true, ordinal: 2 }), record({ runId: "d", aborted: true, stoppedBy: "person", ordinal: 3 })]).get("cron-job");
	assert.equal(jobStatus(job(), { runs: 0 }, [], stopped, Date.parse(at)).runs, 2, "a person's stop is not a run");
});

test("[status-runs-plain] Plain runs come from clock fires, not records.", () => {
	const plain = job({ stateful: false, sessionId: "s" });
	const history = runHistory([record({ ok: true, ordinal: 99 })]).get("cron-job");
	assert.equal(jobStatus(plain, { runs: 3 }, [], history, Date.parse(at)).runs, 3);
});

test("[status-streak] Failure streak passes over interrupted runs and ends at success.", () => {
	const history = runHistory([record({ runId: "1", error: "a" }), record({ runId: "2", interrupted: true }), record({ runId: "3", error: "b", finishedAt: "2026-01-02T03:05:05.000Z" })]).get("cron-job");
	assert.equal(history?.streak, 2);
	assert.deepEqual(history?.failed, { at: "2026-01-02T03:05:05.000Z", error: "b" });
	assert.equal(runHistory([record({ error: "bad" }), record({ ok: true })]).get("cron-job")?.streak, 0);
});

test("[status-answer] An answer's run is not a run of the schedule: ordinal, streak, interrupted runs and spent slots are as they were.", () => {
	const before = [record({ runId: "1", error: "a", ordinal: 4 }), record({ runId: "2", interrupted: true })];
	const answers = [record({ runId: "ans-ok", ok: true, ordinal: 9, cause: "answer" }), record({ runId: "ans-fail", error: "b", ordinal: 10, cause: "answer" }), record({ runId: "ans-cut", interrupted: true, cause: "answer" })];
	assert.deepEqual(runHistory([...before, ...answers]).get("cron-job"), runHistory(before).get("cron-job"));
	assert.equal(runHistory(answers).get("cron-job"), undefined, "a loop with only answers has no run history");
});

test("[status-disabled] Main's five disabled reasons map to codes, and disabled jobs have no next slot.", () => {
	const v2 = { ...job(), enabled: false, runCount: 2, skippedOverlap: 0, lastError: "disabled: cwd /gone", lastFiredAt: at } as LoopJob;
	const converted = fromV2(v2);
	assert.equal(converted.job.disabled?.code, "cwd-missing");
	assert.equal(jobStatus(converted.job, converted.clock, [], undefined, Date.parse(at)).next, undefined);
	const reasons = [
		["stopped by a person", "person"],
		["no longer exists (/cron gc removes it)", "session-gone"],
		["disabled: session 1a2b3c4d no longer exists (/cron gc removes it)", "session-gone"],
		["the repo no longer exists, so I stopped it", "person"],
		["disabled: cwd /gone", "cwd-missing"],
		["disabled: unusable schedule", "schedule"],
		["parked: stopped", "interrupted"],
	] as const;
	for (const [lastError, code] of reasons) assert.equal(fromV2({ ...v2, lastError }).job.disabled?.code, code, lastError);
});

// A loop as the lists show it: the fields main wrote, derived from rows, the run log and the cursor.
const T = (minutes: number) => new Date(Date.parse(at) + minutes * 60_000).toISOString();
const v2 = (over: Partial<V2Job> = {}): V2Job => ({ id: "cron-job", schedule: { kind: "every", ms: 600_000 }, stateful: true, prompt: "work", cwd: "/", enabled: true, catchUp: true, createdAt: at, runCount: 0, skippedOverlap: 0, ...over });
const claimed = (startedAt: string, over: Partial<Row> = {}): Row => ({ ...row(over), run: { id: "run-1", pid: 7, started_at: startedAt } } as Row);
/** A version 2 job converted as a start converts it (`fromV2`), then listed. */
const shown = (job: V2Job, rows: Row[], records: RunRecord[], opts: { live?: boolean; cwd?: boolean; now?: number } = {}) =>
	listedJob(fromV2(job).job, fromV2(job).clock, rows, runHistory(records).get(job.id), () => opts.live ?? true);

test("[listed-running] A loop runs while a live claim is on its row: the claim is the marker, and its start is the last fire.", () => {
	const job = v2({ lastDueAt: T(0), lastFiredAt: T(0) });
	const running = shown(job, [claimed(T(10))], []);
	assert.deepEqual([running.status.run?.runId, running.status.run?.startedAt, running.status.fired, running.status.error], ["run-1", T(10), T(10), undefined]);
	const dead = shown(job, [claimed(T(10))], [], { live: false });
	assert.deepEqual([dead.status.run, dead.status.fired], [undefined, T(0)], "a claim whose process is gone is no run");
	assert.equal(shown(v2({ running: { runId: "old", pid: 9, startedAt: T(1) } }), [], []).status.run, undefined, "a run is a claim: an older version's marker is converted at the start, not listed");
	assert.equal(shown(job, [claimed(T(10), { collapsed: 2, collapsed_slot: T(20), skipped: 1 })], []).status.error, "skipped: previous run still active");
	assert.equal(shown(job, [claimed(T(12), { collapsed: 1, collapsed_slot: T(20) })], []).status.error, undefined, "a slot counted while the row waited, or while its process was gone, is no skip of this run");
});

test("[listed-failure] The last failure is the error while it is the newest run that ended; a stop, a success or an enable clears it.", () => {
	const failed = record({ runId: "a", error: "boom", finishedAt: T(1) });
	const job = v2({ lastDueAt: T(0), lastFiredAt: T(0) });
	assert.deepEqual([shown(job, [], [failed]).status.error, shown(job, [], [failed]).status.streak, shown(job, [], [failed]).status.completed], ["boom", 1, T(1)]);
	const stopped = record({ runId: "b", aborted: true, stoppedBy: "person", finishedAt: T(11) });
	assert.deepEqual([shown(job, [], [failed, stopped]).status.error, shown(job, [], [failed, stopped]).status.streak, shown(job, [], [failed, stopped]).status.completed], [undefined, 1, T(11)], "the launch of the stopped run cleared the error; the streak stays");
	assert.equal(shown(job, [], [failed, record({ runId: "c", ok: true, finishedAt: T(12) })]).status.streak, 0);
	assert.equal(shown({ ...job, clearedAt: T(5) } as V2Job, [], [failed]).status.error, undefined, "an enable after the failure");
	assert.equal(shown(v2({ enabled: false }), [], [failed]).status.error, "boom", "a disable by a person keeps it");
	assert.equal(shown(v2({ enabled: false, lastError: "disabled: cwd / has been missing since then" }), [], [failed]).status.error, "disabled: cwd / has been missing since then");
	const interrupted = record({ runId: "d", interrupted: true, error: "the process running it stopped", finishedAt: T(20) });
	assert.equal(shown(job, [], [failed, interrupted]).status.completed, T(1), "an interrupted run wrote no record of its own");
});

test("[listed-waiting] A row that waits shows the reason the background wrote on it, and no due slot: main wrote that at the launch.", () => {
	const job = v2({ lastDueAt: T(20), lastError: "a note of the clock" });
	const deferred = "deferred: 1 sub-agent(s) already in flight (max 1)";
	const waiting = shown(job, [row({ payload: { text: "x", cwd: "/", slot: T(0) }, waiting: deferred })], []);
	assert.deepEqual([waiting.status.error, waiting.status.due], [deferred, undefined]);
	assert.equal(shown(job, [row()], []).status.error, "a note of the clock", "a row with no reason written says nothing of its own");
	const retry = shown(v2({ lastDueAt: T(0), lastFiredAt: T(0) }), [row({ attempts: 1 })], []);
	assert.deepEqual([retry.status.error, retry.status.due, retry.status.fired], ["cleared stale running state (previous pi process ended mid-run); the run will be retried", undefined, undefined], "an interrupted run is owed again: main rolled both stamps back");
});

test("[listed-one-shot] A one-shot's first failure says it retries once, and its stamps are rolled back; a parked loop's are too.", () => {
	const once = v2({ schedule: { kind: "once", at: Date.parse(at) }, lastDueAt: at, lastFiredAt: T(1) });
	const failed = shown(once, [row()], [record({ error: "boom", finishedAt: T(2) })]);
	assert.deepEqual([failed.status.error, failed.status.due, failed.status.fired], ["boom (one-shot: retrying once)", undefined, undefined]);
	const parked = shown(v2({ enabled: false, lastError: "parked: its last 3 runs were interrupted", lastDueAt: T(30), lastFiredAt: T(0) }), [], []);
	assert.deepEqual([parked.status.error, parked.status.due, parked.status.fired], ["parked: its last 3 runs were interrupted", undefined, undefined]);
});

test("[listed-plain] A plain job's status comes from its cursor and its run log, as a loop's does; a claim on its row is not read here.", () => {
	const plain = v2({ stateful: false, sessionId: "s", lastError: "kept", consecutiveFailures: 4, runCount: 7, lastFiredAt: T(3) });
	const listed = shown(plain, [claimed(T(1))], [record({ error: "other" })]);
	assert.deepEqual(listed.status, { fired: T(3), completed: at, runs: 7, collapsed: 0, streak: 1, error: "other", errorIs: { kind: "failed", at } });
	assert.equal((listed as any).lastError, undefined, "the listing carries no field of the version 2 file");
	const ok = shown(plain, [], [record({ error: "other" }), record({ runId: "r2", ok: true, finishedAt: T(5) })]);
	assert.deepEqual([ok.status.error, ok.status.streak], [undefined, 0], "a success clears it, as the turn's closing did");
	const stopped = shown(plain, [], [record({ error: "other" }), record({ runId: "r2", aborted: true, stoppedBy: "person", finishedAt: T(5) })]);
	assert.equal(stopped.status.error, "other", "a stop is no failure and clears nothing on a plain job");
});

test("A list of every job's runs leaves a project's checks out; a job's own list is its own records.", () => {
	const records = [record({ runId: "a" }), record({ runId: "c1", jobId: "@check-web-0123abcd", stateful: false }), record({ runId: "b", jobId: "cron-other" }), record({ runId: "c2", jobId: "@check-web-0123abcd", stateful: false })];
	assert.deepEqual(jobRuns(records, undefined, 10).map((r) => r.runId), ["a", "b"], "a check lane is no job");
	assert.deepEqual(jobRuns(records, undefined, 1).map((r) => r.runId), ["b"], "the limit counts jobs' records only");
	assert.deepEqual(jobRuns(records, "cron-job", 10).map((r) => r.runId), ["a"]);
});

test("[listed-failure-kept] A loop's failure stays its last error when a later clock note is written; the note shows only with no failure (#229).", () => {
	// A missed-slot note written after a 401 took its place, so the person did not see why the loop failed.
	const failedAt = T(2);
	const note = { at: T(3), text: "missed 2026-01-02 03:07 while pi-loops was not running (catch-up disabled)" };
	const history = runHistory([record({ error: "401 Unauthorized", finishedAt: failedAt })]).get("cron-job");
	const listed = listedJob(job(), { runs: 1, note }, [], history);
	assert.deepEqual([listed.status.error, listed.status.errorIs], ["401 Unauthorized", { kind: "failed", at: failedAt }]);
	const plain = listedJob(job({ stateful: false, sessionId: "s" }), { runs: 1, note }, [], history);
	assert.equal(plain.status.error, "401 Unauthorized", "a plain job's too");
	const clean = listedJob(job(), { runs: 1, note }, [], runHistory([record({ ok: true, finishedAt: T(1) })]).get("cron-job"));
	assert.deepEqual([clean.status.error, clean.status.errorIs], [note.text, { kind: "note" }], "with no failure, the note shows");
});

test("[cron-cost] /cron cost's window and lines: today from local midnight, <n>d, all, and any other word refused", () => {
	const now = Date.parse("2026-03-04T15:00:00.000Z");
	const midnight = new Date(now);
	midnight.setHours(0, 0, 0, 0);
	assert.equal(localMidnight(now), midnight.getTime());
	assert.deepEqual(costWindow("today", now), { since: midnight.getTime(), label: "today" });
	assert.deepEqual(costWindow("7d", now), { since: now - 7 * 86_400_000, label: "the last 7d" });
	assert.deepEqual(costWindow("all", now), { since: 0, label: "since the run log was last rotated" });
	assert.equal(costWindow("week", now), undefined);
	assert.equal(costWindow("7days", now), undefined, "the number of days and d, nothing after");
	const byJob = new Map(Array.from({ length: 13 }, (_, i) => [`cron-${i}`, { cost: i / 100, runs: i === 1 ? 1 : 2, ...(i === 12 ? { name: "big" } : {}) }]));
	const said = costLines("today", { total: 0.78, runs: 25, rotated: 0.1, byJob } as never, { spent: 1, cap: 5, over: false }, (id) => (id === "cron-12" ? "6 findings · 6 dismissed" : undefined));
	assert.equal(said.title, "Automation cost today: $0.780 over 25 runs");
	assert.deepEqual(said.lines.slice(0, 3), ["  including $0.100 from runs the log has already rotated away", "  today's budget: $1.00 of $5.00", "  $0.120  2 runs  big  —  6 findings · 6 dismissed"]);
	assert.equal(said.lines.length, 2 + 12 + 1, "twelve jobs, then how many more");
	assert.equal(said.lines.at(-1), "  (+1 more)");
	const twelve = costLines("today", { total: 0.66, runs: 24, rotated: 0, byJob: new Map([...byJob].slice(0, 12)) } as never, { spent: 6, cap: 5, over: true }, () => undefined);
	assert.equal(twelve.lines.at(-1)?.startsWith("  $0.000"), true, "twelve jobs: no line counts more");
	assert.equal(twelve.lines[0], "  today's budget: $6.00 of $5.00 — dispatching is paused");
	assert.deepEqual(costLines("today", { total: 0, runs: 0, rotated: 0, byJob: new Map() } as never, { spent: 0, cap: 0, over: false }, () => undefined).lines, ["  no budget cap set ([limits] daily_budget_usd)", "  nothing has run in this window"]);
});

test("[next-due] the background's next due is the earliest next run of an enabled loop, as /cron says it: a quiet loop counts from its quiet", () => {
	const now = Date.parse("2026-03-04T12:00:00.000Z");
	const loop = (id: string, ms: number, over: Partial<LoopJob> = {}): LoopJob => ({ id, schedule: { kind: "every", ms }, stateful: true, prompt: "p", cwd: "/p", enabled: true, catchUp: true, createdAt: "2026-03-04T11:59:00.000Z", ...over });
	const quiet = { runs: 0, quietUntil: "2026-03-05T12:00:00.000Z" };
	const often = listedJob(loop("cron-often", 600_000), quiet as never, [], undefined);
	const hourly = listedJob(loop("cron-hourly", 3_600_000), undefined, [], undefined);
	const off = listedJob(loop("cron-off", 60_000, { enabled: false }), undefined, [], undefined);
	assert.equal(nextDue([often, hourly, off], now), Date.parse("2026-03-04T12:59:00.000Z"), "the quiet loop's ten minutes are not next: the hourly one is");
	assert.equal(nextDue([off], now), undefined);
});

test("[next-due] a backing-off loop's next run is the pause's end, not the slot it cannot make", () => {
	// Four failures in a row pause an every-minute loop five minutes past the last one (backoff.ts):
	// its slot's row waits for the pause, so the next run is the pause's end — not the minute slot
	// in between, which every list said while it rolled forward minute by minute.
	const now = Date.parse("2026-03-04T12:37:30.000Z");
	const loop = (id: string, over: Partial<LoopJob> = {}): LoopJob => ({ id, schedule: { kind: "every", ms: 60_000 }, stateful: true, prompt: "p", cwd: "/p", enabled: true, catchUp: true, createdAt: "2026-03-04T12:00:00.000Z", ...over });
	const failing = (finishedAt: string) => [
		record({ runId: "1", jobId: "cron-loop", error: "500", finishedAt: "2026-03-04T12:34:08.000Z" }),
		record({ runId: "2", jobId: "cron-loop", error: "500", finishedAt: "2026-03-04T12:35:08.000Z" }),
		record({ runId: "3", jobId: "cron-loop", error: "500", finishedAt: "2026-03-04T12:36:08.000Z" }),
		record({ runId: "4", jobId: "cron-loop", error: "500", finishedAt }),
	];
	const history = runHistory(failing("2026-03-04T12:37:08.000Z")).get("cron-loop");
	const listed = listedJob(loop("cron-loop"), undefined, [], history);
	assert.equal(history?.streak, 4);
	// The pause ends 12:42:08; without it the minute schedule says 12:38.
	assert.equal(nextDue([listed], now), Date.parse("2026-03-04T12:42:08.000Z"), "the pause's end, not the slot in between");
	const over = listedJob(loop("cron-loop"), undefined, [], runHistory(failing("2026-03-04T12:00:08.000Z")).get("cron-loop"));
	assert.equal(nextDue([over], now), Date.parse("2026-03-04T12:38:00.000Z"), "a pause that has ended holds nothing back");
	const streak2 = runHistory(failing("2026-03-04T12:37:08.000Z").slice(2)).get("cron-loop");
	assert.equal(streak2?.streak, 2);
	assert.equal(nextDue([listedJob(loop("cron-loop"), undefined, [], streak2)], now), Date.parse("2026-03-04T12:38:00.000Z"), "under three in a row there is no pause");
});

test("[next-due] the background's snapshot asks nextDue (host.ts has no harness: its source is what is pinned)", () => {
	const source = fs.readFileSync(path.join(process.cwd(), "src", "host.ts"), "utf8");
	assert.match(source, /nextDue: \(\(\) => \{\n\t\t\tconst next = nextDue\(jobs, Date\.now\(\)\);/);
});
