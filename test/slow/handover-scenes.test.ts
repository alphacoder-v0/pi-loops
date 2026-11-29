/**
 * The background follows its own copy on disk, with real processes (src/handover.ts, src/host.ts).
 *
 * Each scene copies `package.json` and `src/` to a temporary directory, starts pi-loops in the
 * background from that copy with a loops directory and an agent directory of its own, and changes
 * the copy. The `handover` request starts the look, so no scene waits for the tick or for the copy
 * to be quiet: that rule is in test/handover.test.ts. Two scenes would wait out a timer of the
 * product, the minute a newer copy has to get ready and the 10 s of `start --foreground`: each
 * writes a smaller number into its copy before anything starts from it (`timer`), and
 * test/handover.test.ts holds the numbers that ship. Every wait is on a condition, for about three
 * times as long as a passing run takes, and fails at once when the log or a process that ended
 * shows that the condition will never hold. No model is asked anything: there is no loop, and the
 * default model is one that does not exist.
 *
 * They start real processes, so they run in `npm run test:slow`, not in `npm test`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { tmp } from "../tmp.ts";
import { askingLine, handedLine, handoverLine, leavingForLine, readyLine, tookOverLine } from "../../src/handover.ts";
import { HOST_SERVICE_FILE, type HostServiceRecord, hostServiceAlive, readHostService, readSpawnLog, spawnHost } from "../../src/host-control.ts";
import { type HostSnapshot, askHost, hostSocketPath, ownedSocket } from "../../src/host-control-channel.ts";
import { pidAlive } from "../../src/lock.ts";
import { piPackage } from "../../src/pi-resolver.mjs";
import { readUiPrefs } from "../../src/ui-prefs.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
/** The version this checkout states, and the one after it. */
const BASE: string = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")).version;
const NEXT = (() => {
	const [major, minor, patch] = BASE.split(".").map(Number);
	return `${major}.${minor}.${patch + 1}`;
})();
const skip = process.platform === "win32" ? "POSIX signals" : false;

/** What the two scenes that would wait out a timer of the product write into their copy. */
const SUCCESSOR_START_MS = 3_000;
const FOREGROUND_MIN_MS = 2_000;

// How long a wait may last: about three times what a passing run takes on a machine that does
// nothing else, and that times the load for each core, as the budget of scripts/test.mjs is.
const LOAD = Math.max(1, os.loadavg()[0] / os.availableParallelism());
/** A start of pi-loops from the copy, until it holds the record or has said why not: 1.5 s, and 4.5 s through jiti. */
const STARTS_MS = 15_000 * LOAD;
/** A request is answered, and a process that was asked to leave is gone: half a second. */
const SOON_MS = 5_000 * LOAD;

interface World {
	/** The copy pi-loops is loaded from. */
	copy: string;
	dir: string;
	env: Record<string, string>;
}

/**
 * A copy of this checkout, a loops directory and an agent directory. `npm`: the copy sits under
 * `node_modules/<name>`, where an npm install puts it and where Node strips no types, so it loads
 * through pi's jiti (src/ts-entry.mjs).
 */
function world(layout: "checkout" | "npm" = "checkout"): World {
	const root = tmp("pi-loops-handover-");
	const copy = layout === "npm" ? path.join(root, "npm", "node_modules", "@alphacoder-v0", "pi-loops") : path.join(root, "copy");
	fs.mkdirSync(copy, { recursive: true });
	fs.copyFileSync(path.join(REPO, "package.json"), path.join(copy, "package.json"));
	fs.cpSync(path.join(REPO, "src"), path.join(copy, "src"), { recursive: true });
	const dir = path.join(root, "loops");
	fs.mkdirSync(dir);
	return { copy, dir, env: { PI_LOOPS_DIR: dir, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_HOST_MODEL: "fake/fake-model", PI_LOOPS_PI_PACKAGE: piPackage() } };
}

/**
 * A smaller number for one of the product's timers, written into the copy before anything starts
 * from it. The shipped line must be there exactly once: a constant that moved fails here, and not as
 * a scene that waits the shipped time.
 */
