import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { pathToFileURL } from "node:url";
import { tmp } from "./tmp.ts";
import { claimHostService, clearCrashes, crashPauseText, decideEnsure, decideEviction, ensureHost, evictHost, heartbeatFresh, HOST_SERVICE_FILE, HOST_SPAWNS_FILE, hostServiceNames, hostCommand, leavesWithWindows, nodeOnPath, scriptNode, thisRuntime, readHostService, readSpawnLog, recentCrashes, recordCrash, recordSpawn, removeHostService, updateHostService, WINDOWS_GRACE_MS, type EnsureInput, type HostServiceRecord } from "../src/host-control.ts";
import { spawn } from "node:child_process";
import { procStart } from "../src/lease.ts";
import { compareVersions } from "../src/pi-floor.ts";

const base = (over: Partial<EnsureInput> = {}): EnsureInput => ({ automation: { loops: 0, rules: 0, pushServers: 0 }, auto: true, stopped: false, envOff: false, now: 1_000_000, spawns: { attempts: [] }, myVersion: "1.0.0", ...over });
const record = (pid: number, over: Partial<HostServiceRecord> = {}): HostServiceRecord => ({ v: 1, pid, startedAt: "2026-10-29T00:00:00Z", version: "1.0.0", entry: "host-entry.mjs", node: "/node", dir: "/loops", socket: "/loops/host-service.sock", token: "secret", managed: "spawned", ...over });

test("decideEnsure starts only when automation exists", () => {
	assert.deepEqual(decideEnsure(base()), { kind: "none", why: "nothing", reason: "nothing to run" });
	for (const key of ["loops", "rules", "pushServers"] as const) {
		assert.deepEqual(decideEnsure(base({ automation: { loops: 0, rules: 0, pushServers: 0, [key]: 1 } })), { kind: "spawn" });
	}
	assert.deepEqual(decideEnsure(base({ page: true })), { kind: "spawn" }, "pi-loops opening the page: the page is the work");
});

test("decideEnsure honors envOff before a running host", () => {
	assert.deepEqual(decideEnsure(base({ envOff: true, host: { version: "1.0.0" } })), { kind: "none", why: "env-off", reason: "PI_LOOPS_HOST=off" });
});

test("a stop prevents spawning but does not affect a running host; [host] auto = false does not prevent a window from starting it", () => {
	const automation = { loops: 1, rules: 0, pushServers: 0 };
	// Owner decision 2026-11-02: auto = false means what it meant in 0.22.8, loops run only while a pi
	// window is open. The window starts the process; the process leaves with the last window.
	assert.deepEqual(decideEnsure(base({ automation, auto: false })), { kind: "spawn" });
	assert.deepEqual(decideEnsure(base({ automation, stopped: true })), { kind: "none", why: "stopped", reason: "stopped (/pi-loops start resumes it)" });
	for (const over of [{ auto: false }, { stopped: true }]) assert.deepEqual(decideEnsure(base({ ...over, host: { version: "1.0.0" } })), { kind: "none", why: "running", reason: "running" });
});

test("with [host] auto = false the background process leaves once no pi window is open, after a grace, unless a service manager runs it", () => {
	const spawned = { auto: false, managed: "spawned" as const, upForMs: WINDOWS_GRACE_MS };
	assert.equal(leavesWithWindows({ ...spawned, windows: 0 }), true, "the last window closed: nothing runs with none open");
	assert.equal(leavesWithWindows({ ...spawned, windows: 1 }), false, "a window is open: loops, checks and /cron run work in it");
	assert.equal(leavesWithWindows({ ...spawned, windows: 0, upForMs: WINDOWS_GRACE_MS - 1 }), false, "the window that started it gets its first tick to be listed");
	assert.equal(leavesWithWindows({ ...spawned, windows: 0, auto: true }), false, "auto = true: it stays, as 0.23 designed");
	assert.equal(leavesWithWindows({ ...spawned, windows: 0, managed: "foreground" }), false, "pi-loops start --foreground is the person's service to stop");
	assert.equal(leavesWithWindows({ ...spawned, windows: 0, asked: true }), false, "pi-loops start by hand: it runs until pi-loops stop");
});

