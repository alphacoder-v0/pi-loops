import { test } from "node:test";
import assert from "node:assert/strict";
import { tmp } from "./tmp.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { HANDS_OVER_ITSELF, HOST_SERVICE_FILE, type HostServiceRecord, LEAVE_WAIT_MS, PAGE_TURN_WAIT_MS, decideEnsure, ensureHost, makeWay, upgradeNeedsSignal, stopWaitsForPage, waitForPageTurns, hostPushWork, hostServiceAlive, hostSpawnArgs, piPackageDir, readHostService, readSpawnLog, spawnHost } from "../src/host-control.ts";
import { HOST_SOCKET, hostSocketPath } from "../src/host-control-channel.ts";
import { pidAlive } from "../src/lock.ts";
import { procStart } from "../src/lease.ts";
import { THINKING_LEVELS, requireThinkingLevel, thinkingLevelOrUndefined } from "../src/thinking.ts";

const at = new Date().toISOString();

/** An older process that has run a while: its command line names the entry. Just after spawn() it can read as empty under load, and an empty one is not ours. */
async function standInStarted(pid: number): Promise<void> {
	const rec: HostServiceRecord = { v: 1, pid, startedAt: new Date().toISOString(), entry: "src/host.ts", node: "node", dir: "", socket: "", token: "t", managed: "spawned" };
	for (let i = 0; i < 100 && !hostServiceAlive(rec); i++) await new Promise((r) => setTimeout(r, 20));
	assert.ok(hostServiceAlive(rec), `the stand-in (pid ${pid}) did not start`);
}

test("ensure: no loop, rule or push server means no host; any one of them is enough", () => {
	const base = { auto: true, stopped: false, envOff: false, now: Date.now(), spawns: { attempts: [] }, myVersion: "0.23.0" };
	const spawns = (automation: { loops: number; rules: number; pushServers: number }) => decideEnsure({ ...base, automation }).kind === "spawn";
	assert.equal(spawns({ loops: 0, rules: 0, pushServers: 0 }), false, "a throwaway directory with nothing to run starts no host");
	assert.equal(spawns({ loops: 1, rules: 0, pushServers: 0 }), true);
	assert.equal(spawns({ loops: 0, rules: 1, pushServers: 0 }), true);
	assert.equal(spawns({ loops: 0, rules: 0, pushServers: 1 }), true, "MCP pushes are work too");
	assert.equal(hostPushWork([{ injectSummary: true }, {}, { injectAndRun: true }], 0), 2, "tool-only servers with no rules are nothing to stay up for");
	assert.equal(hostPushWork([{ injectSummary: true }, {}], 1), 2, "with rules, every push gets evaluated");
});

test("[yes-waits] ensure: a yes that waits to run or runs is work for the background, with nothing else to run", () => {
	const base = { auto: true, stopped: false, envOff: false, now: Date.now(), spawns: { attempts: [] }, myVersion: "0.23.0" };
	assert.deepEqual(decideEnsure({ ...base, automation: { loops: 0, rules: 0, pushServers: 0, openAnswers: 1 } }), { kind: "spawn" }, "only pi-loops in the background runs a yes");
	assert.deepEqual(decideEnsure({ ...base, automation: { loops: 0, rules: 0, pushServers: 0, openAnswers: 0 } }), { kind: "none", why: "nothing", reason: "nothing to run" });
});

test("[handover] ensure: a background that follows this window's copy is left to hand over by itself", () => {
	const base = { auto: true, stopped: false, envOff: false, now: Date.now(), spawns: { attempts: [] }, myVersion: "0.24.6", automation: { loops: 1, rules: 0, pushServers: 0 } };
	assert.deepEqual(decideEnsure({ ...base, host: { version: "0.24.5", followsMine: true } }), { kind: "none", why: "hands-over", reason: HANDS_OVER_ITSELF });
	assert.deepEqual(decideEnsure({ ...base, host: { version: "0.24.5" } }), { kind: "upgrade" }, "a background that follows no copy, or another one, makes way as before");
	assert.deepEqual(decideEnsure({ ...base, asked: true, host: { version: "0.24.5", followsMine: true } }), { kind: "upgrade" }, "a person who asks for it by name gets it now");
	assert.deepEqual(decideEnsure({ ...base, myVersion: "0.24.5", myPiVersion: "0.80.1", host: { version: "0.24.5", piVersion: "0.80.0", followsMine: true } }), { kind: "upgrade" }, "a newer pi alone is not a copy the background follows");
});

