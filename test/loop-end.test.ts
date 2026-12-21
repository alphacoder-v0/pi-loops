// The end of a loop's run, held to what main does at the end of one: the slot runs once whatever the
// closing cannot read, the transcripts are pruned, and a crash is retried at once and parks quietly.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { loadConfig } from "../src/config.ts";
import { createHostRuntime } from "../src/host-runtime.ts";
import { RUNTIME_RIDERS } from "../src/ticker.ts";
import { loopLane, parseLane } from "../src/lane.ts";
import { plainJobRow, plainRunId } from "../src/engine.ts";
import { listedJobs } from "../src/job-status.ts";
import { runCardsHere, runCardFor, runCardLines } from "../src/run-card.ts";
import { cancelAutomation, queueOwner, RunQueueStore } from "../src/run-queue.ts";
import { tmp } from "./tmp.ts";

const USAGE = { input: 1, output: 1, cost: 0, turns: 1 };
const ID = "cron-0123456789abcdef0123456789abcdef";
const OK = { ok: true, exitCode: 0, timedOut: false, text: "<loop-state>seen</loop-state>done", usage: USAGE };
type Host = ReturnType<typeof createHostRuntime>;

function start(dir: string, runner: (req: any) => Promise<unknown>, logs: string[] = []): Host {
	return createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: runner as any, mcpTools: () => [], log: (line) => void logs.push(line) });
}
async function runRiders(host: Host, now: number, logs: string[] = []): Promise<void> {
	for (const name of RUNTIME_RIDERS) {
		try { await host.riders[name](now, { startedAt: 0, tickMs: 30_000 }); }
		catch (error) { logs.push(`tick: ${name} failed: ${(error as Error).message}`); }
	}
}
async function tick(host: Host, now: number, logs: string[] = []): Promise<void> {
	await runRiders(host, now, logs);
	await host.drain(2000);
}
const loop = (dir: string, t0: number, ms: number, extra: Record<string, unknown> = {}) => ({ id: ID, schedule: { kind: "every", ms }, stateful: true, prompt: "look", cwd: dir, enabled: true, catchUp: true, createdAt: new Date(t0 - ms - 30_000).toISOString(), runCount: 0, skippedOverlap: 0, ...extra });
/** The process running a claim has exited: its pid is one that has. */
function orphan(host: Host): void {
	const lane = loopLane(ID)!;
	const dead = spawnSync("true").pid!;
	const queueFile = path.join(host.stores.dir, "run-queue.json");
	const queue = JSON.parse(fs.readFileSync(queueFile, "utf8"));
	for (const item of queue.items) {
		if (item.state !== "running" || item.jobId !== ID) continue;
		item.claimedBy.pid = dead;
		item.leaseUntil = new Date(0).toISOString();
	}
	fs.writeFileSync(queueFile, JSON.stringify(queue));
	for (const row of host.stores.requests.list(lane)) if (row.run) host.stores.requests.update(lane, row.id, { run: { ...row.run, pid: dead } } as any);
}

test("a run log that cannot be read as a loop's run ends costs no slot and runs none twice: the next slots run, and a restart does not run the first again", async () => {
	const dir = tmp();
	const runsFile = path.join(dir, "runs.jsonl");
	const calls: string[] = [];
	const logs: string[] = [];
	let host: Host;
	const runner = async (req: any) => {
		calls.push(req.runId);
		if (calls.length === 1) {
			host.stores.jobs.appendRun({ runId: "run-other", jobId: "goal", stateful: false, cwd: dir, pid: process.pid, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), ok: true, findings: 0, droppedFindings: 0, stateUpdated: false } as any);
			fs.chmodSync(runsFile, 0o000);
		}
		return OK;
	};
	host = start(dir, runner, logs);
	const t0 = Date.now();
	await host.stores.jobs.add(loop(dir, t0, 60_000) as any);
	try {
		await tick(host, t0, logs);
		assert.equal(calls.length, 1);
		fs.chmodSync(runsFile, 0o644);
		for (let minute = 1; minute <= 5; minute++) await tick(host, t0 + minute * 60_000, logs);
		assert.equal(calls.length, 6, "one run for each of the next five slots");
	} finally { fs.chmodSync(runsFile, 0o644); await host.stop(); }
	orphan(host);
	const again = start(dir, runner, logs);
	try {
		await tick(again, t0 + 6 * 60_000 - 10_000, logs);
		assert.equal(calls.filter((id) => id === calls[0]).length, 1, "the first slot's prompt is sent once");
	} finally { await again.stop(); }
});