function timer(w: World, shipped: string, ms: number): void {
	const file = path.join(w.copy, "src", "handover.ts");
	const source = fs.readFileSync(file, "utf8");
	assert.equal(source.split(shipped).length - 1, 1, `src/handover.ts has "${shipped}" exactly once`);
	fs.writeFileSync(file, source.replace(shipped, `${shipped.slice(0, shipped.indexOf("=") + 1)} ${ms};`));
}

/** `fn` with the world's environment in this process's: `spawnHost` hands its own environment on. */
function inEnv<T>(w: World, fn: () => T): T {
	const saved = Object.keys(w.env).map((key) => [key, process.env[key]] as const);
	Object.assign(process.env, w.env);
	try {
		return fn();
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

const logOf = (w: World): string => {
	try {
		return fs.readFileSync(path.join(w.dir, "host.log"), "utf8");
	} catch {
		return ""; // nothing has written yet
	}
};

/** Why a wait will never see what it waits for, or nothing while it still may. */
type Lost = () => string | undefined | false;

/**
 * Wait for `look` to answer something, `ms` at most, and say what was waited for and what the log
 * holds when it does not. `lost` ends the wait at once: what it waits for cannot come any more.
 */
async function until<T>(what: string, w: World, look: () => T | undefined | false | Promise<T | undefined | false>, ms: number, lost?: Lost): Promise<T> {
	for (const deadline = Date.now() + ms; ; ) {
		const got = await look();
		if (got) return got;
		const why = lost?.();
		// What it waits for may have come between the two looks.
		if (why) return (await look()) || assert.fail(`${what}: ${why}; host.log:\n${logOf(w)}`);
		if (Date.now() > deadline) assert.fail(`${what}: not within ${ms / 1000} s; host.log:\n${logOf(w)}`);
		await new Promise((r) => setTimeout(r, 50));
	}
}

/** A process that was started has ended, by its pid or as a child of this one. */
const gone = (p: number | ChildProcess): boolean => (typeof p === "number" ? !pidAlive(p) : p.exitCode !== null || p.signalCode !== null);

/**
 * The background as its record names it, once it answers on its control socket. `not`: the record
 * names another process than this one, which a hand-over that failed will never bring. `started`:
 * the process this test started, or the command that runs it; once it has ended nothing gets there.
 */
async function up(w: World, opts: { not?: number; started?: number | ChildProcess } = {}): Promise<{ rec: HostServiceRecord; snap: HostSnapshot }> {
	const { not, started } = opts;
	const rec = await until(
		not === undefined ? "pi-loops recorded itself" : `another process than pid ${not} holds the record`,
		w,
		() => {
			const now = readHostService(w.dir);
			return now && now.pid !== not && hostServiceAlive(now) ? now : undefined;
		},
		STARTS_MS,
		() => (not !== undefined && logOf(w).includes("is installed but did not start") && "the newer version did not start") || (started !== undefined && gone(started) && "the process that was started has ended"),
	);
	const snap = await until(
		`pid ${rec.pid} answers`,
		w,
		async () => {
			const answer = await askHost(w.dir, { op: "status" });
			return answer?.ok && answer.snapshot?.pid === rec.pid ? answer.snapshot : undefined;
		},
		SOON_MS,
		() => gone(rec.pid) && `pid ${rec.pid} has ended`,
	);
	return { rec, snap };
}

function setVersion(w: World, version: unknown): void {
	const file = path.join(w.copy, "package.json");
	fs.writeFileSync(file, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), version }, null, 2)}\n`);
}

/** Each of `parts` is in the log, after the one before it. */
function inOrder(w: World, parts: string[]): void {
	const log = logOf(w);
	let from = 0;
	for (const part of parts) {
		const at = log.indexOf(part, from);
		assert.ok(at >= 0, `host.log has "${part}" after what came before it:\n${log}`);
		from = at + part.length;
	}
}

/** The scene is over: whatever runs for its loops directory leaves. test/tmp.ts ends what is left. */
async function end(w: World, ...others: ChildProcess[]): Promise<void> {
	const rec = readHostService(w.dir);
	if (rec && pidAlive(rec.pid)) {
		await askHost(w.dir, { op: "stop" });
		for (const deadline = Date.now() + SOON_MS; pidAlive(rec.pid) && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 50));
		if (pidAlive(rec.pid)) process.kill(rec.pid, "SIGKILL");
	}
	for (const child of others) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

for (const layout of ["checkout", "npm"] as const) {
	const how = layout === "npm" ? "a copy under node_modules, loaded through pi's jiti as an npm install is" : "a copy Node loads by itself, as a checkout or a git install is";
	test(`[handover] a newer version on disk takes over: the old process leaves only when the new one asks, and nothing is counted or marked (${how})`, { timeout: 120_000, skip }, async () => {
		const w = world(layout);
		const first = inEnv(w, () => spawnHost({ dir: w.dir, packageDir: w.copy }));
		try {
			const old = await up(w, { started: first });
			assert.equal(old.rec.pid, first);
			assert.equal(old.snap.version, BASE);
			assert.equal(old.snap.handover, undefined);

			setVersion(w, NEXT);
			assert.deepEqual(await askHost(w.dir, { op: "handover" }), { ok: true, handover: "go" });
			const now = await up(w, { not: first });
			assert.equal(now.rec.version, NEXT);
			assert.equal(now.rec.managed, "spawned");
			assert.equal(now.snap.version, NEXT);
			await until("the old process is gone", w, () => gone(first), SOON_MS);

			inOrder(w, [
				handoverLine({ kind: "go", version: NEXT }, BASE, first)!,
				askingLine({ pid: first, version: BASE }, NEXT),
				"a newer pi-loops asked this process to make way; leaving",
				"pi-loops stopped (exit 0)",
				`pi-loops ${NEXT} started (pid ${now.rec.pid}, `,
				tookOverLine({ pid: first, version: BASE }),
			]);
			assert.equal(logOf(w).includes("did not start"), false);
			// Every window hears of it once, also one whose code is older than the hand-over.
			assert.deepEqual((now.snap.notices ?? []).map((n) => n.text), [handedLine(NEXT, BASE)]);
			// Not a restart by a person, and not a crash: no mark, no count, and nothing holds older clients back any more.
			const spawns = readSpawnLog(w.dir);
			assert.deepEqual(spawns.crashes ?? [], []);
			assert.equal(spawns.upgradedBy, undefined);
			assert.deepEqual(spawns.attempts, []);
			assert.equal(readUiPrefs(w.dir).host, undefined, "neither stopped nor started");
			// The copy it runs is the copy on disk now: nothing to hand over.
			assert.deepEqual(await askHost(w.dir, { op: "handover" }), { ok: true, handover: "none" });
		} finally {
			await end(w);
		}
	});
}

test("[handover] a newer copy that does not load, or that this pi is too old for, leaves the old process running and says why; repaired, it takes over", { timeout: 180_000, skip }, async () => {
	const w = world();
	const first = inEnv(w, () => spawnHost({ dir: w.dir, packageDir: w.copy }));
	const failures = () => logOf(w).split("\n").filter((l) => l.includes("is installed but did not start ("));
	// The old process says each failure. It says none once it has ended, or once the newer version runs.
	const lost: Lost = () => (gone(first) && "the old process has ended") || (logOf(w).includes("took over from") && "the newer version took over");
	const stillFirst = async (why: RegExp) => {
		const { rec, snap } = await up(w, { started: first });
		assert.equal(rec.pid, first, "the same process holds the record");
		assert.equal(snap.version, BASE, "and answers");
		assert.equal(snap.handover?.failed, true);
		assert.match(snap.handover!.line, why);
		return snap;
	};
	try {
		await up(w, { started: first });
		// A tree left half-written: the version says newer, a module is not there.
		const push = path.join(w.copy, "src", "push.ts");
		const pushSource = fs.readFileSync(push);
		fs.rmSync(push);
		setVersion(w, NEXT);
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), { ok: true, handover: "go" });
		await until("the old process says the newer one did not start", w, () => failures().length === 1, STARTS_MS, lost);
		// Its own error, not its exit status: the person does not have to open the log to know.
		const said = new RegExp(`pi-loops ${NEXT.replaceAll(".", "\\.")} is installed but did not start \\(.*push\\.ts.*\\); pi-loops ${BASE.replaceAll(".", "\\.")} keeps running in the background and tries it again at \\d\\d:\\d\\d\\. See host\\.log; \`pi-loops upgrade\` or \`pi update --extensions\` installs it again$`);
		assert.match(failures()[0], said);
		const snap = await stillFirst(new RegExp(`^pi-loops ${NEXT.replaceAll(".", "\\.")} is installed but did not start \\(.*push\\.ts.*\\); ${BASE.replaceAll(".", "\\.")} keeps running; next try \\d\\d:\\d\\d$`));
		assert.equal(snap.notices?.length, 1, "every window is told");
		assert.match(snap.notices![0].text, said);
		assert.equal(logOf(w).includes("asking pi-loops"), false, "the newer one asked nothing");

		// Whole again, but for a pi newer than this one: the sentence the extension says to an old pi.
		fs.writeFileSync(push, pushSource);
		const floor = path.join(w.copy, "src", "pi-floor.ts");
		const floorSource = fs.readFileSync(floor, "utf8");
		const raised = floorSource.replace(/export const PI_MIN_VERSION = "[^"]+";/, 'export const PI_MIN_VERSION = "999.0.0";');
		assert.notEqual(raised, floorSource);
		fs.writeFileSync(floor, raised);
		// Asked again by an installer, it does not wait out the backoff.
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), { ok: true, handover: "go" });
		await until("the old process says so a second time", w, () => failures().length === 2, STARTS_MS, lost);
		assert.match(failures()[1], /did not start \(pi-loops needs pi 999\.0\.0 or newer and this is pi \d+\.\d+\.\d+[^)]*: upgrade pi \(`pi update`, or `npm i -g @earendil-works\/pi-coding-agent`\)\); pi-loops /);
		await stillFirst(/did not start \(pi-loops needs pi 999\.0\.0 or newer and this is pi /);
		assert.deepEqual(readSpawnLog(w.dir).crashes ?? [], [], "a start that failed before its claim is no crash");

		// Repaired: the same request hands over.
		fs.writeFileSync(floor, floorSource);
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), { ok: true, handover: "go" });
		const now = await until(
			"the repaired version holds the record",
			w,
			() => {
				const rec = readHostService(w.dir);
				return rec && rec.pid !== first && hostServiceAlive(rec) ? rec : undefined;
			},
			STARTS_MS,
			() => failures().length > 2 && "it did not start, a third time",
		);
		assert.equal(now.version, NEXT);
		await until("the old process is gone", w, () => gone(first), SOON_MS);
		assert.equal(failures().length, 2);
		inOrder(w, [askingLine({ pid: first, version: BASE }, NEXT), tookOverLine({ pid: first, version: BASE })]);
	} finally {
		await end(w);
	}
});