test("a host a person started by name is told so in its environment", () => {
	assert.equal(hostCommand({ dir: "/x", packageDir: "/p", asked: true }).env.PI_LOOPS_HOST_ASKED, "1");
	assert.equal(hostCommand({ dir: "/x", packageDir: "/p" }).env.PI_LOOPS_HOST_ASKED, undefined);
});

test("a host asked for by name starts with nothing to run, auto off or a backoff pending, but not past a stop or PI_LOOPS_HOST=off", () => {
	const spawns = { attempts: [], notBefore: "2099-01-01T00:00:00Z" };
	assert.deepEqual(decideEnsure(base({ asked: true })), { kind: "spawn" });
	assert.deepEqual(decideEnsure(base({ asked: true, auto: false, spawns })), { kind: "spawn" });
	assert.deepEqual(decideEnsure(base({ asked: true, stopped: true })), { kind: "none", why: "stopped", reason: "stopped (/pi-loops start resumes it)" });
	assert.deepEqual(decideEnsure(base({ asked: true, envOff: true })), { kind: "none", why: "env-off", reason: "PI_LOOPS_HOST=off" });
	assert.deepEqual(decideEnsure(base({ asked: true, host: { version: "1.0.0" } })), { kind: "none", why: "running", reason: "running" });
});

test("decideEnsure upgrades newer versions and leaves equal or older hosts alone", () => {
	const run = (host: EnsureInput["host"], over: Partial<EnsureInput> = {}) => decideEnsure(base({ host, ...over }));
	assert.deepEqual(run({ version: "0.9.0" }), { kind: "upgrade" });
	assert.deepEqual(run({ version: "1.0.0" }), { kind: "none", why: "running", reason: "running" });
	assert.deepEqual(run({ version: "1.1.0" }), { kind: "none", why: "running", reason: "running" });
	assert.deepEqual(run({ version: "1.0.0", piVersion: "0.84.3" }, { myPiVersion: "0.85.0" }), { kind: "upgrade" });
});

test("decideEnsure respects backoff and recent in-progress attempts", () => {
	const automation = { loops: 1, rules: 0, pushServers: 0 };
	const notBefore = "2026-10-29T00:20:00Z";
	assert.deepEqual(decideEnsure(base({ automation, spawns: { attempts: [], notBefore } })), { kind: "none", why: "backing-off", reason: `backing off until ${notBefore}` });
	assert.deepEqual(decideEnsure(base({ automation, spawns: { attempts: [{ at: "1970-01-01T00:16:35.000Z", by: 1 }] } })), { kind: "none", why: "starting", reason: "a start is in progress" });
	assert.deepEqual(decideEnsure(base({ automation, spawns: { attempts: [{ at: "1970-01-01T00:16:20.000Z", by: 1 }] } })), { kind: "spawn" });
});

test("recordSpawn grows backoff, clears on up, skips evictions and keeps twenty attempts", () => {
	const dir = tmp("pi-loops-spawns-");
	let log = recordSpawn(dir, { kind: "outcome", by: 1, outcome: "died" }, 1_000_000);
	assert.equal(Date.parse(log.notBefore!) - 1_000_000, 60_000);
	log = recordSpawn(dir, { kind: "outcome", by: 2, outcome: "no-node" }, 2_000_000);
	assert.equal(Date.parse(log.notBefore!) - 2_000_000, 300_000);
	log = recordSpawn(dir, { kind: "outcome", by: 3, outcome: "died" }, 3_000_000);
	assert.equal(Date.parse(log.notBefore!) - 3_000_000, 1_800_000);
	log = recordSpawn(dir, { kind: "outcome", by: 31, outcome: "died" }, 3_500_000);
	assert.equal(Date.parse(log.notBefore!) - 3_500_000, 1_800_000, "a fourth failure waits the third step again, not the table's next");
	log = recordSpawn(dir, { kind: "outcome", by: 4, outcome: "evicted" }, 4_000_000);
	assert.equal(Date.parse(log.notBefore!) - 4_000_000, 1_800_000);
	log = recordSpawn(dir, { kind: "outcome", by: 5, outcome: "up" }, 5_000_000);
	assert.equal(log.notBefore, undefined);
	for (let by = 6; by < 30; by++) recordSpawn(dir, { kind: "attempt", by }, by * 1_000);
	assert.equal(readSpawnLog(dir).attempts.length, 20);
});

