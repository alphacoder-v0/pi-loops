/**
 * The hand-over with real processes: under `pi-loops start --foreground`, and a start that ends
 * before it has taken over.
 * The scenes and what they share: test/slow/handover-world.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { askingLine, handedLine, handoverLine, leavingForLine, readyLine } from "../../src/handover.ts";
import { HOST_SERVICE_FILE, type HostServiceRecord, hostServiceAlive, readHostService, readSpawnLog, spawnHost } from "../../src/host-control.ts";
import { askHost, hostSocketPath, ownedSocket } from "../../src/host-control-channel.ts";
import { BASE, NEXT, SOON_MS, STARTS_MS, type World, end, gone, inEnv, inOrder, logOf, setVersion, skip, timer, until, up, world } from "./handover-world.ts";

/** What the scene writes into its copy for the 10 s a process must have run under `start --foreground`. */
const FOREGROUND_MIN_MS = 2_000;

test("[handover] under pi-loops start --foreground the new version only says it is ready, and the waiting command starts it: the same command, another process", { timeout: 120_000, skip }, async () => {
	const w = world();
	// The 10 s a process must have run, as 2 s in this copy.
	timer(w, "export const FOREGROUND_MIN_MS = 10_000;", FOREGROUND_MIN_MS);
	// As a service manager runs it. Its output is the log's lines again.
	const cli = spawn(process.execPath, [path.join(w.copy, "src", "cli-entry.mjs"), "start", "--foreground"], { env: { ...process.env, ...w.env }, stdio: ["ignore", "pipe", "pipe"] });
	let said = "";
	cli.stdout!.on("data", (d) => (said += d));
	cli.stderr!.on("data", (d) => (said += d));
	try {
		const old = await up(w, { started: cli });
		const seen = Date.now();
		assert.equal(old.rec.managed, "foreground");
		assert.notEqual(old.rec.pid, cli.pid, "the command waits on the process it runs");
		// A process that leaves for a newer copy too soon after its start is not started again (a loop guard).
		await until(`the process has run for ${FOREGROUND_MIN_MS / 1000} s`, w, () => Date.now() - seen >= FOREGROUND_MIN_MS, FOREGROUND_MIN_MS + 1_000, () => gone(cli) && "the command has ended");

		setVersion(w, NEXT);
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), { ok: true, handover: "go" });
		const now = await up(w, { not: old.rec.pid, started: cli });
		assert.equal(now.rec.version, NEXT);
		assert.equal(now.rec.managed, "foreground", "still the service manager's");
		assert.equal(cli.exitCode, null, `the command a service manager watches never ended; it said:\n${said}`);
		assert.equal(cli.signalCode, null);
		await until("the old process is gone", w, () => gone(old.rec.pid), SOON_MS);
		inOrder(w, [
			handoverLine({ kind: "go", version: NEXT }, BASE, old.rec.pid)!,
			readyLine({ pid: old.rec.pid }, NEXT),
			leavingForLine(NEXT),
			"pi-loops stopped (exit 75)",
			`pi-loops ${NEXT} started (pid ${now.rec.pid}, `,
		]);
		assert.equal(logOf(w).includes("asking pi-loops"), false, "the detached successor did not take the record for itself");
		assert.deepEqual((now.snap.notices ?? []).map((n) => n.text), [handedLine(NEXT)]);
		const spawns = readSpawnLog(w.dir);
		assert.deepEqual(spawns.crashes ?? [], [], "leaving for the newer copy is a clean exit: its record went with it");
		assert.deepEqual(spawns.attempts.map((a) => [a.by, a.outcome]), [[old.rec.pid, undefined]], "and a window that looked in the gap read a start in progress");

		// A stop is still a stop: the signal reaches the process that runs now.
		cli.kill("SIGTERM");
		await until("the command has ended", w, () => gone(cli), SOON_MS);
		assert.equal(cli.exitCode, 0, said);
		assert.equal(readHostService(w.dir), undefined);
	} finally {
		cli.kill("SIGKILL");
		await end(w);
	}
});

/**
 * An older process that holds the record, answers every request on the control socket, and is slow
 * to leave (a turn in the page that goes on): a start that replaces it waits before its claim.
 */