test("[handover] the same version with other files, a lower version and a copy that cannot be read start nothing, whoever asks", { timeout: 90_000, skip }, async () => {
	const w = world();
	const first = inEnv(w, () => spawnHost({ dir: w.dir, packageDir: w.copy }));
	try {
		await up(w, { started: first });
		const none = { ok: true, handover: "none" };
		// Written again: the file's time is new, the version is not.
		setVersion(w, BASE);
		fs.appendFileSync(path.join(w.copy, "src", "push.ts"), "\n// changed\n");
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), none, "the same version");
		setVersion(w, "0.0.1");
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), none, "a downgrade");
		setVersion(w, "newest");
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), none, "a version that is none");
		fs.writeFileSync(path.join(w.copy, "package.json"), '{ "name": "@alphacoder-v0/pi-loops", "vers');
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), none, "a package.json in the middle of a write");
		const { rec, snap } = await up(w, { started: first });
		assert.equal(rec.pid, first);
		assert.equal(snap.handover, undefined);
		assert.equal(/is installed|is being installed/.test(logOf(w)), false, `nothing was started and nothing said:\n${logOf(w)}`);
	} finally {
		await end(w);
	}
});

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
	const w = world();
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
	const w = world();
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

test("[handover] a newer copy that hangs before it is ready is stopped when its time to get ready is over, and the old process stays and says so", { timeout: 120_000, skip }, async () => {
	const w = world();
	// The minute a copy has, as 3 s in this one.
	timer(w, "export const SUCCESSOR_START_MS = 60_000;", SUCCESSOR_START_MS);
	const first = inEnv(w, () => spawnHost({ dir: w.dir, packageDir: w.copy }));
	try {
		await up(w, { started: first });
		// The newer copy never gets to its claim.
		const hostTs = path.join(w.copy, "src", "host.ts");
		const source = fs.readFileSync(hostTs, "utf8");
		const hangs = source.replace("const agentDir = getAgentDir();", "await new Promise((r) => setTimeout(r, 600_000));\nconst agentDir = getAgentDir();");
		assert.notEqual(hangs, source);
		fs.writeFileSync(hostTs, hangs);
		setVersion(w, NEXT);
		const asked = Date.now();
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), { ok: true, handover: "go" });
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), { ok: true, handover: "under way" }, "a second request starts no second copy");
		const late = `pi-loops ${NEXT} is installed but did not start (not ready within ${SUCCESSOR_START_MS / 1000} s); pi-loops ${BASE} keeps running in the background`;
		await until(
			"the old process says the newer one was not ready in time",
			w,
			() => logOf(w).includes(late),
			SUCCESSOR_START_MS + SOON_MS,
			() => (gone(first) && "the old process has ended") || (logOf(w).split("\n").some((l) => l.includes("is installed but did not start (") && !l.includes(late)) && "it gives another reason") || (logOf(w).includes("took over from") && "the newer version took over"),
		);
		assert.ok(Date.now() - asked >= SUCCESSOR_START_MS, "not before its time was over");
		const { rec, snap } = await up(w, { started: first });
		assert.equal(rec.pid, first);
		assert.equal(snap.handover?.failed, true);
		// The copy that hung is gone: nothing of it is left to claim later.
		const strays = () => fs.readdirSync("/proc").filter((p) => /^\d+$/.test(p) && Number(p) !== first).filter((p) => {
			try {
				return fs.readFileSync(`/proc/${p}/cmdline`, "utf8").includes(path.join(w.copy, "src", "host-entry.mjs"));
			} catch {
				return false; // ended while this looked
			}
		});
		if (fs.existsSync("/proc/self/cmdline")) await until("the copy that hung has ended", w, () => strays().length === 0, SOON_MS);
	} finally {
		await end(w);
	}
});