test("hostSpawnArgs: the --import register is a file URL, and TypeScript stripping runs only before Node 23.6; piPackageDir walks up from pi's cli.js", () => {
	const register = path.join(tmp("pi-loops-host-"), "register-pi.mjs");
	const old = hostSpawnArgs("v22.6.0", register, "/h.mjs");
	assert.equal(old[0], "--experimental-strip-types");
	assert.equal(old[1], "--import");
	assert.equal(old[2].startsWith("file://"), true, "a raw C:\\… path reaches Node as the URL scheme c:");
	assert.equal(fileURLToPath(old[2]), register);
	assert.equal(old[3], "/h.mjs");
	const current = hostSpawnArgs("v24.14.1", register, "/h.mjs");
	assert.equal(current.length, 3, "no stripping flag from 23.6 on");
	assert.equal(current[0], "--import");
	assert.equal(fileURLToPath(current[1]), register);
	assert.equal(current[2], "/h.mjs");
	const fake = path.join(tmp("pi-loops-host-"), "node_modules", "@earendil-works", "pi-coding-agent");
	fs.mkdirSync(path.join(fake, "dist", "bundle"), { recursive: true });
	fs.writeFileSync(path.join(fake, "package.json"), "{}");
	fs.writeFileSync(path.join(fake, "dist", "bundle", "cli.js"), "");
	// It resolves `argv[1]` first, because `pi` is normally a bin symlink into the package — so the
	// answer is a real path, and on macOS that is not the path a temporary directory was handed out
	// under (/var is a link to /private/var). Compare like with like.
	const realFake = fs.realpathSync(fake);
	assert.equal(piPackageDir(path.join(fake, "dist", "bundle", "cli.js")), realFake);
	const bin = path.join(tmp("pi-loops-host-"), "bin");
	fs.mkdirSync(bin);
	fs.symlinkSync(path.join(fake, "dist", "bundle", "cli.js"), path.join(bin, "pi"));
	assert.equal(piPackageDir(path.join(bin, "pi")), realFake, "the `pi` bin symlink resolves to the package");
	assert.equal(piPackageDir("/usr/bin/node"), undefined);
});

test("hostSocketPath: a Windows host listens on a named pipe, not a file", () => {
	const dir = path.join(tmp("pi-loops-pipe-"), "loops");
	const pipe = hostSocketPath(dir, "win32");
	assert.match(pipe, /^\\\\\.\\pipe\\pi-loops-[0-9a-f]{24}$/);
	assert.equal(hostSocketPath(dir, "win32"), pipe, "the same loops directory keeps its address");
	assert.notEqual(hostSocketPath(path.join(dir, "other"), "win32"), pipe, "two directories do not share one");
	// A POSIX host keeps the socket file beside the loops directory.
	assert.equal(hostSocketPath(dir, "linux"), path.join(dir, HOST_SOCKET));
});

test("host-service.json: a record is live only while its pid, start time and command line are that host's", async () => {
	const dir = tmp("pi-loops-host-");
	const { spawnSync } = await import("node:child_process");
	const reaped = spawnSync("true").pid!; // a pid that is certainly not alive any more
	const rec = (over: Partial<HostServiceRecord>): HostServiceRecord => ({ v: 1, pid: reaped, startedAt: at, version: "0.23.0", entry: "src/host.ts", node: "node", dir, socket: "", token: "t", managed: "spawned", ...over });
	assert.equal(readHostService(dir), undefined);
	fs.writeFileSync(path.join(dir, HOST_SERVICE_FILE), JSON.stringify(rec({})));
	assert.equal(readHostService(dir)?.pid, reaped);
	assert.equal(hostServiceAlive(rec({})), false, "a dead pid is not live");
	// A live process whose command line is not the host entry is never ours (pid recycled).
	const stranger = spawn("sleep", ["30"], { stdio: "ignore" });
	assert.equal(hostServiceAlive(rec({ pid: stranger.pid! })), false, "a recycled pid running something else is not our host");
	stranger.kill();
	const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", "src/host.ts"], { stdio: "ignore" });
	try {
		await new Promise((r) => setTimeout(r, 100));
		assert.equal(hostServiceAlive(rec({ pid: child.pid!, entry: "/elsewhere/src/host.ts" })), false, "a record naming another entry path is not this process");
		assert.equal(hostServiceAlive(rec({ pid: child.pid! })), true, "exact entry match");
		assert.equal(hostServiceAlive(rec({ pid: child.pid!, startedAt: "2000-01-01T00:00:00.000Z" })), false, "a record from before this boot, with no start time to compare, names another process");
		const start = procStart(child.pid!);
		if (start) {
			assert.equal(hostServiceAlive(rec({ pid: child.pid!, procStart: start })), true, "the recorded start time matches");
			assert.equal(hostServiceAlive(rec({ pid: child.pid!, procStart: `${start}0` })), false, "a different start time is another process under a reused pid");
		}
	} finally {
		child.kill();
	}
});