async function slowToLeave(w: World): Promise<{ old: ChildProcess; pid: number }> {
	const ready = path.join(w.dir, "standin-ready");
	const old = spawn(process.execPath, ["-e", 'const net = require("net"); const fs = require("fs"); const s = net.createServer((c) => { c.once("data", () => { c.end(JSON.stringify({ ok: true }) + "\\n"); c.destroy(); }); }); s.listen(process.argv[1], () => fs.writeFileSync(process.argv[2], "r")); setTimeout(() => {}, 120000);', hostSocketPath(w.dir), ready, "src/host.ts"], { stdio: "ignore" });
	const rec: HostServiceRecord = { v: 1, pid: old.pid!, startedAt: new Date().toISOString(), version: "0.0.1", entry: "src/host.ts", node: "node", dir: w.dir, socket: "", token: "t", managed: "spawned" };
	await until("the older process listens", w, () => fs.existsSync(ready) && hostServiceAlive(rec), STARTS_MS, () => gone(old) && "it has ended");
	fs.writeFileSync(path.join(w.dir, HOST_SERVICE_FILE), JSON.stringify(rec));
	return { old, pid: old.pid! };
}

/** What a start that did not take over must leave as it found it: the running process's socket, its record, and the crash count. */
async function untouched(w: World, pid: number): Promise<void> {
	assert.equal(ownedSocket(hostSocketPath(w.dir)), true, "the socket is the running process's, and is still there");
	assert.deepEqual(await askHost(w.dir, { op: "status" }), { ok: true }, "and it answers");
	assert.equal(readHostService(w.dir)?.pid, pid, "the record is its own");
	assert.deepEqual(readSpawnLog(w.dir).crashes ?? [], [], "no crash is counted: the background did not go away");
	assert.equal(logOf(w).includes("pi-loops stopped"), false, "nothing says the background stopped: it did not");
}

test("[handover] a start that is stopped before it has taken over leaves the running process's control socket and counts no crash", { timeout: 90_000, skip }, async () => {
	const w = world("checkout");
	const { old, pid } = await slowToLeave(w);
	try {
		let left: { code: number | null } | undefined;
		const successor = inEnv(w, () => spawnHost({ dir: w.dir, packageDir: w.copy, succeeds: pid, onExit: (code) => (left = { code }) }));
		// It has done everything a start does before its claim, has asked, and waits for the older one to leave.
		await until("the successor asked", w, () => logOf(w).includes(askingLine({ pid, version: "0.0.1" }, BASE)), STARTS_MS, () => left && `it left with exit ${left.code}`);
		process.kill(successor, "SIGTERM");
		assert.equal((await until("the successor left", w, () => left, SOON_MS)).code, 0);
		await untouched(w, pid);
		assert.ok(logOf(w).includes(`a start that had not taken over left (pid ${successor}, exit 0)`), logOf(w));
	} finally {
		old.kill("SIGKILL");
	}
});

test("[handover] a start that throws before it has taken over is no crash of the background, and leaves its control socket", { timeout: 90_000, skip }, async () => {
	const w = world("checkout");
	// The newer copy has a fault that shows only once it runs: an error thrown while it waits for the older process.
	const hostTs = path.join(w.copy, "src", "host.ts");
	const source = fs.readFileSync(hostTs, "utf8");
	const faulty = source.replace("const agentDir = getAgentDir();", 'setTimeout(() => { throw new Error("thrown before the claim"); }, 200);\nconst agentDir = getAgentDir();');
	assert.notEqual(faulty, source);
	fs.writeFileSync(hostTs, faulty);
	const { old, pid } = await slowToLeave(w);
	try {
		let left: { code: number | null } | undefined;
		const successor = inEnv(w, () => spawnHost({ dir: w.dir, packageDir: w.copy, succeeds: pid, onExit: (code) => (left = { code }) }));
		assert.equal((await until("the start that throws left", w, () => left, STARTS_MS)).code, 1);
		inOrder(w, [askingLine({ pid, version: "0.0.1" }, BASE), "uncaught: Error: thrown before the claim", `a start that had not taken over left (pid ${successor}, exit 1)`]);
		await untouched(w, pid);
	} finally {
		old.kill("SIGKILL");
	}
});
