/**
 * `pi-loops start --foreground` as a real process: the CLI's tests that start pi-loops itself.
 *
 * They wait for a real start, so they run in `npm run test:slow`, not in `npm test`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmp } from "../tmp.ts";
import { convertedAndOn } from "../v2-jobs.ts";
import { HOLD_ENDED, holdUpgrade, upgradeHeld } from "../../src/upgrade-hold.ts";

test("pi-loops start --foreground leaves cleanly on SIGHUP: exit 0, its record gone", { timeout: 60_000, skip: process.platform === "win32" ? "POSIX signals" : false }, async () => {
	// Closing the terminal it runs in sends SIGHUP. Unhandled, the process died with its record left
	// behind: the next window counted a crash, and a service manager restarted it as a failure (129).
	const dir = tmp("pi-loops-fg-");
	// Its own agent directory: pi-loops writes pi's credential and model files where it starts.
	const agent = tmp("pi-loops-fg-agent-");
	const child = spawn(process.execPath, [path.join(process.cwd(), "src", "cli-entry.mjs"), "start", "--foreground"], {
		env: { ...process.env, PI_LOOPS_DIR: dir, PI_CODING_AGENT_DIR: agent, PI_LOOPS_HOST_MODEL: "fake/fake-model", PI_LOOPS_HOST: "" },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let said = "";
	child.stdout!.on("data", (d) => (said += d));
	child.stderr!.on("data", (d) => (said += d));
	const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
	const record = path.join(dir, "host-service.json");
	for (const deadline = Date.now() + 40_000; !fs.existsSync(record) && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 100));
	assert.ok(fs.existsSync(record), `it recorded itself; said:\n${said}`);
	child.kill("SIGHUP");
	assert.equal(await exited, 0, `it left as a stop does; said:\n${said}`);
	assert.equal(fs.existsSync(record), false, "and took its record with it, so nobody counts a crash");
});

test("pi-loops status lists a loop as failing only after three failures in a row, as /cron and the badge do", { timeout: 60_000, skip: process.platform === "win32" ? "POSIX signals" : false }, async () => {
	const dir = tmp("pi-loops-failing-");
	const agent = tmp("pi-loops-failing-agent-");
	const now = new Date().toISOString();
	const job = (id: string, name: string | undefined) => ({ id, ...(name ? { name } : {}), schedule: { kind: "every", ms: 86_400_000 }, stateful: true, prompt: "p", cwd: dir, enabled: true, catchUp: false, createdAt: now, lastFiredAt: now, runCount: 3, skippedOverlap: 0 });
	fs.writeFileSync(path.join(dir, "jobs.json"), JSON.stringify({ version: 2, jobs: [job("cron-0123456789abcdef0123456789abcdef", undefined), job("cron-fedcba9876543210fedcba9876543210", "missed-once")] }));
	convertedAndOn(dir);
	// The streak is the failed runs at the end of a loop's run log.
	const failed = (jobId: string, n: number) => Array.from({ length: n }, (_, i) => JSON.stringify({ runId: `run-${jobId.slice(5, 13)}-${i}`, jobId, stateful: true, cwd: dir, pid: 1, startedAt: now, finishedAt: now, ok: false, error: "provider 500", findings: 0, droppedFindings: 0, stateUpdated: false }));
	fs.writeFileSync(path.join(dir, "runs.jsonl"), [...failed("cron-0123456789abcdef0123456789abcdef", 3), ...failed("cron-fedcba9876543210fedcba9876543210", 1)].join("\n") + "\n");
	const child = spawn(process.execPath, [path.join(process.cwd(), "src", "cli-entry.mjs"), "start", "--foreground"], {
		env: { ...process.env, PI_LOOPS_DIR: dir, PI_CODING_AGENT_DIR: agent, PI_LOOPS_HOST_MODEL: "fake/fake-model", PI_LOOPS_HOST: "" },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let said = "";
	child.stdout!.on("data", (d) => (said += d));
	child.stderr!.on("data", (d) => (said += d));
	const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
	try {
		const record = path.join(dir, "host-service.json");
		for (const deadline = Date.now() + 40_000; !fs.existsSync(record) && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 100));
		const { askHost } = await import("../../src/host-control-channel.ts");
		let answer = await askHost(dir, { op: "status" });
		for (const deadline = Date.now() + 20_000; !answer?.ok && Date.now() < deadline; answer = await askHost(dir, { op: "status" })) await new Promise((r) => setTimeout(r, 200));
		assert.ok(answer?.ok, `it answered; said:\n${said}`);
		assert.deepEqual(answer!.snapshot!.failing, [{ job: "cron-01234567", error: "provider 500" }], "one error is not a failing loop; three in a row is, by its label");
	} finally {
		child.kill("SIGHUP");
		await exited;
	}
});

test("[upgrade-hold] pi-loops in the background ends the upgrade's pause by itself, on its second clear look, a tick after the first", { timeout: 90_000, skip: process.platform === "win32" ? "POSIX signals" : false }, async () => {
	const dir = tmp("pi-loops-hold-bg-");
	const agent = tmp("pi-loops-hold-bg-agent-");
	// A pause that no start converted, and nothing older runs here: only the tick ends it.
	holdUpgrade(dir);
	const child = spawn(process.execPath, [path.join(process.cwd(), "src", "cli-entry.mjs"), "start", "--foreground"], {
		env: { ...process.env, PI_LOOPS_DIR: dir, PI_CODING_AGENT_DIR: agent, PI_LOOPS_HOST_MODEL: "fake/fake-model", PI_LOOPS_HOST: "" },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let said = "";
	child.stdout!.on("data", (d) => (said += d));
	child.stderr!.on("data", (d) => (said += d));
	const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
	try {
		const record = path.join(dir, "host-service.json");
		for (const deadline = Date.now() + 40_000; !fs.existsSync(record) && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 100));
		assert.ok(fs.existsSync(record), `it recorded itself; said:\n${said}`);
		const upAt = Date.now();
		assert.equal(upgradeHeld(dir), true, "the first look ends nothing");
		for (const deadline = Date.now() + 45_000; upgradeHeld(dir) && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 200));
		assert.equal(upgradeHeld(dir), false, `the second look ended it; said:\n${said}`);
		assert.ok(Date.now() - upAt >= 20_000, "not on the first look, nor half a tick later: a tick later");
		assert.ok(fs.readFileSync(path.join(dir, "host.log"), "utf8").includes(HOLD_ENDED), "and said so in host.log");
	} finally {
		child.kill("SIGTERM");
		await exited;
	}
});