test("spawnHost: detached node process with the loops dir and pi's package in its environment, record pre-written", async () => {
	const dir = tmp("pi-loops-host-");
	const pkg = tmp("pi-loops-host-");
	fs.mkdirSync(path.join(pkg, "src"));
	fs.writeFileSync(path.join(pkg, "src", "register-pi.mjs"), "export {};\n");
	const out = path.join(dir, "seen.json");
	// The entry is `host-entry.mjs`, which is what loads host.ts: see src/ts-entry.mjs for why.
	fs.writeFileSync(path.join(pkg, "src", "host-entry.mjs"), `import * as fs from "node:fs"; fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ dir: process.env.PI_LOOPS_DIR, pi: process.env.PI_LOOPS_PI_PACKAGE, model: process.env.PI_LOOPS_HOST_MODEL, thinking: process.env.PI_LOOPS_HOST_THINKING, cwd: process.cwd(), argv: process.argv.slice(1) }));\n`);
	const pid = spawnHost({ dir, packageDir: pkg, piPackage: "/fake/pi", model: "p/m", thinking: "low" });
	assert.ok(pid > 0);
	assert.equal(readHostService(dir), undefined, "the host writes its own record once it knows it is the only one");
	const end = Date.now() + 5000;
	// writeFileSync creates the file before it writes the bytes, so the file can be there and still empty.
	const written = () => (fs.existsSync(out) ? fs.readFileSync(out, "utf8") : "");
	while (!written().endsWith("}") && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
	const seen = JSON.parse(written());
	assert.equal(seen.dir, dir);
	assert.equal(seen.pi, "/fake/pi");
	assert.equal(seen.model, "p/m", "a model handed over in the environment is still honoured");
	assert.equal(seen.thinking, "low");
	assert.equal(seen.cwd, fs.realpathSync(os.homedir()), "the host never runs inside a project");
	assert.equal(seen.argv[0], path.join(pkg, "src", "host-entry.mjs"));
	assert.ok(fs.existsSync(path.join(dir, "host.log")));
});

test("a thinking level handed to the host in the environment is one pi knows, or nothing", () => {
	for (const level of THINKING_LEVELS) assert.equal(thinkingLevelOrUndefined(level), level);
	// What the host does with these is fall back to the settings' default and say so in its log.
	assert.equal(thinkingLevelOrUndefined("hgih"), undefined, "a typo is not a level");
	assert.equal(thinkingLevelOrUndefined("HIGH"), undefined, "and neither is one in the wrong case");
	assert.equal(thinkingLevelOrUndefined(""), undefined);
	assert.equal(thinkingLevelOrUndefined(undefined), undefined);
	// Where a person typed it there is nobody to fall back for: the refusal lists the levels.
	assert.equal(requireThinkingLevel("high"), "high");
	assert.throws(() => requireThinkingLevel("hgih"), /unknown thinking level "hgih"; pick one of off, minimal, low, medium, high, xhigh, max/);
});

test("a start that a person's stop overtook is recorded as stopped, not as a failed start to back off from", { timeout: 20_000 }, async () => {
	// The process finds the stop mark after its claim and leaves (src/host.ts); the window that started
	// it saw it go and wrote "exited during startup" with a backoff.
	const dir = tmp("pi-loops-host-");
	const pkg = tmp("pi-loops-host-");
	fs.mkdirSync(path.join(pkg, "src"));
	fs.writeFileSync(path.join(pkg, "src", "register-pi.mjs"), "export {};\n");
	fs.writeFileSync(path.join(pkg, "src", "host-entry.mjs"), `import * as fs from "node:fs"; fs.writeFileSync(${JSON.stringify(path.join(dir, "ui.json"))}, JSON.stringify({ host: "stopped" }));\n`);
	// `npm test` sets PI_LOOPS_HOST=off so that no test starts a real one; this one starts a stand-in.
	const off = process.env.PI_LOOPS_HOST;
	delete process.env.PI_LOOPS_HOST;
	let out: Awaited<ReturnType<typeof ensureHost>>;
	try {
		out = await ensureHost({ dir, packageDir: pkg, automation: { loops: 1, rules: 0, pushServers: 0 }, auto: true, stopped: false, myVersion: "1.0.0" });
	} finally {
		if (off === undefined) delete process.env.PI_LOOPS_HOST;
		else process.env.PI_LOOPS_HOST = off;
	}
	assert.equal(out.action.kind, "spawn");
	assert.equal(out.up, false);
	const spawns = readSpawnLog(dir);
	assert.equal(spawns.attempts.at(-1)?.outcome, "stopped");
	assert.equal(spawns.notBefore, undefined, "no backoff");
	assert.equal(spawns.lastError, undefined);
});

test("a start asked not to wait returns once the process is spawned, and the start stays in progress for the next window", { timeout: 20_000 }, async () => {
	// Quitting a terminal with plain jobs and nothing in the background started pi-loops and waited up
	// to 3 s for it to register: quitting took 1.7 to 2.9 s longer than in 0.22.8.
	const dir = tmp("pi-loops-host-");
	const pkg = tmp("pi-loops-host-");
	fs.mkdirSync(path.join(pkg, "src"));
	fs.writeFileSync(path.join(pkg, "src", "register-pi.mjs"), "export {};\n");
	// A process slow to register: a waiting start would sit here the whole 10 s.
	fs.writeFileSync(path.join(pkg, "src", "host-entry.mjs"), "setTimeout(() => {}, 3000);\n");
	const off = process.env.PI_LOOPS_HOST;
	delete process.env.PI_LOOPS_HOST;
	const opts = { dir, packageDir: pkg, automation: { loops: 0, rules: 0, pushServers: 0, closedSessionJobs: 1 }, auto: true, stopped: false, myVersion: "1.0.0" };
	let out: Awaited<ReturnType<typeof ensureHost>>;
	const began = Date.now();
	try {
		out = await ensureHost({ ...opts, wait: false });
	} finally {
		if (off === undefined) delete process.env.PI_LOOPS_HOST;
		else process.env.PI_LOOPS_HOST = off;
	}
	const took = Date.now() - began;
	assert.equal(out.action.kind, "spawn");
	assert.ok(out.pid, "the pid of the process it started");
	assert.equal(out.up, undefined, "whether it came up is not known: nobody waited");
	assert.ok(took < 1000, `returned without waiting for it to register: ${took} ms`);
	const spawns = readSpawnLog(dir);
	assert.equal(spawns.attempts.at(-1)?.outcome, undefined, "the attempt is open, so a window in the next 10 s sees a start in progress, not a failure");
	assert.equal(spawns.notBefore, undefined, "and no backoff");
	try { process.kill(out.pid!, "SIGKILL"); } catch { /* already gone */ }
});

test("a restart and an upgrade wait for the page's turns; a plain stop does not", () => {
	assert.equal(stopWaitsForPage("restart"), true);
	assert.equal(stopWaitsForPage("upgrade"), true);
	assert.equal(stopWaitsForPage("stop"), false, "a person's pi-loops stop ends a turn at once");
});

/** A clock that only moves when the wait sleeps, and the page's busy count at each moment. */
function fakeClock(busyUntil: number) {
	let t = 0;
	const lines: string[] = [];
	return {
		lines,
		at: () => t,
		opts: { busy: () => (t < busyUntil ? 1 : 0), log: (l: string) => void lines.push(l), boundMs: 1000, pollMs: 100, now: () => t, sleep: async (ms: number) => void (t += ms) },
	};
}

test("an upgrade stop with a busy page waits until it goes idle, then leaves", async () => {
	const clock = fakeClock(450);
	assert.equal(await waitForPageTurns(clock.opts), "idle");
	assert.equal(clock.at(), 500, "left at the first look after the turn finished");
	assert.deepEqual(clock.lines, ["waiting up to 1 s for a turn in the browser page to finish"]);
});

test("a page busy past the bound is left at the bound, and that is said", async () => {
	const clock = fakeClock(Infinity);
	assert.equal(await waitForPageTurns(clock.opts), "gave up");
	assert.equal(clock.at(), 1000);
	assert.equal(clock.lines.length, 2);
	assert.match(clock.lines[1], /^gave up waiting: a turn in the browser page still running after 1 s; leaving$/);
});

test("with nothing busy in the page, nothing waits and nothing is said", async () => {
	const clock = fakeClock(0);
	assert.equal(await waitForPageTurns(clock.opts), "idle");
	assert.equal(clock.at(), 0);
	assert.deepEqual(clock.lines, []);
});

test("the side that asked waits longer than the page's turns may take, and reports no failure meanwhile", async () => {
	assert.equal(PAGE_TURN_WAIT_MS, 120_000);
	assert.ok(LEAVE_WAIT_MS >= PAGE_TURN_WAIT_MS + 60_000, "the bound, the 10 s shutdown and room to spare");
	// An older process still letting a turn finish: it answers the upgrade on its control socket,
	// so the newer one asks, waits, and says nothing failed.
	const dir = tmp("pi-loops-host-");
	const ready = path.join(dir, "standin-ready");
	const old = spawn(process.execPath, ["-e", 'const net = require("net"); const fs = require("fs"); const s = net.createServer((c) => { c.once("data", () => { c.end(JSON.stringify({ ok: true }) + "\\n"); c.destroy(); }); }); s.listen(process.argv[1], () => fs.writeFileSync(process.argv[2], "r")); setTimeout(() => {}, 30000);', hostSocketPath(dir), ready, "src/host.ts"], { stdio: "ignore" });
	for (let i = 0; i < 100 && !fs.existsSync(ready); i++) await new Promise((r) => setTimeout(r, 50));
	try {
		await new Promise((r) => setTimeout(r, 100));
		const rec: HostServiceRecord = { v: 1, pid: old.pid!, startedAt: new Date().toISOString(), version: "0.9.0", entry: "src/host.ts", node: "node", dir, socket: "", token: "t", managed: "spawned" };
		fs.writeFileSync(path.join(dir, HOST_SERVICE_FILE), JSON.stringify(rec));
		const began = Date.now();
		// `npm test` sets PI_LOOPS_HOST=off; this one asks the stand-in's live control socket.
		const off = process.env.PI_LOOPS_HOST;
		delete process.env.PI_LOOPS_HOST;
		let out: Awaited<ReturnType<typeof ensureHost>>;
		let told = 0;
		let quitting: Awaited<ReturnType<typeof ensureHost>>;
		let quitMs = 0;
		try {
			out = await ensureHost({ dir, packageDir: "/nowhere", automation: { loops: 1, rules: 0, pushServers: 0 }, auto: true, stopped: false, myVersion: "1.0.0", leaveWaitMs: 600, leaveNoticeMs: 100, onLeaveWait: () => told++ });
			// A window that is quitting asks and goes: it has nothing to do with the answer. Its leave
			// wait is long (10 s) and the bound is far under it, so the test tells a wait for the old
			// process from a loaded machine: the quit itself takes ~20 ms even with every core busy, and
			// it is held only by the one socket round trip of the upgrade request (`askHost`, 2 s at most).
			const t0 = Date.now();
			quitting = await ensureHost({ dir, packageDir: "/nowhere", automation: { loops: 1, rules: 0, pushServers: 0 }, auto: true, stopped: false, myVersion: "1.0.0", leaveWaitMs: 10_000, wait: false });
			quitMs = Date.now() - t0;
		} finally {
			if (off === undefined) delete process.env.PI_LOOPS_HOST;
			else process.env.PI_LOOPS_HOST = off;
		}
		assert.ok(Date.now() - began >= 600, "it waited its whole bound");
		assert.deepEqual(out, { action: { kind: "upgrade" } }, "no error while the old one is still leaving");
		assert.equal(told, 1, "the wait is said once, after the old process did not leave at once");
		assert.deepEqual(quitting, { action: { kind: "upgrade" } });
		assert.ok(quitMs < 2_500, `a quitting window does not wait for the old process (${quitMs} ms)`);
		assert.equal(readSpawnLog(dir).attempts.length, 0, "and it started nothing beside it");
	} finally {
		old.kill();
	}
});

test("[handover] makeWay asks the older process to leave and says whether it has: false while it stays, true once it is gone", async () => {
	const dir = tmp("pi-loops-host-");
	const ready = path.join(dir, "standin-ready");
	const asked = path.join(dir, "standin-asked");
	// An older process that answers the upgrade on its control socket and stays: a turn in the page that does not end.
	const old = spawn(process.execPath, ["-e", 'const net = require("net"); const fs = require("fs"); const s = net.createServer((c) => { c.once("data", (d) => { fs.appendFileSync(process.argv[3], d); c.end(JSON.stringify({ ok: true }) + "\\n"); c.destroy(); }); }); s.listen(process.argv[1], () => fs.writeFileSync(process.argv[2], "r")); setTimeout(() => {}, 30000);', hostSocketPath(dir), ready, asked, "src/host.ts"], { stdio: "ignore" });
	const gone = new Promise((r) => old.once("exit", r));
	try {
		for (let i = 0; i < 100 && !fs.existsSync(ready); i++) await new Promise((r) => setTimeout(r, 50));
		await standInStarted(old.pid!);
		const rec: HostServiceRecord = { v: 1, pid: old.pid!, startedAt: new Date().toISOString(), version: "0.9.0", entry: "src/host.ts", node: "node", dir, socket: "", token: "t", managed: "spawned" };
		fs.writeFileSync(path.join(dir, HOST_SERVICE_FILE), JSON.stringify(rec));
		let told = 0;
		const began = Date.now();
		assert.equal(await makeWay(dir, rec, { myVersion: "1.0.0", leaveWaitMs: 500, leaveNoticeMs: 100, onLeaveWait: () => told++ }), false, "it is still there after the wait");
		assert.ok(Date.now() - began >= 500, "the whole bound was waited");
		assert.equal(told, 1);
		assert.equal(fs.readFileSync(asked, "utf8"), '{"op":"upgrade"}\n', "asked with the request every 0.24 background answers");
		assert.equal(pidAlive(old.pid!), true, "and it was not signalled: its socket is there");
		assert.deepEqual(readSpawnLog(dir).upgradedBy, { pid: process.pid, version: "1.0.0", procStart: procStart(process.pid) }, "the one that asked is recorded, which holds older clients back");
		// A caller that does not wait asks and returns.
		const quick = Date.now();
		assert.equal(await makeWay(dir, rec, { myVersion: "1.0.0", leaveWaitMs: 5000, wait: false }), false);
		assert.ok(Date.now() - quick < 1000);
		// It leaves while the wait runs: the wait ends then, not at its bound.
		setTimeout(() => old.kill(), 200);
		const left = Date.now();
		assert.equal(await makeWay(dir, rec, { myVersion: "1.0.0", leaveWaitMs: 20_000 }), true);
		assert.ok(Date.now() - left < 10_000, "the wait ended when the process did");
	} finally {
		old.kill();
		await gone;
	}
});

test("[handover] makeWay does not wait for an older process that refuses to leave", async () => {
	const dir = tmp("pi-loops-host-");
	const ready = path.join(dir, "standin-ready");
	// An older process that answers that it stays: it is stopping the copy it started for being late.
	const old = spawn(process.execPath, ["-e", 'const net = require("net"); const fs = require("fs"); const s = net.createServer((c) => { c.once("data", () => { c.end(JSON.stringify({ ok: true, note: "not leaving" }) + "\\n"); c.destroy(); }); }); s.listen(process.argv[1], () => fs.writeFileSync(process.argv[2], "r")); setTimeout(() => {}, 30000);', hostSocketPath(dir), ready, "src/host.ts"], { stdio: "ignore" });
	const gone = new Promise((r) => old.once("exit", r));
	try {
		for (let i = 0; i < 100 && !fs.existsSync(ready); i++) await new Promise((r) => setTimeout(r, 50));
		await standInStarted(old.pid!);
		const rec: HostServiceRecord = { v: 1, pid: old.pid!, startedAt: new Date().toISOString(), version: "0.9.0", entry: "src/host.ts", node: "node", dir, socket: "", token: "t", managed: "spawned" };
		fs.writeFileSync(path.join(dir, HOST_SERVICE_FILE), JSON.stringify(rec));
		let told = 0;
		const began = Date.now();
		assert.equal(await makeWay(dir, rec, { myVersion: "1.0.0", leaveWaitMs: 3_000, leaveNoticeMs: 0, onLeaveWait: () => told++ }), false, "it is still there");
		assert.ok(Date.now() - began < 3_000, "no leave is coming, so none is waited for");
		assert.equal(told, 0, "and nobody is told of a wait for a turn in the page");
		assert.equal(pidAlive(old.pid!), true, "it was not signalled");
	} finally {
		old.kill();
		await gone;
	}
});

test("[handover] spawnHost tells the caller how the started process ended", { timeout: 20_000 }, async () => {
	const dir = tmp("pi-loops-host-");
	const pkg = tmp("pi-loops-host-");
	fs.mkdirSync(path.join(pkg, "src"));
	fs.writeFileSync(path.join(pkg, "src", "register-pi.mjs"), "export {};\n");
	fs.writeFileSync(path.join(pkg, "src", "host-entry.mjs"), `import * as fs from "node:fs"; fs.writeFileSync(${JSON.stringify(path.join(dir, "seen"))}, String(process.env.PI_LOOPS_SUCCEEDS)); process.exit(75);\n`);
	const ended = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
		spawnHost({ dir, packageDir: pkg, succeeds: 4242, onExit: (code, signal) => resolve({ code, signal }) });
	});
	assert.deepEqual(ended, { code: 75, signal: null });
	assert.equal(fs.readFileSync(path.join(dir, "seen"), "utf8"), "4242", "and the process knows which one it replaces");
});

