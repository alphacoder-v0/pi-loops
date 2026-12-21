import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmp } from "./tmp.ts";
import { type ProcessProbe } from "../src/lease.ts";
import { clockStore, slotDue } from "../src/clock.ts";
import { plainRunId } from "../src/engine.ts";
import { RequestStore } from "../src/requests.ts";
import { RunQueueStore, cancelAutomation, finishCancellations, type QueueOwner } from "../src/run-queue.ts";
import { SubagentSlots } from "../src/slots.ts";

const owner = (pid: number, instance: string): QueueOwner => ({ pid, instance, procStart: `${pid}-start` });

function probe(alive: ReadonlySet<number>): ProcessProbe {
	return {
		alive: (pid) => alive.has(pid),
		startTime: (pid) => `${pid}-start`,
		bootedAt: () => 0,
	};
}

function input(id: string, over: Record<string, unknown> = {}) {
	return { id, kind: "cron" as const, label: id, sourceId: id, ...over };
}

test("run queue persists an intent without copying its prompt and is idempotent by id", () => {
	const dir = tmp("pi-loops-run-queue-");
	const queue = new RunQueueStore(dir);
	const first = queue.enqueue(input("run-a", { coalesceKey: "cron:job-a" }), 1_000);
	const duplicate = queue.enqueue(input("run-a", { label: "changed" }), 2_000);
	assert.equal(first.id, duplicate.id);
	assert.equal(duplicate.label, "run-a");
	assert.equal("prompt" in duplicate, false);
	assert.deepEqual(queue.list().map((item) => item.id), ["run-a"]);
	assert.ok(fs.existsSync(path.join(dir, "run-queue.json")));
});

test("queued items with one coalesce key collapse while a running item keeps one follow-up", () => {
	const queue = new RunQueueStore(tmp("pi-loops-run-queue-collapse-"));
	queue.enqueue(input("run-a", { coalesceKey: "cron:job-a" }), 1_000);
	queue.enqueue(input("run-b", { coalesceKey: "cron:job-a", scheduledAt: "2026-01-01T00:01:00.000Z" }), 2_000);
	queue.enqueue(input("run-b", { coalesceKey: "cron:job-a" }), 2_001);
	const waiting = queue.list()[0];
	assert.equal(waiting.id, "run-a");
	assert.equal(waiting.collapsedCount, 1);
	assert.equal(waiting.scheduledAt, "2026-01-01T00:01:00.000Z");

	queue.claimNext(owner(10, "a"), 1, 3_000);
	queue.enqueue(input("run-c", { coalesceKey: "cron:job-a" }), 4_000);
	queue.enqueue(input("run-d", { coalesceKey: "cron:job-a" }), 5_000);
	const items = queue.list().sort((a, b) => a.id.localeCompare(b.id));
	assert.deepEqual(items.map((item) => [item.id, item.state, item.collapsedCount]), [
		["run-a", "running", 1],
		["run-c", "queued", 1],
	]);
});

test("claim is FIFO within priority and enforces the shared active limit", () => {
	const dir = tmp("pi-loops-run-queue-fifo-");
	const a = new RunQueueStore(dir);
	const b = new RunQueueStore(dir);
	a.enqueue(input("low", { priority: 0 }), 1_000);
	a.enqueue(input("high", { priority: 1 }), 2_000);
	a.enqueue(input("same-time", { priority: 1 }), 2_001);
	const first = a.claimNext(owner(10, "a"), 1, 3_000);
	assert.equal(first?.id, "high");
	assert.equal(b.claimNext(owner(11, "b"), 1, 3_001), undefined);
	assert.equal(a.summary(1).active, 1);
	assert.equal(a.complete("high", owner(10, "a"), 4_000), true);
	const second = b.claimNext(owner(11, "b"), 1, 5_000);
	assert.equal(second?.id, "same-time");
});

test("a waiting repeat cannot run alongside its job or block another job", () => {
	const dir = tmp("pi-loops-queue-overlap-");
	const queue = new RunQueueStore(dir);
	const other = new RunQueueStore(dir);
	queue.enqueue(input("first", { jobId: "job-a", kind: "manual" }), 1_000);
	queue.claimNext(owner(10, "a"), 2, 2_000);
	queue.enqueue(input("repeat", { jobId: "job-a" }), 3_000);
	queue.enqueue(input("unrelated", { jobId: "job-b" }), 3_001);
	assert.equal(other.claim("repeat", owner(11, "b"), 2, 4_000), undefined);
	assert.equal(other.claimNext(owner(11, "b"), 2, 4_000)?.id, "unrelated");
	assert.equal(queue.complete("first", owner(10, "a"), 5_000), true);
	assert.equal(other.claimNext(owner(11, "b"), 2, 5_000)?.id, "repeat");
});