test("a loop keeps its 20 newest transcripts, as docs/configuration.md says and main prunes them", async () => {
	const dir = tmp();
	let n = 0;
	const host = start(dir, async (req: any) => {
		fs.mkdirSync(req.sessionDir, { recursive: true });
		const file = path.join(req.sessionDir, `${String(++n).padStart(3, "0")}.jsonl`);
		fs.writeFileSync(file, "{}\n");
		fs.utimesSync(file, n, n);
		return { ...OK, sessionFile: file };
	});
	const t0 = Date.now();
	await host.stores.jobs.add(loop(dir, t0, 60_000) as any);
	try {
		for (let minute = 0; minute < 25; minute++) await tick(host, t0 + minute * 60_000);
		assert.equal(n, 25);
		assert.equal(fs.readdirSync(host.stores.jobs.sessionDirFor(ID)).filter((f) => f.endsWith(".jsonl")).length, 20);
	} finally { await host.stop(); }
});

test("a loop's run that its process took down runs again at the next tick, with no wait, and the slot that came due beside it counts no skipped overlap", async () => {
	const dir = tmp();
	const calls: string[] = [];
	let hold: (() => void) | undefined;
	const runner = async (req: any) => { calls.push(req.runId); if (calls.length === 1) await new Promise<void>((resolve) => { hold = resolve; }); return OK; };
	const first = start(dir, runner);
	const t0 = Date.now();
	await first.stores.jobs.add(loop(dir, t0, 600_000) as any);
	await runRiders(first, t0);
	assert.equal(calls.length, 1);
	orphan(first);
	const second = start(dir, runner);
	try {
		await tick(second, t0 + 600_000);
		await tick(second, t0 + 630_000);
		assert.equal(calls.length, 2, "the interrupted slot runs again at once");
		const attempts = new RunQueueStore(dir).list({ jobId: ID });
		assert.deepEqual(attempts.map((item) => [item.state, item.attempt]), [["completed", 2]]);
		assert.equal(second.stores.jobs.load().find((j) => j.id === ID)?.skippedOverlap ?? 0, 0);
	} finally { hold?.(); await second.stop(); }
});

test("cancelling a recovered loop survives recent history pruning and leaves the next tick alone", async () => {
	const dir = tmp();
	const now = Date.now();
	let release: (() => void) | undefined;
	const first = start(dir, () => new Promise((resolve) => { release = () => resolve(OK); }));
	const calls: string[] = [];
	const second = start(dir, async (req) => { calls.push(req.runId); return OK; });
	try {
		await first.stores.jobs.add(loop(dir, now, 600_000) as any);
		await runRiders(first, now);
		orphan(first);
		const queue = new RunQueueStore(dir);
		const [old] = queue.recoverExpired();
		assert.equal(cancelAutomation(queue, second.stores.requests, old.id), true);
		// An interrupted claim still has to be closed. Forgetting this cancellation now would revive it.
		for (let i = 0; i < 201; i++) {
			const id = "other-" + i;
			queue.enqueue({ id, kind: "manual", label: "other" });
			queue.cancelQueued(id, Date.now() + i + 1);
		}
		assert.ok(queue.isCancelled(old.id));
		await tick(second, now + 1000);
		await tick(second, now + 2000);
		assert.deepEqual(second.stores.requests.list(loopLane(ID)!), []);
		assert.deepEqual(calls, []);
		await tick(second, now + 600_000);
		assert.equal(calls.length, 1);
		assert.notEqual(calls[0], old.id);
	} finally { release?.(); await first.stop(); await second.stop(); }
});