test("an upgrade signals the old process only when its socket is gone and it has finished starting", () => {
	assert.equal(upgradeNeedsSignal({ answered: false, socketOurs: false, ticked: true }), true, "the socket was removed while it ran");
	assert.equal(upgradeNeedsSignal({ answered: false, socketOurs: true, ticked: true }), false, "a busy process: the socket is there, the answer was late");
	assert.equal(upgradeNeedsSignal({ answered: false, socketOurs: false, ticked: false }), false, "a starting process has not bound yet");
	assert.equal(upgradeNeedsSignal({ answered: true, socketOurs: false, ticked: true }), false, "it answered, and removed its socket as it left");
});

test("an upgrade does not kill a process that is still starting and has not bound its socket", async () => {
	const dir = tmp("pi-loops-host-");
	// No heartbeat in the record: the process has not reached its first tick.
	const old = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", "src/host.ts"], { stdio: "ignore" });
	try {
		await standInStarted(old.pid!);
		const rec: HostServiceRecord = { v: 1, pid: old.pid!, startedAt: new Date().toISOString(), version: "0.9.0", entry: "src/host.ts", node: "node", dir, socket: "", token: "t", managed: "spawned" };
		fs.writeFileSync(path.join(dir, HOST_SERVICE_FILE), JSON.stringify(rec));
		const off = process.env.PI_LOOPS_HOST;
		delete process.env.PI_LOOPS_HOST;
		let out: Awaited<ReturnType<typeof ensureHost>>;
		try {
			out = await ensureHost({ dir, packageDir: "/nowhere", automation: { loops: 1, rules: 0, pushServers: 0 }, auto: true, stopped: false, myVersion: "1.0.0", leaveWaitMs: 300 });
		} finally {
			if (off === undefined) delete process.env.PI_LOOPS_HOST;
			else process.env.PI_LOOPS_HOST = off;
		}
		assert.deepEqual(out, { action: { kind: "upgrade" } });
		assert.equal(pidAlive(old.pid!), true, "the starting process is left running");
		assert.equal(readHostService(dir)?.pid, old.pid);
	} finally {
		old.kill();
	}
});

