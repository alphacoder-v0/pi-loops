import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmp } from "./tmp.ts";
import { type ProcessProbe } from "../src/lease.ts";
import { RunQueueStore, type QueueOwner } from "../src/run-queue.ts";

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
	queue.enqueue(input("queued"), 1_000);
	queue.enqueue(input("running"), 1_001);
	queue.claim("running", owner(10, "a"), 1, 2_000);
	assert.equal(queue.cancel("queued", 3_000)?.state, "cancelled");
	const requested = queue.cancel("running", 3_001);
	assert.equal(requested?.state, "running");
	assert.equal(requested?.cancelRequested, true);
	assert.equal(queue.cancelRunning("running", owner(10, "a"), 3_002), true);
	assert.deepEqual(queue.list({ state: "cancelled" }).map((item) => item.id), ["queued", "running"]);
	const failed = queue.enqueue(input("failed"), 3_003);
	queue.claim(failed.id, owner(10, "a"), 1, 3_004);
	assert.equal(queue.fail(failed.id, owner(10, "a"), "model stopped", 3_005), true);
	assert.equal(queue.list({ state: "failed" })[0]?.error, "model stopped");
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

test("a corrupt or newer queue file fails closed without overwriting it", () => {
	const dir = tmp("pi-loops-run-queue-corrupt-");
	const file = path.join(dir, "run-queue.json");
	fs.writeFileSync(file, "not json");
	assert.throws(() => new RunQueueStore(dir).list(), /not valid JSON/);
	fs.writeFileSync(file, JSON.stringify({ v: 99, items: [] }));
	assert.throws(() => new RunQueueStore(dir).list(), /unsupported version/);
	assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify({ v: 99, items: [] }));
});