test("[handover] a person's pi-loops stop during the hand-over wins: nothing runs afterwards, and the stop is still marked", { timeout: 120_000, skip }, async () => {
	const w = world();
	const first = inEnv(w, () => spawnHost({ dir: w.dir, packageDir: w.copy }));
	try {
		await up(w, { started: first });
		setVersion(w, NEXT);
		assert.deepEqual(await askHost(w.dir, { op: "handover" }), { ok: true, handover: "go" });
		// The command a person types, while the newer version is still starting.
		const stop = spawn(process.execPath, [path.join(w.copy, "src", "cli-entry.mjs"), "stop"], { env: { ...process.env, ...w.env }, stdio: ["ignore", "pipe", "pipe"] });
		let said = "";
		stop.stdout!.on("data", (d) => (said += d));
		stop.stderr!.on("data", (d) => (said += d));
		await until("pi-loops stop has ended", w, () => gone(stop), SOON_MS);
		assert.equal(stop.exitCode, 0, said);
		assert.equal(pidAlive(first), false, "the old process left at once");
		// The newer one gets to its claim, finds the stop, and leaves.
		await until("the newer version found the stop", w, () => logOf(w).includes("pi-loops was stopped by hand while it started; leaving"), STARTS_MS, () => logOf(w).includes(`pi-loops ${NEXT} started`) && "it runs");
		await until("no record is left", w, () => readHostService(w.dir) === undefined, SOON_MS);
		assert.equal(readUiPrefs(w.dir).host, "stopped");
		assert.equal(logOf(w).includes(`pi-loops ${NEXT} started`), false, logOf(w));
		assert.equal(await askHost(w.dir, { op: "status" }, 500), undefined, "nothing answers");
		assert.deepEqual(readSpawnLog(w.dir).crashes ?? [], []);
	} finally {
		await end(w);
	}
});