test("[handover] a newer window does not ask a background that follows its copy to make way: the old process stays, and nothing holds older windows back", async () => {
	const dir = tmp("pi-loops-host-");
	const pkg = fs.realpathSync(tmp("pi-loops-pkg-"));
	const old = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", "src/host.ts"], { stdio: "ignore" });
	try {
		await standInStarted(old.pid!);
		const rec: HostServiceRecord = { v: 1, pid: old.pid!, startedAt: new Date().toISOString(), tickAt: new Date().toISOString(), version: "0.9.0", entry: "src/host.ts", node: "node", dir, socket: "", token: "t", managed: "spawned", follows: pkg };
		fs.writeFileSync(path.join(dir, HOST_SERVICE_FILE), JSON.stringify(rec));
		const off = process.env.PI_LOOPS_HOST;
		delete process.env.PI_LOOPS_HOST;
		let out: Awaited<ReturnType<typeof ensureHost>>;
		try {
			out = await ensureHost({ dir, packageDir: pkg, automation: { loops: 1, rules: 0, pushServers: 0 }, auto: true, stopped: false, myVersion: "1.0.0", leaveWaitMs: 600 });
		} finally {
			if (off === undefined) delete process.env.PI_LOOPS_HOST;
			else process.env.PI_LOOPS_HOST = off;
		}
		assert.deepEqual(out.action, { kind: "none", why: "hands-over", reason: HANDS_OVER_ITSELF });
		assert.equal(pidAlive(old.pid!), true, "the old process was not stopped");
		assert.equal(readHostService(dir)?.pid, old.pid, "and it still holds the record");
		assert.equal(readSpawnLog(dir).upgradedBy, undefined, "no claim holds older windows back");
	} finally {
		try { process.kill(old.pid!, "SIGKILL"); } catch { /* already gone */ }
	}
});