test("a producer reads the current limit while holding the claim lock", () => {
	const queue = new RunQueueStore(tmp("pi-loops-queue-limit-"));
	queue.enqueue(input("busy"));
	queue.claimNext(owner(10, "a"), 3);
	const slots = new SubagentSlots(() => fs.existsSync(queue.lock) ? 1 : 3, {
		queue, owner: owner(11, "b"),
	});
	assert.equal(slots.acquire(input("later")), undefined);
	assert.equal(queue.summary(1).queued, 1);
});

test("owner mismatch cannot mutate a live claim", () => {
	const queue = new RunQueueStore(tmp("pi-loops-run-queue-owner-"));
	queue.enqueue(input("run-a"), 1_000);
	queue.claimNext(owner(10, "a"), 1, 2_000);
	assert.equal(queue.heartbeat("run-a", owner(10, "b"), 3_000), false);
	assert.equal(queue.complete("run-a", owner(10, "b"), 3_000), false);
	assert.equal(queue.attachRun("run-a", owner(10, "a"), "actual-run"), true);
	assert.equal(queue.list()[0].runId, "actual-run");
});

test("a request retried after a terminal queue outcome gets a fresh admission item", () => {
	const queue = new RunQueueStore(tmp("pi-loops-run-queue-retry-"));
	const first = queue.enqueue(input("retry-me"), 1_000);
	queue.claim(first.id, owner(10, "a"), 1, 2_000);
	assert.equal(queue.complete(first.id, owner(10, "a"), 3_000), true);
	const retry = queue.enqueue(input("retry-me"), 4_000);
	assert.notEqual(retry.id, first.id);
	assert.equal(retry.sourceId, first.sourceId);
	assert.equal(retry.state, "queued");
});

test("cancel removes queued work and marks a running item for the existing stop protocol", () => {
	const queue = new RunQueueStore(tmp("pi-loops-run-queue-cancel-"));
	queue.enqueue(input("running"), 1_000);
	queue.enqueue(input("queued"), 1_001);
	queue.claim("running", owner(10, "a"), 1, 2_000);
	assert.equal(queue.cancel("queued", 3_000)?.state, "cancelled");
	const requested = queue.cancel("running", 3_001);
	assert.equal(requested?.state, "running");
	assert.equal(requested?.cancelRequested, true);
	assert.equal(queue.cancelRunning("running", owner(10, "a"), 3_002), true);
	assert.deepEqual(queue.list({ state: "cancelled" }).map((item) => item.id), ["running", "queued"]);
	const failed = queue.enqueue(input("failed"), 3_003);
	queue.claim(failed.id, owner(10, "a"), 1, 3_004);
	assert.equal(queue.fail(failed.id, owner(10, "a"), "model stopped", 3_005), true);
	assert.equal(queue.list({ state: "failed" })[0]?.error, "model stopped");
});

test("a cancelled request id stays cancelled when its producer retries", () => {
	const dir = tmp("pi-loops-run-queue-cancel-retry-");
	const queue = new RunQueueStore(dir, { owner: owner(10, "a") });
	const slots = new SubagentSlots(1, { queue, owner: owner(10, "a") });
	const active = slots.acquire(input("active"));
	assert.ok(active);
	assert.equal(slots.acquire(input("cancel-me")), undefined);
	assert.equal(queue.cancel("cancel-me")?.state, "cancelled");
	active.finish();
	assert.equal(slots.acquire(input("cancel-me")), undefined);
	assert.deepEqual(queue.list({ state: "running" }).map((item) => item.id), []);
});

test("a closed request can settle a queue item claimed by an exited process", () => {
	const live = new Set([10]);
	const queue = new RunQueueStore(tmp("pi-loops-run-queue-settle-external-"), { probe: probe(live) });
	queue.enqueue(input("row-1"));
	queue.claim("row-1", owner(10, "a"), 1);
	assert.equal(queue.settleExternal("row-1"), false);
	assert.equal(queue.cancelQueued("row-1"), undefined);
	assert.equal(queue.list()[0].cancelRequested, undefined);
	live.clear();
	assert.equal(queue.settleExternal("row-1"), true);
	assert.equal(queue.list({ state: "running" }).length, 0);
	assert.equal(queue.list({ state: "completed" })[0]?.id, "row-1");
});

test("a queue-backed slot wakes its producer after a waiting item becomes runnable", async () => {
	const dir = tmp("pi-loops-run-queue-wake-");
	const queueOwner = owner(10, "a");
	const queue = new RunQueueStore(dir, { owner: queueOwner });
	let wakes = 0;
	const slots = new SubagentSlots(1, { queue, owner: queueOwner, wake: () => { wakes++; } });
	const active = slots.acquire(input("active"));
	assert.ok(active);
	assert.equal(slots.acquire(input("waiting")), undefined);
	active.finish();
	await new Promise((resolve) => setImmediate(resolve));
	assert.ok(wakes >= 1);
});