test("a loop parked after its third interrupted run files nothing in the inbox, and says so in the log, as main", async () => {
	const dir = tmp();
	const logs: string[] = [];
	const host = start(dir, async () => OK, logs);
	const t0 = Date.now();
	const job = loop(dir, t0, 3_600_000, { createdAt: new Date(t0 - 600_000).toISOString(), lastDueAt: new Date(t0 - 300_000).toISOString() }) as any;
	await host.stores.jobs.add(job);
	const lane = loopLane(ID)!;
	const slot = new Date(t0 - 300_000).toISOString();
	const base = plainJobRow(job, plainRunId(ID, slot), `cron:${ID}`, "", { pid: process.pid, instance: "x", version: "0" } as any, t0 - 300_000);
	host.stores.requests.appendIfAbsent({ ...base, lane, attempts: 2, payload: { ...base.payload!, slot } } as any);
	host.stores.requests.update(lane, base.id, { run: { id: base.id, pid: spawnSync("true").pid!, started_at: new Date(t0 - 200_000).toISOString() } } as any);
	try {
		await tick(host, t0);
		assert.equal(host.stores.jobs.load().find((j) => j.id === ID)?.enabled, false, "parked");
		assert.deepEqual(host.stores.inbox.list(), []);
		assert.ok(logs.some((line) => line.includes("parked after 3 interrupted runs")), logs.join("\n"));
	} finally { await host.stop(); }
});

test("a loop's run has its job's time limit, not one that a row in its lane names: a row can be written by hand", async () => {
	const dir = tmp();
	const limits: number[] = [];
	const host = start(dir, async (req: any) => (limits.push(req.timeoutMs), OK));
	const t0 = Date.now();
	const job = loop(dir, t0, 3_600_000, { timeoutMs: 60_000, createdAt: new Date(t0 - 600_000).toISOString(), lastDueAt: new Date(t0 - 300_000).toISOString() }) as any;
	await host.stores.jobs.add(job);
	const slot = new Date(t0 - 300_000).toISOString();
	const base = plainJobRow(job, plainRunId(ID, slot), `cron:${ID}`, "", { pid: process.pid, instance: "x", version: "0" } as any, t0 - 300_000);
	host.stores.requests.appendIfAbsent({ ...base, lane: loopLane(ID)!, payload: { ...base.payload!, slot, timeout_ms: 86_400_000 } } as any);
	try {
		await tick(host, t0);
		assert.deepEqual(limits, [60_000]);
	} finally { await host.stop(); }
});

test("[waiting-written] By default one loop runs and the other shows why it waits until it starts", async () => {
	const dir = tmp();
	const calls: string[] = [];
	let release: (() => void) | undefined;
	const host = start(dir, async (req) => {
		calls.push(req.jobId);
		if (calls.length === 1) await new Promise<void>((resolve) => { release = resolve; });
		return OK;
	});
	const t0 = Date.now();
	const other = "cron-fedcba9876543210fedcba9876543210";
	await host.stores.jobs.add(loop(dir, t0, 600_000) as any);
	await host.stores.jobs.add({ ...loop(dir, t0, 600_000), id: other } as any);
	try {
		await runRiders(host, t0);
		const rows = [loopLane(ID)!, loopLane(other)!].flatMap((lane) => host.stores.requests.list(lane));
		const waiting = rows.filter((row) => !row.run);
		assert.equal(host.runQueue().limit, 1);
		assert.equal(host.runQueue().queued, 1);
		assert.equal(calls.length, 1);
		assert.equal(rows.filter((row) => row.run).length, 1, "one runs");
		assert.deepEqual(waiting.map((row) => row.waiting), ["deferred: 1 sub-agent(s) already in flight (max 1)"]);
		release?.();
		await host.drain(2000);
		await tick(host, t0 + 1000);
		assert.deepEqual(calls.sort(), [ID, other].sort());
		const after = [loopLane(ID)!, loopLane(other)!].flatMap((lane) => host.stores.requests.list(lane));
		assert.deepEqual(after.filter((row) => !row.run).map((row) => row.waiting), [], "the second started, and no row waits");
	} finally { release?.(); await host.stop(); }
});