test("[runtime-upgrade] only a window with a matching install can replace the runtime", async (t) => {
	const dir = tmp("pi-loops-host-");
	const pkg = fs.realpathSync(tmp("pi-loops-pkg-"));
	const old = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", "src/host.ts"], { stdio: "ignore" });
	t.after(() => old.kill());
	await standInStarted(old.pid!);
	const rec: HostServiceRecord = {
		v: 1, pid: old.pid!, startedAt: new Date().toISOString(), version: "1.0.0", piVersion: "1.8.0",
		entry: "src/host.ts", node: "node", dir, socket: "", token: "t", managed: "spawned", follows: pkg,
	};
	fs.writeFileSync(path.join(dir, HOST_SERVICE_FILE), JSON.stringify(rec));
	const off = process.env.PI_LOOPS_HOST;
	t.after(() => {
		if (off === undefined) delete process.env.PI_LOOPS_HOST;
		else process.env.PI_LOOPS_HOST = off;
	});
	delete process.env.PI_LOOPS_HOST;
	const tick = async (piPackage?: string) => (await ensureHost({
		dir, packageDir: pkg, piPackage, myVersion: rec.version, myPiVersion: "1.9.0", wait: false,
		automation: { loops: 1, rules: 0, pushServers: 0 }, auto: true, stopped: false,
	})).action.kind;

	for (let i = 0; i < 3; i++) assert.equal(await tick(), "none", "the newer runtime exists only in the window");
	const runtime = path.join(pkg, "runtime");
	const manifest = path.join(runtime, "package.json");
	fs.mkdirSync(path.join(runtime, "dist"), { recursive: true });
	fs.writeFileSync(manifest, JSON.stringify({ version: "1.9.0" }));
	assert.equal(await tick(runtime), "none", "the installation is incomplete");
	fs.writeFileSync(path.join(runtime, "dist", "index.js"), "");
	fs.writeFileSync(manifest, JSON.stringify({ version: "1.8.0" }));
	assert.equal(await tick(runtime), "none", "a window can outlive its installation");
	assert.equal(readHostService(dir)?.pid, old.pid);
	assert.equal(readSpawnLog(dir).upgradedBy, undefined, "no request to leave");
	fs.writeFileSync(manifest, JSON.stringify({ version: "1.9.0" }));
	assert.equal(await tick(runtime), "upgrade");
	assert.equal(readSpawnLog(dir).upgradedBy?.pid, process.pid);
});