test("a queue-backed slot in another store wakes when the owner frees the shared item", async () => {
	const dir = tmp("pi-loops-run-queue-cross-process-wake-");
	const firstOwner = owner(10, "a");
	const secondOwner = owner(11, "b");
	const first = new RunQueueStore(dir, { owner: firstOwner });
	const second = new RunQueueStore(dir, { owner: secondOwner });
	let wakes = 0;
	const firstSlots = new SubagentSlots(1, { queue: first, owner: firstOwner });
	const secondSlots = new SubagentSlots(1, { queue: second, owner: secondOwner, wake: () => { wakes++; } });
	secondSlots.startWatching();
	try {
		const active = firstSlots.acquire(input("active"));
		assert.ok(active);
		assert.equal(secondSlots.acquire(input("waiting")), undefined);
		active.finish();
		await new Promise<void>((resolve, reject) => {
			const until = Date.now() + 1_000;
			const poll = () => {
				if (wakes >= 1) return resolve();
				if (Date.now() >= until) return reject(new Error("cross-process queue watcher did not wake"));
				setTimeout(poll, 10);
			};
			poll();
		});
		assert.ok(wakes >= 1);
	} finally {
		secondSlots.stopWatching();
	}
});

test("expired leases recover only after the owner process is dead", () => {
	const alive = new Set([10, 11]);
	const queue = new RunQueueStore(tmp("pi-loops-run-queue-recover-"), { probe: probe(alive), leaseMs: 1_000 });
	queue.enqueue(input("live"), 1_000);
	queue.enqueue(input("dead"), 1_001);
	queue.claim("live", owner(10, "live"), 2, 2_000);
	queue.claim("dead", owner(11, "dead"), 2, 2_001);
	assert.deepEqual(queue.recoverExpired(4_000), []);
	assert.equal(queue.list({ state: "running" }).length, 2);
	alive.delete(11);
	const recovered = queue.recoverExpired(5_000);
	assert.deepEqual(recovered.map((item) => item.id), ["dead"]);
	const row = queue.list().find((item) => item.id === "dead")!;
	assert.equal(row.state, "queued");
	assert.equal(row.recoveryReason, "expired lease");
	assert.equal(row.attempt, 1);
});

test("a cancellation before the host writes a prompt spends only the cancelled due time in either window", () => {
	const dir = tmp("pi-loops-queue-clock-");
	const queue = new RunQueueStore(dir);
	const job = { id: "cron-daily", stateful: false, schedule: { kind: "every" as const, ms: 60_000 },
		createdAt: new Date(0).toISOString() };
	const scheduledAt = new Date(60_000).toISOString();
	const id = plainRunId(job.id, scheduledAt);
	const item = queue.enqueue(input(id, { lane: "chat", jobId: job.id, sessionId: "chat", scheduledAt }));
	assert.ok(cancelAutomation(queue, new RequestStore(dir), item.id));
	const clock = clockStore(dir).read().jobs[job.id];
	assert.equal(clock.runs, 0);
	assert.equal(slotDue(job, clock, [], 90_000), undefined);
	assert.equal(slotDue(job, clock, [], 120_000), 120_000);
});

test("a stop between cancellation and row removal can resume in a fresh process", () => {
	const dir = tmp("pi-loops-queue-interrupt-");
	const queue = new RunQueueStore(dir);
	const requests = new RequestStore(dir);
	const lane = "chat";
	const id = "run-late";
	requests.append({ v: 3, lane, id, source: "cron:job", kind: "input", wake: "turn", mode: "unattended",
		created_at: new Date().toISOString(), created_by: { pid: 1, instance: "one", version: "1" },
		payload: { text: "[Trigger run-late] check", cwd: dir }, attempts: 0 });
	queue.enqueue(input(id, { lane }));
	assert.throws(() => cancelAutomation(queue, { removeIf() { throw Error("disk full"); } }, id), /disk full/);
	assert.equal(requests.list(lane).length, 1);
	const next = new RunQueueStore(dir);
	finishCancellations(next, requests);
	assert.deepEqual(requests.list(lane), []);
	assert.equal(next.list()[0]?.cancelRequested, undefined);
});

test("a corrupt or newer queue file fails closed without overwriting it", () => {
	const dir = tmp("pi-loops-run-queue-corrupt-");
	const file = path.join(dir, "run-queue.json");
	fs.writeFileSync(file, "not json");
	assert.throws(() => new RunQueueStore(dir).list(), /not valid JSON/);
	fs.writeFileSync(file, JSON.stringify({ v: 99, items: [] }));
	assert.throws(() => new RunQueueStore(dir).list(), /unsupported version/);
	assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify({ v: 99, items: [] }));
});