test("[waiting-backoff] A row in its failure's backoff is not 'deferred' by the slots: main's backoff came first and kept the failure as the reason", async () => {
	const dir = tmp();
	fs.writeFileSync(path.join(dir, "config.toml"), "[cron]\nmax_concurrent_runs = 1\n");
	let release: (() => void) | undefined;
	const host = start(dir, async () => { await new Promise<void>((resolve) => { release = resolve; }); return OK; });
	const t0 = Date.now();
	const other = "cron-fedcba9876543210fedcba9876543210";
	await host.stores.jobs.add(loop(dir, t0, 600_000) as any);
	await host.stores.jobs.add({ ...loop(dir, t0, 600_000), id: other } as any);
	try {
		await runRiders(host, t0);
		const lanes = [loopLane(ID)!, loopLane(other)!];
		const waiting = lanes.flatMap((lane) => host.stores.requests.list(lane).filter((row) => !row.run).map((row) => ({ lane, row })))[0];
		assert.equal(waiting?.row.waiting, "deferred: 1 sub-agent(s) already in flight (max 1)");
		host.stores.requests.update(waiting.lane, waiting.row.id, { not_before: new Date(t0 + 3_600_000).toISOString() });
		await runRiders(host, t0 + 1000);
		assert.equal(host.stores.requests.list(waiting.lane).find((row) => row.id === waiting.row.id)?.waiting, undefined);
	} finally { release?.(); await host.stop(); }
});

test("Run keeps a waiting interval tick under the legacy concurrency setting", async () => {
	const dir = tmp();
	fs.writeFileSync(path.join(dir, "config.toml"), "[cron]\nmax_concurrent_runs = 1\n");
	const calls: string[] = [];
	let release: (() => void) | undefined;
	const host = start(dir, async (req: any) => { calls.push(req.runId); if (calls.length === 1) await new Promise<void>((resolve) => { release = resolve; }); return OK; });
	const t0 = Date.now();
	const holder = "cron-fedcba9876543210fedcba9876543210";
	await host.stores.jobs.add({ ...loop(dir, t0, 600_000), id: holder } as any);
	try {
		await runRiders(host, t0);
		await host.stores.jobs.add(loop(dir, t0, 600_000) as any);
		await runRiders(host, t0 + 1000);
		assert.equal(host.stores.requests.list(loopLane(ID)!).filter((row) => !row.run)[0]?.waiting, "deferred: 1 sub-agent(s) already in flight (max 1)");
		const waiting = host.runQueue().items[1];
		assert.equal(await host.loops.runNow(ID), true);
		assert.deepEqual(host.runQueue().items[1], waiting);
		assert.equal(calls.length, 1, "the manual run waits for the shared automation queue");
		assert.equal(host.runQueue().queued, 1, "the manual run is visible as queued automation");
		release?.();
		await host.drain(2000);
		await tick(host, t0 + 2000);
		await tick(host, t0 + 3000);
		assert.equal(calls.length, 2, "the holder once, this loop once by /cron run");
		assert.deepEqual(host.stores.requests.list(loopLane(ID)!), [], "no row of this loop waits");
		assert.equal(host.runQueue().queued, 0, "the original queue item finished");
		assert.equal(listedJobs(host.stores).find((job) => job.id === ID)?.status.error, undefined);
	} finally { release?.(); await host.stop(); }
});

async function waitingLoop(schedule: object) {
	const dir = tmp();
	fs.writeFileSync(path.join(dir, "config.toml"), "[queue]\nmax_active_runs = 1\n");
	const queue = new RunQueueStore(dir);
	const owner = queueOwner("host-busy");
	queue.enqueue({ id: "occupied", label: "main-watch", kind: "cron" });
	assert.ok(queue.claimNext(owner, 1));
	const calls: string[] = [];
	const host = start(dir, async (req) => { calls.push(req.runId); return OK; });
	const t0 = Date.now();
	await host.stores.jobs.add(loop(dir, t0, 600_000, { schedule }) as any);
	const click = (sessionId = "asking") => host.loops.runNow(ID, { sessionId });
	const release = () => queue.complete("occupied", owner);
	return { host, queue, calls, t0, click, release };
}