test("claimHostService serializes claims and writes a private record", () => {
	const dir = tmp("pi-loops-claim-");
	assert.deepEqual(claimHostService(dir, record(10), () => true), { claimed: true });
	assert.equal(fs.statSync(path.join(dir, HOST_SERVICE_FILE)).mode & 0o777, 0o600);
	assert.deepEqual(claimHostService(dir, record(11), () => true), { claimed: false, other: record(10) });
	assert.deepEqual(claimHostService(dir, record(11), () => false), { claimed: true });
	assert.equal(readHostService(dir)?.pid, 11);
	const raceDir = tmp("pi-loops-claim-race-");
	const results = [claimHostService(raceDir, record(20), () => true), claimHostService(raceDir, record(21), () => true)];
	assert.equal(results.filter((r) => r.claimed).length, 1);
});

test("removeHostService is pid guarded and hostServiceNames checks pid and start", () => {
	const dir = tmp("pi-loops-remove-");
	claimHostService(dir, record(31), () => false);
	assert.equal(removeHostService(dir, 32), false);
	assert.equal(hostServiceNames(dir, 31, record(31).startedAt), true);
	assert.equal(hostServiceNames(dir, 31, "other"), false);
	assert.equal(removeHostService(dir, 31), true);
});

test("decideEviction counts tick failures only and requires a matching pid", () => {
	assert.deepEqual(decideEviction({ failures: 2, probeOk: false, fromTick: true, pidMatches: true }), { failures: 0, evict: true });
	assert.deepEqual(decideEviction({ failures: 2, probeOk: false, fromTick: false, pidMatches: true }), { failures: 2, evict: false });
	assert.deepEqual(decideEviction({ failures: 2, probeOk: true, fromTick: true, pidMatches: true }), { failures: 0, evict: false });
	assert.deepEqual(decideEviction({ failures: 100, probeOk: false, fromTick: true, pidMatches: false }), { failures: 101, evict: false });
});

test("evictHost signals, removes only its record and records eviction", async () => {
	const dir = tmp("pi-loops-evict-");
	claimHostService(dir, record(41), () => false);
	const signals: NodeJS.Signals[] = [];
	await evictHost(dir, 41, { graceMs: 1, kill: (_pid, signal) => signals.push(signal), alive: () => true });
	assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
	assert.equal(readHostService(dir), undefined);
	assert.equal(readSpawnLog(dir).attempts.at(-1)?.outcome, "evicted");
	assert.equal(readSpawnLog(dir).crashes?.length, 1);
	// A process whose loop still turns removes its own record on SIGTERM: still one eviction, one crash.
	const self = tmp("pi-loops-evict-");
	claimHostService(self, record(43), () => false);
	await evictHost(self, 43, { graceMs: 1, kill: () => void removeHostService(self, 43), alive: () => false });
	assert.deepEqual([readSpawnLog(self).crashes?.length, readSpawnLog(self).attempts.at(-1)?.outcome], [1, "evicted"]);
	// A second window evicting the same wedged process a moment later counts nothing.
	await evictHost(dir, 41, { graceMs: 1, kill: () => undefined, alive: () => false });
	assert.equal(readSpawnLog(dir).crashes?.length, 1, "one wedge is one crash, however many windows saw it");
	claimHostService(dir, record(42), () => false);
	await evictHost(dir, 41, { graceMs: 1, kill: (_pid, signal) => signals.push(signal), alive: () => false });
	assert.equal(readHostService(dir)?.pid, 42);
	const exits: NodeJS.Signals[] = [];
	await evictHost(dir, 42, { graceMs: 2, kill: (_pid, signal) => exits.push(signal), alive: () => exits.length === 0 });
	assert.deepEqual(exits, ["SIGTERM"]);
});

