import { test } from "node:test";
import assert from "node:assert/strict";
import { tmp } from "./tmp.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadConfig } from "../src/config.ts";
import { createHostRuntime } from "../src/host-runtime.ts";
import { RUNTIME_RIDERS } from "../src/ticker.ts";
import { SubagentSlots } from "../src/slots.ts";
import { checkLane } from "../src/lane.ts";
import type { RunnerResult, SubagentRequest } from "../src/runner.ts";
import type { LoopJob } from "../src/store.ts";

function makeJob(cwd: string, over: Partial<LoopJob> = {}): LoopJob {
	return {
		id: `loop-${Math.random().toString(16).slice(2, 10)}`,
		schedule: { kind: "every", ms: 60_000 },
		stateful: true,
		prompt: "check things",
		cwd,
		enabled: true,
		catchUp: true,
		createdAt: new Date(Date.now() - 120_000).toISOString(),
		runCount: 0,
		skippedOverlap: 0,
		...over,
	};
}

async function until(cond: () => boolean, what: string): Promise<void> {
	const end = Date.now() + 5000;
	while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
	assert.ok(cond(), what);
}

test("a loop run and a trigger check share one limit: together they exhaust max_concurrent_runs = 2", async () => {
	const dir = fs.realpathSync(tmp("pi-loops-slots-"));
	// What the user configured: two sub-agents at once, of whatever kind.
	fs.writeFileSync(path.join(dir, "config.toml"), "[cron]\nmax_concurrent_runs = 2\n");
	// Every sub-agent, a loop's run or a rule's check, is held until the end of the test.
	const calls: SubagentRequest[] = [];
	const held: Array<() => void> = [];
	const runner = async (req: SubagentRequest): Promise<RunnerResult> => {
		calls.push(req);
		await new Promise<void>((resolve) => held.push(resolve));
		return { ok: true, exitCode: 0, timedOut: false, text: "no match", usage: { input: 1, output: 1, cost: 0, turns: 1 } };
	};
	const host = createHostRuntime({ dir, config: () => loadConfig(dir), session: () => ({ cwd: dir }), runner, mcpTools: () => [], log: () => undefined });
	const facts = { startedAt: 0, tickMs: 30_000 };
	const tick = async () => { for (const name of RUNTIME_RIDERS) await host.riders[name](Date.now(), facts); };
	try {
		await host.stores.jobs.add(makeJob(dir, { id: "cron-0123456789abcdef0123456789abcd01", name: "hog" }));
		await tick();
		await until(() => calls.length === 1 && host.slotCount().inUse === 1, "the loop run took the first slot");

		await host.stores.rules.add({ condition: "c", action: "a", cwd: dir, fireOnce: false });
		await host.riders["rule-checks"](Date.now(), facts);
		await host.riders["check-lanes"](Date.now(), facts);
		await until(() => calls.length === 2 && host.slotCount().inUse === 2, "the periodic check took the second slot");

		// The loop's refusal: its row waits, and says why, until a slot is free.
		const starved = await host.stores.jobs.add(makeJob(dir, { id: "cron-0123456789abcdef0123456789abcd02", name: "starved" }));
		await tick();
		const waiting = host.stores.requests.list(`@${starved.id}`).filter((row) => !row.run);
		assert.deepEqual(waiting.map((row) => row.waiting), ["deferred: 2 sub-agent(s) already in flight (max 2)"]);
		assert.equal(host.runQueue().queued, 1, "the deferred loop is visible in Automation queue");
		assert.equal(calls.length, 2, "and no third sub-agent started");

		// A check lane's refusal: another project's check row waits in its lane, unclaimed, until a slot is free.
		const other = path.join(dir, "other");
		fs.mkdirSync(other);
		await host.stores.rules.add({ condition: "c", action: "a", cwd: other, fireOnce: false });
		await tick();
		const otherRows = host.stores.requests.list(checkLane(other)!);
		assert.deepEqual(otherRows.map((row) => row.run), [undefined], "the other project's check row waits");
		assert.equal(calls.length, 2, "and it started no sub-agent");

		// Both sides hand their slot back when their sub-agent returns.
		for (const release of held.splice(0)) release();
		await until(() => calls.length === 4, "waiting automation starts as soon as the slots are free");
		for (const release of held.splice(0)) release();
		await until(() => host.slotCount().inUse === 0, "the run and the check released their slots");
	} finally {
		for (const release of held.splice(0)) release();
		await host.stop();
	}
});

test("work the user asked for directly is never refused a slot, so the count can exceed the limit", async () => {
	const slots = new SubagentSlots(() => 1);
	const run = slots.acquire();
	assert.ok(run, "the first sub-agent gets the only slot");
	assert.equal(slots.acquire(), undefined, "the second is refused");

	// `/cron run` and the /goal evaluator: counted, never refused. This is where `4 of 3 slots in
	// use` comes from.
	const evaluator = slots.occupy();
	assert.equal(slots.inUseCount, 2);
	assert.equal(slots.free, 0, "an overrun leaves no free slots, it does not go negative");

	// The release sites are `finally` blocks that can run on more than one path.
	evaluator.release();
	evaluator.release();
	assert.equal(slots.inUseCount, 1, "releasing twice frees one slot, not two");
	run.release();
	assert.equal(slots.inUseCount, 0);
});

test("manual work waits behind a scheduled run at limit one and starts without a second tick", async () => {
	const dir = tmp("pi-loops-slots-manual-");
	fs.writeFileSync(path.join(dir, "config.toml"), "[cron]\nmax_concurrent_runs = 3\n");
	const cached = loadConfig(dir);
	const calls: string[] = [];
	let release!: () => void;
	const runner = async (req: SubagentRequest): Promise<RunnerResult> => {
		calls.push(req.jobId!);
		if (calls.length === 1) await new Promise<void>((resolve) => { release = resolve; });
		return { ok: true, exitCode: 0, timedOut: false, text: "<loop-state>seen</loop-state>",
			usage: { input: 1, output: 1, cost: 0, turns: 1 } };
	};
	const host = createHostRuntime({ dir, config: () => cached, queueConfig: () => loadConfig(dir),
		session: () => ({ cwd: dir }),
		runner, mcpTools: () => [], log: () => undefined });
	try {
		assert.equal(host.runQueue().limit, 3);
		fs.writeFileSync(path.join(dir, "config.toml"), "[queue]\nmax_active_runs = 1\n");
		assert.equal(host.runQueue().limit, 1);
		const first = await host.stores.jobs.add(makeJob(dir, { id: "cron-busy", name: "busy" }));
		const manual = await host.stores.jobs.add(makeJob(dir, { id: "cron-manual", name: "manual",
			createdAt: new Date().toISOString() }));
		for (const name of RUNTIME_RIDERS) await host.riders[name](Date.now(), { startedAt: 0, tickMs: 30_000 });
		assert.equal(await host.loops.runNow(manual.id), true);
		assert.deepEqual(host.runQueue().items.map((item) => [item.kind, item.state, item.jobId]),
			[["cron", "running", first.id], ["manual", "queued", manual.id]]);
		release();
		await until(() => calls.length === 2 && !host.runQueue().active, "waiting manual run started");
		assert.deepEqual(calls, [first.id, manual.id]);
	} finally {
		release?.();
		await host.stop();
	}
});