const every = { kind: "every", ms: 600_000 };
for (const schedule of [every, { kind: "cron", expr: "*/10 * * * *" }, { kind: "once", at: Date.now() - 1_000 }]) {
	test(`Run twice joins the waiting ${schedule.kind} check with one card per asking chat`, async () => {
		const { host, calls, t0, click, release } = await waitingLoop(schedule);
		try {
			await runRiders(host, t0);
			const waiting = host.runQueue().items[1];
			assert.equal(waiting?.kind, "cron");
			const before = host.stores.requests.list(loopLane(ID)!)[0];
			assert.deepEqual(await Promise.all([click(), click(), click("other"), click("other")]), [true, true, true, true]);
			assert.deepEqual(host.runQueue().items.slice(1), [waiting]);
			const payload = { ...before.payload, requested_by: "asking", also_requested_by: ["other"] };
			assert.deepEqual(host.stores.requests.list(loopLane(ID)!), [{ ...before, payload }]);
			release();
			await tick(host, t0);
			await tick(host, t0);
			assert.deepEqual(calls, [waiting.runId]);
			const records = host.stores.jobs.listRuns(ID);
			assert.equal(records.length, 1);
			assert.equal(runCardFor(records[0]), "card");
			assert.match(runCardLines(records[0]).join(" "), /done/);
			for (const sessionId of ["asking", "other", "unrelated"]) {
				const cards = runCardsHere(records, { sessionId, inProject: () => true });
				assert.equal(cards.length, sessionId === "unrelated" ? 0 : 1);
			}
		} finally { await host.stop(); }
	});
}

test("a due tick joins an earlier manual wait", async () => {
	const { host, calls, t0, click, release } = await waitingLoop(every);
	try {
		await click();
		const waiting = host.runQueue().items[1];
		assert.equal(waiting.kind, "manual");
		await runRiders(host, t0);
		assert.deepEqual(host.stores.requests.list(loopLane(ID)!).map((row) => row.id), [waiting.runId]);
		release();
		await tick(host, t0);
		assert.deepEqual(calls, [waiting.runId]);
	} finally { await host.stop(); }
});

test("cancelling the joined wait removes every click and preserves the next run", async () => {
	const { host, queue, calls, t0, click, release } = await waitingLoop(every);
	try {
		await runRiders(host, t0);
		const waiting = host.runQueue().items[1];
		await click();
		await click();
		assert.ok(cancelAutomation(queue, host.stores.requests, waiting.runId));
		release();
		await tick(host, t0);
		assert.deepEqual(calls, []);
		await tick(host, t0 + 600_000);
		assert.equal(calls.length, 1);
		assert.notEqual(calls[0], waiting.runId);
		assert.equal(host.stores.jobs.listRuns(ID)[0].requestedBy, undefined);
	} finally { await host.stop(); }
});

async function busyLoop(config: string, firstResult = OK) {
	const dir = tmp();
	fs.writeFileSync(path.join(dir, "config.toml"), config);
	const t0 = Date.now();
	let calls = 0;
	let release!: () => void;
	const first = new Promise<void>((resolve) => { release = resolve; });
	const host = start(dir, async () => {
		if (++calls > 1) return OK;
		await first;
		return firstResult;
	});
	await host.stores.jobs.add(loop(dir, t0, 600_000) as any);
	return { host, t0, release, count: () => calls };
}