test("an upgrade the removed socket cannot deliver stops the old process, starts the new one, and counts no crash", async () => {
	const dir = tmp("pi-loops-host-");
	// The older process has ticked (its record has a heartbeat) and its control socket is not there.
	const old = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", "src/host.ts"], { stdio: "ignore" });
	try {
		await standInStarted(old.pid!);
		const rec: HostServiceRecord = { v: 1, pid: old.pid!, startedAt: new Date().toISOString(), tickAt: new Date().toISOString(), version: "0.9.0", entry: "src/host.ts", node: "node", dir, socket: "", token: "t", managed: "spawned" };
		fs.writeFileSync(path.join(dir, HOST_SERVICE_FILE), JSON.stringify(rec));
		// `npm test` sets PI_LOOPS_HOST=off; this one must be able to stop the old one and start.
		const off = process.env.PI_LOOPS_HOST;
		delete process.env.PI_LOOPS_HOST;
		let out: Awaited<ReturnType<typeof ensureHost>>;
		try {
			out = await ensureHost({ dir, packageDir: "/nowhere", automation: { loops: 1, rules: 0, pushServers: 0 }, auto: true, stopped: false, myVersion: "1.0.0", leaveWaitMs: 600 });
		} finally {
			if (off === undefined) delete process.env.PI_LOOPS_HOST;
			else process.env.PI_LOOPS_HOST = off;
		}
		assert.deepEqual(out.action, { kind: "upgrade" });
		assert.equal(out.up, false, "the /nowhere start dies at once");
		assert.equal(readHostService(dir), undefined, "the old record is gone");
		assert.equal(pidAlive(old.pid!), false, "the old process was stopped");
		const spawns = readSpawnLog(dir);
		assert.deepEqual(spawns.attempts.map((a) => a.outcome), ["died"], "the one start, and no eviction beside it");
		assert.deepEqual(spawns.crashes ?? [], [], "a working process stopped for an upgrade is not a crash");
	} finally {
		try { process.kill(old.pid!, "SIGKILL"); } catch { /* already gone */ }
	}
});