test("compareVersions compares numeric components and treats invalid versions as zero", () => {
	assert.equal(compareVersions("0.23.0", "0.22.8"), 1);
	assert.equal(compareVersions("0.22.10", "0.22.9"), 1);
	assert.equal(compareVersions("1.2.3", "1.2.3"), 0);
	assert.equal(compareVersions("garbage", "0.0.0"), 0);
});

test("updateHostService adds the page's URL to the host's own record and to no other", () => {
	const dir = tmp("pi-loops-host-");
	claimHostService(dir, record(1234), () => false);
	assert.equal(updateHostService(dir, 999, { url: "http://127.0.0.1:1/" }), false);
	assert.equal(readHostService(dir)?.url, undefined);
	assert.equal(updateHostService(dir, 1234, { url: "http://127.0.0.1:4174/" }), true);
	assert.deepEqual(readHostService(dir), { ...record(1234), url: "http://127.0.0.1:4174/" });
	assert.equal(fs.statSync(path.join(dir, HOST_SERVICE_FILE)).mode & 0o777, 0o600);
});

test("[handover] only the process started to replace another is told so, and it is not a service manager's", () => {
	const saved = { succeeds: process.env.PI_LOOPS_SUCCEEDS, managed: process.env.PI_LOOPS_HOST_MANAGED };
	try {
		delete process.env.PI_LOOPS_SUCCEEDS;
		delete process.env.PI_LOOPS_HOST_MANAGED;
		assert.equal(hostCommand({ dir: "/x", packageDir: "/p", succeeds: 4242 }).env.PI_LOOPS_SUCCEEDS, "4242");
		assert.equal("PI_LOOPS_SUCCEEDS" in hostCommand({ dir: "/x", packageDir: "/p" }).env, false);
		// A process that inherited the variable (the caller's environment has it) does not pass it on.
		process.env.PI_LOOPS_SUCCEEDS = "7";
		assert.equal("PI_LOOPS_SUCCEEDS" in hostCommand({ dir: "/x", packageDir: "/p" }).env, false, "a start that replaces nothing");
		assert.equal(hostCommand({ dir: "/x", packageDir: "/p", succeeds: 4242 }).env.PI_LOOPS_SUCCEEDS, "4242", "the option, not what was inherited");
		// Started by a process that `pi-loops start --foreground` runs, the successor is detached all the same.
		process.env.PI_LOOPS_HOST_MANAGED = "foreground";
		assert.equal("PI_LOOPS_HOST_MANAGED" in hostCommand({ dir: "/x", packageDir: "/p", succeeds: 4242 }).env, false);
		assert.equal(hostCommand({ dir: "/x", packageDir: "/p" }).env.PI_LOOPS_HOST_MANAGED, "foreground", "any other start keeps its environment as it was");
	} finally {
		for (const [key, value] of [["PI_LOOPS_SUCCEEDS", saved.succeeds], ["PI_LOOPS_HOST_MANAGED", saved.managed]] as const) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

test("the background process's command line runs the entry through pi's resolver, in the loops directory", () => {
	const cmd = hostCommand({ dir: "/home/u/.pi/agent/loops", packageDir: "/pkg", piPackage: "/pi", node: "/usr/bin/node", nodeVersion: "v24.0.0" });
	assert.equal(cmd.node, "/usr/bin/node");
	assert.deepEqual(cmd.args, ["--import", pathToFileURL("/pkg/src/register-pi.mjs").href, "/pkg/src/host-entry.mjs"]);
	assert.equal(cmd.env.PI_LOOPS_DIR, "/home/u/.pi/agent/loops");
	assert.equal(cmd.env.PI_LOOPS_PI_PACKAGE, "/pi");
	// It runs in $HOME: a relative PI_LOOPS_DIR would name another directory there, whose process no window ever finds.
	assert.equal(hostCommand({ dir: "loops", packageDir: "/pkg", node: "/usr/bin/node", nodeVersion: "v24.0.0" }).env.PI_LOOPS_DIR, path.resolve("loops"));
});

test("three crashes at one window's pace pause the host for half an hour, longer each time in a row, or until a person starts it", () => {
	const dir = tmp("pi-loops-host-");
	const t0 = Date.parse("2026-10-29T12:00:00Z");
	// A single window respawns on its 30 s tick: three crashes take about a minute and a half.
	for (const dt of [0, 30_000, 60_000]) recordCrash(dir, "boom", t0 + dt);
	const spawns = readSpawnLog(dir);
	assert.ok(spawns.pausedAt, "the budget ran out");
	const automation = { loops: 1, rules: 0, pushServers: 0 };
	const paused = decideEnsure(base({ automation, spawns, now: t0 + 90_000 }));
	assert.equal(paused.kind, "none");
	assert.match((paused as any).reason, /^paused: pi-loops stopped unexpectedly 3 times within 5 minutes/);
	assert.match((paused as any).reason, /it tries again at .*, or \/pi-loops start resumes it now$/);
	// A shell has no slash commands: `pi-loops status` names `pi-loops start`, which a shell can run.
	assert.match(crashPauseText(spawns, "pi-loops start"), /\d, or pi-loops start resumes it now$/);
	assert.equal(decideEnsure(base({ automation, spawns, now: t0 + 60_000 + 29 * 60_000 })).kind, "none", "still paused at 29 minutes");
	// It used to stay paused until a person came back: every project's loops stopped overnight for one bad one.
	assert.deepEqual(decideEnsure(base({ automation, spawns, now: t0 + 60_000 + 30 * 60_000 })), { kind: "spawn" }, "after half an hour it tries again on its own");
	assert.deepEqual(decideEnsure(base({ automation, spawns, now: t0 + 90_000, asked: true })), { kind: "spawn" }, "/pi-loops start overrides it");
	// Crashing again as soon as it is back: the next pause is twice as long.
	const back = t0 + 60_000 + 30 * 60_000;
	for (const dt of [0, 30_000, 60_000]) recordCrash(dir, "boom", back + dt);
	const again = readSpawnLog(dir);
	assert.equal(again.pauses, 2);
	assert.equal(decideEnsure(base({ automation, spawns: again, now: back + 60_000 + 59 * 60_000 })).kind, "none", "an hour this time");
	assert.deepEqual(decideEnsure(base({ automation, spawns: again, now: back + 60_000 + 60 * 60_000 })), { kind: "spawn" });
	clearCrashes(dir);
	assert.deepEqual([readSpawnLog(dir).crashes, readSpawnLog(dir).pausedAt, readSpawnLog(dir).pauses], [undefined, undefined, undefined]);
	const spread = tmp("pi-loops-host-");
	for (const dt of [0, 400_000, 800_000]) recordCrash(spread, "boom", t0 + dt);
	assert.equal(readSpawnLog(spread).pausedAt, undefined, "crashes far apart do not pause it");
});

test("an older client does not start its old host while the newer one that asked for the upgrade lives", () => {
	const automation = { loops: 1, rules: 0, pushServers: 0 };
	const upgrader = { pid: 4242, version: "1.1.0" };
	assert.deepEqual(decideEnsure(base({ automation, upgrader: { ...upgrader, alive: true } })), { kind: "none", why: "newer", reason: "a newer pi-loops (pid 4242) is already running" });
	assert.deepEqual(decideEnsure(base({ automation, upgrader: { ...upgrader, alive: false } })), { kind: "spawn" }, "once it is gone, the older one starts its own");
	assert.deepEqual(decideEnsure(base({ automation, myVersion: "1.1.0", upgrader: { ...upgrader, alive: true } })), { kind: "spawn" }, "the same version is not held back");
});

test("an unanswered socket evicts only a host whose heartbeat stopped too", () => {
	const third = { failures: 2, probeOk: false, fromTick: true, pidMatches: true };
	assert.deepEqual(decideEviction({ ...third, heartbeatFresh: true }), { failures: 3, evict: false, channelBroken: true }, "running, channel broken: left alone");
	assert.deepEqual(decideEviction({ ...third, heartbeatFresh: false }), { failures: 0, evict: true });
	const now = Date.parse("2026-10-29T12:00:00Z");
	assert.equal(heartbeatFresh({ tickAt: "2026-10-29T11:59:00Z" }, now), true);
	assert.equal(heartbeatFresh({ tickAt: "2026-10-29T11:58:00Z" }, now), false);
	assert.equal(heartbeatFresh({}, now), false);
});

test("a record naming a dead host counts as a crash once and is cleared", async () => {
	const dir = tmp("pi-loops-host-");
	const { spawnSync } = await import("node:child_process");
	const dead = spawnSync("true").pid!;
	claimHostService(dir, record(dead), () => false);
	await ensureHost({ dir, packageDir: "/nowhere", automation: { loops: 0, rules: 0, pushServers: 0 }, auto: true, stopped: false, myVersion: "1.0.0" });
	assert.equal(readHostService(dir), undefined, "the stale record is gone");
	assert.equal(readSpawnLog(dir).crashes?.length, 1);
	await ensureHost({ dir, packageDir: "/nowhere", automation: { loops: 0, rules: 0, pushServers: 0 }, auto: true, stopped: false, myVersion: "1.0.0" });
	assert.equal(readSpawnLog(dir).crashes?.length, 1, "and is not counted twice");
	// Several windows finding the same dead record at once: only the one that removes it counts it.
	claimHostService(dir, record(dead), () => false);
	assert.equal(removeHostService(dir, dead), true);
	assert.equal(removeHostService(dir, dead), false, "the second finder removes nothing, so counts nothing");
});

test("a new host that claims over a dead host's record counts that crash", async () => {
	const dir = tmp("pi-loops-host-");
	const { spawnSync } = await import("node:child_process");
	claimHostService(dir, record(spawnSync("true").pid!), () => false);
	claimHostService(dir, record(process.pid), () => false);
	assert.equal(readSpawnLog(dir).crashes?.length, 1);
});

test("under bun the host runs on the node found on PATH", { skip: process.platform === "win32" && "POSIX PATH fixture" }, () => {
	const pathEnv = ["/opt/bun/bin", "/usr/local/bin", "/usr/bin"].join(":");
	assert.equal(nodeOnPath(pathEnv, (f) => f === "/usr/local/bin/node" || f === "/usr/bin/node"), "/usr/local/bin/node");
	assert.equal(nodeOnPath(pathEnv, () => false), undefined);
	assert.equal(nodeOnPath(["node_modules/.bin", ".", "", "/usr/bin"].join(":"), () => true), "/usr/bin/node", "a relative entry would run a project's binary: skipped");
	// `bun run`, `npx` and direnv put absolute project paths on PATH too: those are the project's binaries as well.
	assert.equal(nodeOnPath(["/work/repo/node_modules/.bin", "/work/repo/bin", "/home/u/x/node_modules/.bin", "/usr/bin"].join(":"), () => true, "/work/repo"), "/usr/bin/node", "inside the project, or any node_modules: skipped");
	// From a subdirectory, the project's root `bin` (direnv's `PATH_add bin`) and a symlink to it are the project's too.
	const repo = tmp("pi-loops-repo-");
	fs.mkdirSync(path.join(repo, ".git"));
	fs.mkdirSync(path.join(repo, "bin"));
	fs.mkdirSync(path.join(repo, "sub"));
	const link = path.join(tmp("pi-loops-link-"), "bin");
	fs.symlinkSync(path.join(repo, "bin"), link);
	assert.equal(nodeOnPath([path.join(repo, "bin"), link, "/usr/bin"].join(":"), () => true, path.join(repo, "sub")), "/usr/bin/node", "the repository root, and a link into it: skipped");
	const home = os.homedir();
	assert.equal(nodeOnPath([path.join(home, ".nvm", "versions", "node", "v24", "bin")].join(":"), () => true, home), path.join(home, ".nvm", "versions", "node", "v24", "bin", "node"), "opened in the home directory: that is no project, and nvm lives there");
});

test("on Windows the node on PATH is node.exe before a file named node", { skip: process.platform !== "win32" && "Windows executable name" }, () => {
	const dir = "C:\\nodejs-test";
	const exe = path.join(dir, "node.exe");
	const plain = path.join(dir, "node");
	const pathEnv = [dir, "C:\\other"].join(path.delimiter);
	assert.equal(nodeOnPath(pathEnv, (f) => f === exe || f === plain), exe);
	assert.equal(nodeOnPath(pathEnv, (f) => f === plain), plain, "a file named node is still accepted when node.exe is not there");
});

test("a pi in a single executable application that embeds node starts what it runs on the node found on PATH, never on its own binary", () => {
	// Raft's agent runner is one: its binary runs only its own script, so `<it> <entry>` fails with
	// `unknown command`. A pi-loops loaded there once wrote that binary into the launcher.
	const sea = { execPath: "/home/u/.local/bin/raft-computer", version: "v24.22.3", notNode: "a single executable application" } as const;
	const probe = (file: string) => (file === "/opt/test-node/bin/node" ? "v22.9.0" : "");
	assert.deepEqual(scriptNode(sea, () => "/opt/test-node/bin/node", probe), { node: "/opt/test-node/bin/node", version: "v22.9.0" });
	assert.throws(() => scriptNode(sea, () => undefined, probe), /pi is running under a single executable application with no node on PATH/);
	assert.throws(() => scriptNode(sea, () => "/opt/test-node/bin/fake", probe), /does not answer like node/);
	assert.deepEqual(scriptNode({ execPath: "/usr/bin/node", version: "v24.1.0" }, () => assert.fail("node runs scripts itself"), probe), { node: "/usr/bin/node", version: "v24.1.0" });
	// The test runs under node, which is neither.
	assert.equal(thisRuntime().notNode, undefined);
	assert.equal(thisRuntime().execPath, process.execPath);
	assert.equal(thisRuntime({}, true).notNode, "a single executable application");
	assert.equal(thisRuntime({ bun: "1.2.0" }, false).notNode, "bun");
	const dir = tmp("pi-loops-host-");
	// The background it would start runs on the node on PATH: the one that runs this test.
	const { node } = hostCommand({ dir, packageDir: dir, runtime: sea });
	assert.equal(node, fs.realpathSync(nodeOnPath()!));
});

test("[host-state] what a window says of the background after each answer of ensureHost: cleared, a failed start, a pause, or as it was", async () => {
	const { nextHostState, decideEnsure } = await import("../src/host-control.ts");
	const was = { kind: "channel-broken" as const, detail: "d" };
	const err = () => "it exited";
	const none = (over: object) => decideEnsure({ auto: true, stopped: false, envOff: false, now: Date.now(), spawns: { attempts: [] }, myVersion: "0.23.0", automation: { loops: 1, rules: 0, pushServers: 0 }, ...over } as never);
	assert.equal(nextHostState(was, { action: { kind: "spawn" }, pid: 9 }, err), was, "a start not waited on is the next window's to see");
	assert.equal(nextHostState(was, { action: { kind: "spawn" }, pid: 9, up: true }, err), undefined);
	assert.deepEqual(nextHostState(undefined, { action: { kind: "spawn" }, up: false }, err), { kind: "start-failed", detail: "it exited" });
	assert.equal(nextHostState(was, { action: { kind: "upgrade" } }, err), was);
	for (const over of [{ host: { version: "0.23.0" } }, { host: { version: "0.22.0", followsMine: true } }, { automation: { loops: 0, rules: 0, pushServers: 0 } }, { upgrader: { pid: 4242, version: "9.0.0", alive: true } }]) assert.equal(nextHostState(was, { action: none(over) }, err), undefined, JSON.stringify(over));
	assert.deepEqual(nextHostState(undefined, { action: none({ spawns: { attempts: [], notBefore: "2099-01-01T00:00:00Z" } }) }, err), { kind: "start-failed", detail: "it exited" }, "a backoff is a start that failed");
	const crashes = Array.from({ length: 3 }, () => new Date().toISOString());
	const paused = none({ spawns: { attempts: [], crashes, pausedAt: new Date().toISOString() } });
	assert.equal(paused.kind === "none" && paused.why, "paused");
	const detail = nextHostState(undefined, { action: paused }, err);
	assert.equal(detail?.kind, "crash-paused");
	assert.match(detail!.detail, /^pi-loops stopped unexpectedly 3 times within 5 minutes — see .*, or \/pi-loops start resumes it now$/, "the pause's own words, without the reason's `paused: `");
	const starting = { attempts: [{ at: new Date().toISOString(), by: 1 }] };
	for (const over of [{ envOff: true }, { stopped: true }, { spawns: starting }]) assert.equal(nextHostState(was, { action: none(over) }, err), was, `${JSON.stringify(over)} says nothing of the background's state`);
	assert.equal(none({ spawns: starting }).kind === "none" && (none({ spawns: starting }) as { why: string }).why, "starting", "the control: a start in progress");
});

test("[no-page-coming] after ensureHost, a page is waited for while pi-loops runs, hands over, was started or is being started; anything else is said at once", async () => {
	const { noPageComing, decideEnsure } = await import("../src/host-control.ts");
	const none = (over: object) => decideEnsure({ auto: true, stopped: false, envOff: false, now: Date.now(), spawns: { attempts: [] }, myVersion: "0.23.0", automation: { loops: 1, rules: 0, pushServers: 0 }, ...over } as never);
	assert.equal(noPageComing({ action: none({ host: { version: "0.23.0" } }) }), undefined, "running");
	assert.equal(noPageComing({ action: none({ host: { version: "0.22.0", followsMine: true } }) }), undefined, "hands over");
	assert.equal(noPageComing({ action: none({ spawns: { attempts: [{ at: new Date().toISOString(), by: 1 }] } }) }), undefined, "a window is starting it");
	assert.equal(noPageComing({ action: { kind: "spawn" } }), undefined, "started");
	assert.equal(noPageComing({ action: none({ envOff: true }) }), "PI_LOOPS_HOST=off");
	assert.equal(noPageComing({ action: { kind: "spawn" }, error: "no node" }), "no node", "a failed start says why");
});

test("[live-host-service] ensureHost takes a record naming the process that asks as stale, as liveHostService does: pi-loops start does not take it for the background", async () => {
	const { ensureHost, hostServiceAlive, readHostService, readSpawnLog, HOST_SERVICE_FILE } = await import("../src/host-control.ts");
	const dir = tmp("pi-loops-ensure-own-");
	// The record's entry is a word of this process's own command line, so the process table alone reads it as live.
	// Read the way commandHas reads it: /proc where there is one, else the line `ps` prints (on macOS it
	// shows argv as the process was started, which need not be node's absolute process.argv[1]).
	let entry: string;
	try {
		entry = fs.readFileSync("/proc/self/cmdline", "utf8").split("\0").filter(Boolean).at(-1)!;
	} catch {
		const { execFileSync } = await import("node:child_process");
		entry = execFileSync("ps", ["-o", "command=", "-p", String(process.pid)], { encoding: "utf8" }).trim().split(/\s+/).at(-1)!;
	}
	fs.writeFileSync(path.join(dir, HOST_SERVICE_FILE), JSON.stringify({ v: 1, pid: process.pid, startedAt: new Date().toISOString(), version: "1.0.0", entry, node: "node", dir, socket: "", token: "t", managed: "spawned" }));
	assert.equal(hostServiceAlive(JSON.parse(fs.readFileSync(path.join(dir, HOST_SERVICE_FILE), "utf8"))), true, "the control: by the process table alone, the record is live");
	await ensureHost({ dir, packageDir: "/nowhere", automation: { loops: 0, rules: 0, pushServers: 0 }, auto: true, stopped: false, myVersion: "1.0.0" });
	assert.equal(readHostService(dir), undefined, "the stale record is gone");
	assert.equal(readSpawnLog(dir).crashes?.length, 1);
});