test("[queue] retains one follow-up across repeated ticks and starts it when the first run ends", async () => {
	const { host, t0, release, count } = await busyLoop("[queue]\nmax_active_runs = 2\n");
	try {
		for (const offset of [0, 600_000, 1_200_000, 1_200_000]) await runRiders(host, t0 + offset);
		const queue = host.runQueue();
		assert.deepEqual([queue.active, queue.queued, queue.limit], [1, 1, 2]);
		assert.equal(queue.items[1].collapsedCount, 1);
		assert.equal(await host.loops.runNow(ID, { sessionId: "follow-up" }), true);
		assert.deepEqual(host.runQueue().items[1], queue.items[1]);
		assert.equal(count(), 1);
		assert.equal(host.stores.clock.read().jobs[ID].collapsed ?? 0, 0);
		release();
		const deadline = Date.now() + 3000;
		while (count() < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
		await host.drain(2000);
		assert.equal(count(), 2, "the queue wakes without another clock tick");
		assert.deepEqual(host.runQueue().items, []);
		assert.deepEqual(host.stores.requests.list(loopLane(ID)!), []);
	} finally { release(); await host.stop(); }
});

test("[queue] cancelling a follow-up leaves the running loop and its next schedule intact", async () => {
	const { host, t0, release, count } = await busyLoop("[queue]\nmax_active_runs = 1\n");
	try {
		await runRiders(host, t0);
		await runRiders(host, t0 + 600_000);
		const queue = new RunQueueStore(host.stores.dir);
		const waiting = host.runQueue().items.find((row) => row.state === "queued");
		assert.ok(waiting);
		assert.equal(cancelAutomation(queue, host.stores.requests, waiting.runId), true);
		await runRiders(host, t0 + 600_000);
		assert.deepEqual([host.runQueue().active, host.runQueue().queued], [1, 0]);
		release();
		await host.drain(2000);
		assert.equal(count(), 1);
		await tick(host, t0 + 1_200_000);
		assert.equal(count(), 2);
	} finally { release(); await host.stop(); }
});

test("a queued repeat observes a failure pause that began after it joined the queue", async () => {
	const failed = { ...OK, ok: false, exitCode: 1, text: "", error: "unavailable" };
	const { host, t0, release, count } = await busyLoop("[queue]\nmax_active_runs = 1\n", failed);
	for (const i of [2, 1]) {
		const at = new Date(t0 - i * 60_000).toISOString();
		host.stores.jobs.appendRun({
			runId: `failed-${i}`, jobId: ID, stateful: true, cwd: host.stores.dir, pid: 1,
			startedAt: at, finishedAt: at, ok: false, error: failed.error,
			findings: 0, droppedFindings: 0, stateUpdated: false,
		});
	}
	try {
		await runRiders(host, t0);
		await runRiders(host, t0 + 600_000);
		release();
		await host.drain(2000);
		await host.loops.drainAll(Date.now());
		assert.equal(host.stores.history().get(ID)?.streak, 3);
		assert.equal(count(), 1);
		assert.equal(host.runQueue().queued, 1);
		await host.loops.drainAll(Date.now() + 61_000);
		await host.drain(2000);
		assert.equal(count(), 2);
	} finally { release(); await host.stop(); }
});

test("the legacy concurrency setting alone still skips and counts overlapping ticks", async () => {
	const { host, t0, release, count } = await busyLoop("[cron]\nmax_concurrent_runs = 2\n");
	try {
		await runRiders(host, t0);
		await runRiders(host, t0 + 600_000);
		assert.equal(host.stores.clock.read().jobs[ID].collapsed, 1);
		assert.equal(host.runQueue().queued, 0);
		release();
		await host.drain(2000);
		assert.equal(count(), 1);
	} finally { release(); await host.stop(); }
});

test("[overlap-at-drain] A scheduled row that waits beside a run of the same loop that started before the drain is a skipped overlap, as main's tick skipped it: counted on the running row and spent", async () => {
	const dir = tmp();
	const host = start(dir, async () => OK);
	const t0 = Date.now();
	const job = loop(dir, t0, 600_000, { schedule: { kind: "cron", expr: "*/10 * * * *" } }) as any;
	await host.stores.jobs.add(job);
	const lane = loopLane(ID)!;
	const slot = new Date(t0 - 120_000).toISOString();
	const waiting = plainJobRow(job, plainRunId(ID, slot), `cron:${ID}`, "", { pid: process.pid, instance: "x", version: "0" } as any, t0 - 120_000);
	host.stores.requests.appendIfAbsent({ ...waiting, lane, payload: { ...waiting.payload!, slot } } as any);
	const asked = plainJobRow(job, "run-asked", `cron-run:${ID}`, "", { pid: process.pid, instance: "x", version: "0" } as any, t0 - 60_000);
	host.stores.requests.appendIfAbsent({ ...asked, lane } as any);
	host.stores.requests.update(lane, "run-asked", { run: { id: "run-asked", pid: process.pid, started_at: new Date(t0 - 60_000).toISOString() } } as any);
	try {
		await host.loops.drain(parseLane(lane) as any, t0);
		const rows = host.stores.requests.list(lane) as any[];
		assert.deepEqual(rows.map((row) => [row.id, row.collapsed_slot, row.skipped]), [["run-asked", slot, 1]]);
		assert.equal(host.stores.clock.read().jobs[ID]?.collapsed, 1, "one skipped overlap on the loop's cursor");
		assert.equal(listedJobs(host.stores, () => true).find((j) => j.id === ID)?.status.error, "skipped: previous run still active");
	} finally { await host.stop(); }
});

test("[overlap-not-disabled] A disabled loop's waiting row is no overlap: main passed over a disabled job before its overlap check, so the slot stays owed", async () => {
	const dir = tmp();
	const host = start(dir, async () => OK);
	const t0 = Date.now();
	const job = loop(dir, t0, 600_000, { schedule: { kind: "cron", expr: "*/10 * * * *" }, enabled: false }) as any;
	await host.stores.jobs.add(job);
	const lane = loopLane(ID)!;
	const slot = new Date(t0 - 120_000).toISOString();
	const waiting = plainJobRow(job, plainRunId(ID, slot), `cron:${ID}`, "", { pid: process.pid, instance: "x", version: "0" } as any, t0 - 120_000);
	host.stores.requests.appendIfAbsent({ ...waiting, lane, payload: { ...waiting.payload!, slot } } as any);
	const asked = plainJobRow(job, "run-asked", `cron-run:${ID}`, "", { pid: process.pid, instance: "x", version: "0" } as any, t0 - 60_000);
	host.stores.requests.appendIfAbsent({ ...asked, lane } as any);
	host.stores.requests.update(lane, "run-asked", { run: { id: "run-asked", pid: process.pid, started_at: new Date(t0 - 60_000).toISOString() } } as any);
	try {
		await host.loops.drain(parseLane(lane) as any, t0);
		assert.deepEqual(host.stores.requests.list(lane).map((row) => row.id).sort(), [waiting.id, "run-asked"].sort());
		assert.equal(host.stores.jobs.load().find((j) => j.id === ID)?.skippedOverlap, 0);
	} finally { await host.stop(); }
});

test("[loop-checker] a loop with verify has its findings checked: what the checker drops does not reach the inbox, and the record says what it did", async () => {
	const dir = tmp();
	fs.writeFileSync(path.join(dir, "config.toml"), "[queue]\nmax_active_runs = 1\n");
	const kinds: string[] = [];
	const admissions: string[] = [];
	const host = start(dir, async (req: any) => {
		kinds.push(req.kind);
		const queue = host.runQueue();
		assert.deepEqual([queue.active, queue.queued, queue.limit, queue.items[0].kind], [1, 0, 1, "maker"]);
		admissions.push(queue.items[0].runId);
		if (req.kind === "checker") return { ...OK, text: '<verdict n="1">keep — real</verdict><verdict n="2">drop — stale</verdict>' };
		return { ...OK, text: "<loop-state>seen</loop-state><inbox>the build is red</inbox><inbox>an old warning</inbox>" };
	});
	const t0 = Date.now();
	await host.stores.jobs.add(loop(dir, t0, 600_000, { verify: true }) as any);
	try {
		await tick(host, t0);
		assert.deepEqual(kinds, ["loop", "checker"]);
		assert.equal(admissions[0], admissions[1]);
		assert.deepEqual(host.stores.inbox.list().map((entry) => entry.text), ["the build is red"]);
		const record = host.stores.jobs.listRuns(ID)[0];
		assert.ok(record.checker, "the record carries the checker's part");
		assert.equal(record.checker!.dropped?.length, 1);
	} finally { await host.stop(); }
});

test("[loop-record-fields] a run's record keeps its summary, and the conversation a person asked for it from", async () => {
	const dir = tmp();
	const host = start(dir, async () => ({ ...OK, text: "<loop-state>seen</loop-state><inbox>the build is red</inbox>" }));
	const t0 = Date.now();
	await host.stores.jobs.add(loop(dir, t0, 3_600_000, { createdAt: new Date(t0 - 60_000).toISOString() }) as any);
	try {
		assert.equal(await host.loops.runNow(ID, { sessionId: "s-asking" } as any), true);
		await host.drain(2000);
		const record = host.stores.jobs.listRuns(ID)[0];
		assert.deepEqual([record.summary, record.requestedBy?.sessionId], ["the build is red", "s-asking"]);
	} finally { await host.stop(); }
});

test("[budget-holds-loop] a spent daily budget holds a loop's due slot back: no run, and the lists say why", async () => {
	const dir = tmp();
	fs.writeFileSync(path.join(dir, "config.toml"), "[limits]\ndaily_budget_usd = 0.01\n");
	const calls: string[] = [];
	const host = start(dir, async (req: any) => (calls.push(req.runId), OK));
	const t0 = Date.now();
	host.stores.jobs.appendRun({ runId: "run-spent", jobId: "cron-other", stateful: true, cwd: dir, pid: 1, startedAt: new Date(t0 - 1000).toISOString(), finishedAt: new Date(t0 - 500).toISOString(), ok: true, findings: 0, droppedFindings: 0, stateUpdated: true, usage: { input: 1, output: 1, cost: 0.02, turns: 1 } });
	await host.stores.jobs.add(loop(dir, t0, 600_000) as any);
	try {
		await tick(host, t0);
		assert.deepEqual(calls, []);
		assert.equal(host.stores.requests.list(loopLane(ID)!).filter((row) => row.run).length, 0, "no row of it is running");
		assert.match(listedJobs(host.stores).find((j) => j.id === ID)?.status.error ?? "", /^paused: today's automation has cost \$0\.02 of the \$0\.01 budget/);
	} finally { await host.stop(); }
});

test("[dead-session-sweep] a plain job whose conversation is gone is disabled with the words /cron gc looks for", async () => {
	const dir = tmp();
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: "" }), runner: (async () => OK) as any, mcpTools: () => [], log: () => undefined, sessionExists: (id) => id !== "gone-session" });
	const t0 = Date.now();
	await host.stores.jobs.add({ ...loop(dir, t0, 600_000), id: "cron-plain", stateful: false, sessionId: "gone-session" } as any);
	try {
		await host.riders["dead-sessions"](t0, { startedAt: 0, tickMs: 30_000 });
		const job = host.stores.jobs.load().find((j) => j.id === "cron-plain")!;
		assert.equal(job.enabled, false);
		assert.equal(job.disabled?.code, "session-gone");
		assert.match(job.disabled?.why ?? "", /^disabled: session .* no longer exists \(\/cron gc removes it\)$/);
	} finally { await host.stop(); }
});

test("a loop interrupted without a person asking to stop remains owed on the next tick", async () => {
	const dir = tmp();
	const calls: string[] = [];
	const host = start(dir, async (req: any) => {
		calls.push(req.runId);
		return calls.length === 1
			? { ...OK, ok: false, exitCode: 1, text: "", stopReason: "aborted", errorMessage: "aborted" }
			: OK;
	});
	try {
		const now = Date.now();
		await host.stores.jobs.add(loop(dir, now, 600_000) as any);
		await tick(host, now);
		assert.equal(host.stores.requests.list(loopLane(ID)!).length, 1);
		await tick(host, now + 30_000);
		assert.equal(calls.length, 2);
		assert.equal(calls[1], calls[0]);
		assert.equal(host.stores.requests.list(loopLane(ID)!).length, 0);
		assert.equal(host.runQueue().items.length, 0);
	} finally { await host.stop(); }
});