test("[live-host-service] inside the background its own record is itself; anywhere else a record naming the asking process is stale, and a pid that runs something else is no background", async () => {
	const { liveHostService } = await import("../src/host-control.ts");
	const dir = tmp("pi-loops-live-");
	const write = (pid: number) => fs.writeFileSync(path.join(dir, HOST_SERVICE_FILE), JSON.stringify({ v: 1, pid, startedAt: new Date().toISOString(), version: "0.23.0", entry: "/elsewhere/src/host.ts", node: "node", dir, socket: "", token: "t", managed: "spawned" }));
	assert.equal(liveHostService(dir), undefined, "no record");
	write(process.pid);
	assert.equal(liveHostService(dir), undefined, "a stale record whose pid came back to the asking process: not a live background, so a stop does not signal itself");
	assert.equal(liveHostService(dir, { self: true })?.pid, process.pid, "asked from inside the background (the page), its own record is itself");
	const stranger = spawn("sleep", ["30"], { stdio: "ignore" });
	try {
		write(stranger.pid!);
		assert.equal(liveHostService(dir), undefined, "a live pid whose command line is not the record's entry: the page no longer takes it as the background");
	} finally {
		stranger.kill();
	}
});

test("[auth-hint] a run that failed on authentication says which environment the background has", async () => {
	const { explainAuthFailure } = await import("../src/host-control.ts");
	const failed = { ok: false, errorMessage: "401 Unauthorized" } as never;
	assert.match((explainAuthFailure(failed, { managed: "foreground", startedBy: undefined }) as { errorMessage: string }).errorMessage, /^401 Unauthorized \(pi-loops was started with --foreground by a service manager, .*; keys saved with pi's \/login always reach it\)$/);
	assert.match((explainAuthFailure(failed, { managed: "spawned", startedBy: "the pi window pid 7" }) as { errorMessage: string }).errorMessage, /has the environment of the pi window pid 7; pi-loops restart from a shell gives it that shell's/);
	const other = { ok: false, errorMessage: "timed out" } as never;
	assert.equal(explainAuthFailure(other, { managed: "spawned", startedBy: undefined }), other, "another failure is left as it is");
});

test("[host-pause-reason] why nothing runs: a stop by hand, then PI_LOOPS_HOST=off, then a crash pause, then a start that failed; nothing while pi-loops runs", async () => {
	const { hostPauseReason, hostProblemLine, problemIsNews } = await import("../src/host-control.ts");
	const now = Date.parse("2026-03-04T12:00:00.000Z");
	const calm = { pausedAt: undefined, pauses: 0 } as never;
	const failed = { kind: "start-failed", detail: "node not found" } as const;
	const base = { live: false, stopped: false, envOff: false, spawns: calm, state: undefined, now };
	assert.equal(hostPauseReason({ ...base, live: true, stopped: true }), undefined, "running: no pause, whatever else is said");
	assert.equal(hostPauseReason({ ...base, stopped: true, envOff: true, state: failed }), "pi-loops is stopped — /pi-loops start");
	assert.equal(hostPauseReason({ ...base, envOff: true, state: failed }), "PI_LOOPS_HOST=off in this pi's environment");
	assert.equal(hostPauseReason({ ...base, state: failed }), "pi-loops could not start — node not found");
	assert.equal(hostPauseReason(base), undefined);
	const crashed = { pausedAt: new Date(now - 60_000).toISOString(), pauses: 1 } as never;
	assert.match(hostPauseReason({ ...base, spawns: crashed, state: failed }) ?? "", /\/pi-loops start/, "a crash pause before a failed start");
	assert.equal(hostProblemLine(failed), "loops paused: pi-loops could not start — node not found");
	const broken = { kind: "channel-broken", detail: "pid 7 does not answer" } as const;
	assert.equal(problemIsNews(undefined, hostProblemLine(broken), broken), true, "a socket that stops answering is a warning of its own");
	assert.equal(problemIsNews(undefined, hostProblemLine(failed), failed), false, "a failed start is said by the pause line, once");
	const paused = { kind: "crash-paused", detail: "3 crashes" } as const;
	assert.equal(problemIsNews(undefined, hostProblemLine(paused), paused), false, "so is a crash pause");
	assert.equal(problemIsNews(hostProblemLine(broken), hostProblemLine(broken), broken), false, "the same line is not said twice");
});

test("[host-work] what waits on pi-loops in the background, counted once: enabled loops and rules, push work, plain jobs and mailboxes of closed conversations, open answers; any of them is work", async () => {
	const { hostWorkOf, hasHostWork } = await import("../src/host-control.ts");
	const closed = (id: string | undefined) => id === "closed-1";
	const jobs = [
		{ enabled: true, stateful: true },
		{ enabled: false, stateful: true },
		{ enabled: true, stateful: false, sessionId: "closed-1" },
		{ enabled: true, stateful: false, sessionId: "open-1" },
	];
	const work = hostWorkOf({ jobs, enabledRules: 2, pushServers: 1, closed, mailboxes: ["closed-1", "open-1"], openAnswers: 3 });
	assert.deepEqual(work, { loops: 1, rules: 2, pushServers: 1, closedSessionJobs: 1, closedMailboxes: 1, openAnswers: 3 });
	const none = { loops: 0, rules: 0, pushServers: 0, closedSessionJobs: 0, closedMailboxes: 0, openAnswers: 0 };
	assert.equal(hasHostWork(none), false);
	for (const key of Object.keys(none) as (keyof typeof none)[]) assert.equal(hasHostWork({ ...none, [key]: 1 }), true, `${key} alone is work`);
	assert.equal(hasHostWork({ loops: 0, rules: 0, pushServers: 0 }), false, "the counts an older caller leaves out are none");
});
