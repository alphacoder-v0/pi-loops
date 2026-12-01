import type { ListedJob } from "../src/job-status.ts";
import { stamp } from "../src/schedule.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { PAUSE_DISMISSED, PAUSE_FINDINGS, QUIET_SUGGEST_AFTER, applyTune, rowSignal, scheduleAudit, suggestTune } from "../src/job-tune.ts";
import type { LoopSignal } from "../src/job-signal.ts";
import type { LoopJob, RunningMarker } from "../src/store.ts";

const now = Date.parse("2026-11-05T09:07:00Z");
const job = (over: Partial<LoopJob> = {}): LoopJob => ({ id: "cron-aaaaaaaa", schedule: { kind: "every", ms: 15 * 60_000 }, stateful: true, prompt: "p", cwd: "/p", enabled: true, catchUp: true, createdAt: "2026-10-01T00:00:00Z", runCount: 40, skippedOverlap: 0, ...over });
/** The loop as the page lists it: its definition and a status with no run, or `run`. */
const shown = (j: LoopJob, run?: RunningMarker): ListedJob => ({ ...j, status: { runs: j.runCount, collapsed: 0, streak: 0, ...(run ? { run } : {}) } }) as unknown as ListedJob;
const signal = (over: Partial<LoopSignal> = {}): LoopSignal => ({ runs: 40, findings: 0, claimed: 0, dismissed: 0, dismissedWithReason: 0, quiet: 0, ...over });
const ctx = { now, maxPromptBytes: 8192, checkName: () => undefined, others: [] };

test("the thresholds are the ones docs/loops.md names", () => {
	assert.deepEqual([QUIET_SUGGEST_AFTER, PAUSE_FINDINGS, PAUSE_DISMISSED], [12, 5, 5]);
});

test("a quiet loop that runs more often than hourly is offered hourly; at 11 quiet runs, or already hourly, nothing", () => {
	assert.deepEqual(suggestTune(shown(job()), signal({ quiet: 12 }), now), { kind: "slower", key: "slower:cron-aaaaaaaa:every 15m", label: "Run hourly instead" });
	assert.equal(suggestTune(shown(job()), signal({ quiet: 11 }), now), undefined);
	assert.equal(suggestTune(shown(job({ schedule: { kind: "every", ms: 3_600_000 } })), signal({ quiet: 40 }), now), undefined, "quiet is not a fault");
	assert.equal(suggestTune(shown(job({ schedule: { kind: "cron", expr: "0 9 * * *" } })), signal({ quiet: 40 }), now), undefined);
	assert.equal(suggestTune(shown(job({ schedule: { kind: "cron", expr: "*/15 * * * *" } })), signal({ quiet: 12 }), now)?.key, "slower:cron-aaaaaaaa:*/15 * * * *");
});

test("a loop whose findings were all dismissed is offered Pause, which wins over hourly", () => {
	assert.equal(suggestTune(shown(job()), signal({ findings: 6, dismissed: 6, quiet: 20 }), now)?.kind, "pause");
	assert.equal(suggestTune(shown(job()), signal({ findings: 6, dismissed: 5, claimed: 1 }), now), undefined, "one claim and it is worth something");
	assert.equal(suggestTune(shown(job()), signal({ findings: 4, dismissed: 4 }), now), undefined);
	assert.equal(suggestTune(shown(job()), signal({ findings: 6, dismissed: 4 }), now), undefined);
});

test("no suggestion for a disabled, plain, one-shot or running loop, or one the person kept", () => {
	const quiet = signal({ quiet: 30 });
	assert.equal(suggestTune(shown(job({ enabled: false })), quiet, now), undefined);
	assert.equal(suggestTune(shown(job({ stateful: false })), quiet, now), undefined);
	assert.equal(suggestTune(shown(job({ schedule: { kind: "once", at: now + 60_000 } })), quiet, now), undefined);
	assert.equal(suggestTune(shown(job(), { runId: "run-x", pid: 1, host: "h", startedAt: "t" }), quiet, now), undefined);
	assert.equal(suggestTune(shown(job({ tuneKept: "slower:cron-aaaaaaaa:every 15m" })), quiet, now), undefined);
	// Kept under another schedule: the key changed with it, so the suggestion is new.
	assert.equal(suggestTune(shown(job({ tuneKept: "slower:cron-aaaaaaaa:every 10m" })), quiet, now)?.kind, "slower");
});

test("applying: hourly goes through applyJobEdit (the clock restarts at the edit); Pause turns the loop off", () => {
	const hourly = applyTune(job({ tuneKept: "old" }), undefined, suggestTune(shown(job()), signal({ quiet: 12 }), now)!, ctx);
	assert.equal(hourly.op, "set");
	assert.deepEqual(hourly.patch.schedule, { kind: "every", ms: 3_600_000 });
	assert.equal(Date.parse(hourly.slot!), now, "the clock restarts at the edit");
	assert.ok("tuneKept" in hourly.patch && hourly.patch.tuneKept === undefined);
	assert.deepEqual(hourly.changed, ["schedule changed from every 15m to every 1h"]);
	const cron = applyTune(job({ schedule: { kind: "cron", expr: "*/15 * * * *" } }), undefined, { kind: "slower", key: "k", label: "Run hourly instead" }, ctx);
	assert.deepEqual(cron.patch.schedule, { kind: "cron", expr: "0 * * * *" });
	const pause = applyTune(job(), undefined, { kind: "pause", key: "k", label: "Pause" }, ctx);
	assert.equal(pause.op, "disable");
	assert.equal(pause.patch.enabled, false);
	assert.deepEqual(pause.patch.disabled, { code: "person", why: "disabled by a person", at: stamp(now) }, "a Pause is a person's disable");
});

test("rowSignal: the four numbers a row shows", () => {
	assert.deepEqual(rowSignal(signal({ findings: 6, claimed: 0, dismissed: 6, quiet: 12 })), { findings30d: 6, claimed30d: 0, dismissed30d: 6, quietStreak: 12 });
});

test("scheduleAudit: a schedule change is a set row with both schedules, a pause a disable row, any other edit no row", () => {
	const before = job();
	const set = scheduleAudit(before, { ...before, schedule: { kind: "every", ms: 3_600_000 } }, { sourceLabel: "slash" });
	assert.deepEqual(set, { cwd: "/p", type: "cron_control_plane", state: "set", sourceLabel: "slash", eventLabel: "cron-aaaaaaaa", summary: "cron-aaaaaaaa: every 15m → every 1h", details: { before_schedule: "every 15m", after_schedule: "every 1h", before_enabled: true, after_enabled: true } });
	assert.equal(scheduleAudit(before, { ...before, model: "x/y", prompt: "q" }, { sourceLabel: "slash" }), undefined, "a --model or --prompt edit writes no set row");
	const pause = scheduleAudit(before, { ...before, enabled: false }, { sourceLabel: "page", suggestion: "pause:k" });
	assert.deepEqual([pause?.state, pause?.details?.suggestion, pause?.summary], ["disable", "pause:k", "cron-aaaaaaaa: paused"]);
	const resume = scheduleAudit({ ...before, enabled: false }, before, { sourceLabel: "page" });
	assert.deepEqual([resume?.state, resume?.summary], ["enable", "cron-aaaaaaaa: resumed"]);
});
