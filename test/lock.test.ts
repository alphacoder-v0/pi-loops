import { test } from "node:test";
import assert from "node:assert/strict";
import { tmp } from "./tmp.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { withFileLock } from "../src/lock.ts";

test("a lock path that exists for mkdir and not for stat times out instead of spinning", async () => {
	const dir = tmp("pi-loops-lock-");
	const lockPath = path.join(dir, "store.lock");
	// A dangling symlink: mkdir says EEXIST, stat says ENOENT. Neither the stale check nor the
	// sleep used to be reached, so this used to burn a core until the process was killed.
	fs.symlinkSync(path.join(dir, "nothing-here"), lockPath);
	const startedAt = Date.now();
	await assert.rejects(() => withFileLock(lockPath, () => "never runs", { timeoutMs: 120, staleMs: 60 }), /timed out waiting for lock/);
	assert.ok(Date.now() - startedAt >= 100, "it waited rather than failing on the first attempt");
});

test("a lock is held for the duration of the critical section and released after it", async () => {
	const dir = tmp("pi-loops-lock2-");
	const lockPath = path.join(dir, "jobs.lock");
	const order: string[] = [];
	const held = withFileLock(lockPath, async () => {
		order.push("first in");
		await new Promise((r) => setTimeout(r, 50));
		order.push("first out");
	});
	const waiting = withFileLock(lockPath, () => void order.push("second in"));
	await Promise.all([held, waiting]);
	assert.deepEqual(order, ["first in", "first out", "second in"]);
	assert.equal(fs.existsSync(lockPath), false, "and the lock directory is gone afterwards");
});

test("[append-lines] an append after a torn last line starts on a new line: the torn line stays one line readers skip, the new record is whole", async () => {
	const { appendLines } = await import("../src/lock.ts");
	const dir = tmp("pi-loops-append-");
	const file = path.join(dir, "x.jsonl");
	appendLines(file, `${JSON.stringify({ a: 1 })}\n`);
	fs.appendFileSync(file, '{"torn":');
	appendLines(file, `${JSON.stringify({ b: 2 })}\n`);
	assert.deepEqual(fs.readFileSync(file, "utf8").split("\n"), ['{"a":1}', '{"torn":', '{"b":2}', ""]);
	appendLines(file, `${JSON.stringify({ c: 3 })}\n`);
	assert.ok(fs.readFileSync(file, "utf8").endsWith('{"b":2}\n{"c":3}\n'), "after a whole line, no blank line");
});

test("[append-lines] every JSONL store keeps the record it appends after a crash tore the last line: runs, inbox, the rule audit", async () => {
	const { JobStore } = await import("../src/store.ts");
	const { Inbox } = await import("../src/inbox.ts");
	const { TriggerStore } = await import("../src/triggers.ts");
	const dir = tmp("pi-loops-append-stores-");
	const jobs = new JobStore(dir);
	jobs.appendRun({ runId: "r1", jobId: "j", startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:00:01.000Z", ok: true } as never);
	fs.appendFileSync(jobs.runsFile, '{"runId":"torn');
	jobs.appendRun({ runId: "r2", jobId: "j", startedAt: "2026-01-01T00:00:02.000Z", finishedAt: "2026-01-01T00:00:03.000Z", ok: true } as never);
	assert.deepEqual(jobs.listRuns().map((r) => r.runId), ["r1", "r2"]);

	const inbox = new Inbox(dir);
	fs.writeFileSync(inbox.file, '{"id":"inb-torn');
	await inbox.append({ source: "cron:j", run_id: "r2", cwd: dir, text: "after the tear" } as never);
	assert.deepEqual(inbox.list().map((e) => e.text), ["after the tear"]);

	const rules = new TriggerStore(dir);
	fs.writeFileSync(path.join(dir, "triggers-audit.jsonl"), '{"ts":"torn');
	rules.appendAudit({ state: "fired", condition: "c" } as never);
	assert.equal(rules.listAudit(10).length, 1);
});

test("[audit-lock] an audit row waits for triggers-audit.lock, which another process holds while it rotates the file", async () => {
	const { TriggerStore, AUDIT_LOCK } = await import("../src/triggers.ts");
	const { spawn } = await import("node:child_process");
	const dir = tmp("pi-loops-audit-lock-");
	const rules = new TriggerStore(dir);
	const lock = path.join(dir, AUDIT_LOCK);
	fs.mkdirSync(lock);
	// Another process holds the lock for 400 ms, then lets it go. The append and the rotation after it
	// both take it inside one appendAudit, so from outside this sees that the call waits, not which half.
	const other = spawn("sh", ["-c", `sleep 0.4; rm -rf "${lock}"`], { stdio: "ignore" });
	const started = Date.now();
	rules.appendAudit({ state: "fired", condition: "c" } as never);
	const waited = Date.now() - started;
	await new Promise((resolve) => other.on("exit", resolve));
	assert.ok(waited >= 300, `the append waited for the lock (${waited} ms)`);
	assert.equal(rules.listAudit(10).length, 1);
});