test("real producers cannot pass an older waiter or steal a live claim in the same process", () => {
	const dir = tmp("pi-loops-queue-order-");
	const a = new RunQueueStore(dir, { probe: probe(new Set([10])) });
	const b = new RunQueueStore(dir, { probe: probe(new Set([10])), owner: owner(10, "b") });
	const first = new SubagentSlots(1, { queue: a, owner: owner(10, "a") });
	const second = new SubagentSlots(1, { queue: b, owner: owner(10, "b") });
	const busy = first.acquire(input("busy"))!;
	assert.ok(busy);
	assert.equal(second.acquire(input("busy")), undefined);
	assert.deepEqual(b.recoverExpired(Date.now() + 70_000), []);
	assert.equal(first.acquire(input("z")), undefined);
	assert.equal(second.acquire(input("a")), undefined);
	busy.finish();
	assert.equal(second.acquire(input("a")), undefined);
	const older = first.acquire(input("z"));
	assert.ok(older);
	older.finish();
	const newer = second.acquire(input("a"));
	assert.ok(newer);
	newer.finish();
});

test("three processes race for one vacancy and an exited owner can be recovered", { timeout: 20_000 }, async () => {
	const dir = tmp("pi-loops-queue-process-");
	const queue = new RunQueueStore(dir, { leaseMs: 1000 });
	for (const id of ["first", "second", "third"]) queue.enqueue(input(id));
	const code = `
		import { RunQueueStore, queueOwner } from "./src/run-queue.ts";
		const queue = new RunQueueStore(process.env.PI_LOOPS_DIR, {leaseMs: 1000});
		process.send("ready");
		process.once("message", () => {
			const claim = queue.claimNext(queueOwner("host-" + process.pid), 1);
			process.send(claim?.id ?? null);
			process.once("message", () => process.disconnect());
		});
	`;
	const children = [1, 2, 3].map(() => spawn(process.execPath, ["--input-type=module", "-e", code], {
		env: { ...process.env, PI_LOOPS_DIR: dir }, stdio: ["ignore", "ignore", "inherit", "ipc"],
	}));
	try {
		await Promise.all(children.map((child) => once(child, "message")));
		const results = await Promise.all(children.map((child) => {
			const reply = once(child, "message");
			child.send("claim");
			return reply;
		}));
		assert.deepEqual(results.flat().filter(Boolean), ["first"]);
		assert.equal(queue.summary(1).active, 1);
		await Promise.all(children.map((child) => {
			const exit = once(child, "exit");
			child.send("exit");
			return exit;
		}));
		const now = Date.now() + 2000;
		assert.equal(queue.recoverExpired(now)[0]?.id, "first");
		assert.equal(queue.claimNext(owner(10, "resume"), 1, now)?.attempt, 2);
	} finally {
		for (const child of children) if (child.exitCode === null) child.kill();
	}
});

test("an interrupted atomic replacement leaves the previous queue intact", async (t) => {
	const { default: nodeFs } = await import("node:fs");
	const { syncBuiltinESMExports } = await import("node:module");
	const queue = new RunQueueStore(tmp("pi-loops-queue-atomic-"));
	queue.enqueue(input("first"));
	const before = fs.readFileSync(queue.file);
	const original = nodeFs.renameSync;
	const rename = t.mock.method(nodeFs, "renameSync", (from: string, to: string) => {
		if (to === queue.file) throw new Error("simulated rename failure");
		return original(from, to);
	});
	syncBuiltinESMExports();
	try {
		assert.throws(() => queue.claimNext(owner(10, "a"), 1), /simulated rename failure/);
		assert.throws(() => queue.summary(1), /could not save the automation queue/);
		assert.deepEqual(fs.readFileSync(queue.file), before);
		assert.deepEqual(fs.readdirSync(queue.dir), ["run-queue.json"]);
	} finally {
		rename.mock.restore();
		syncBuiltinESMExports();
	}
	assert.equal(queue.claimNext(owner(10, "a"), 1)?.id, "first");
	assert.equal(queue.summary(1).active, 1);
});

test("a repeated drain counts each new scheduled tick on the same waiting row once", () => {
	const queue = new RunQueueStore(tmp("pi-loops-queue-ticks-"));
	for (const minute of [0, 1, 1, 2, 2, 1]) {
		queue.enqueue(input("same-row", { scheduledAt: new Date(minute * 60_000).toISOString() }));
	}
	assert.equal(queue.list().length, 1);
	assert.equal(queue.list()[0].collapsedCount, 2);
});
