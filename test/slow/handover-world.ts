/**
 * What the scenes of the hand-over share (test/slow/handover-*.test.ts): the background follows its
 * own copy on disk, with real processes (src/handover.ts, src/host.ts).
 *
 * Each scene copies `package.json` and `src/` to a temporary directory, starts pi-loops in the
 * background from that copy with a loops directory and an agent directory of its own, and changes
 * the copy. The copy is where an installer puts it, under `node_modules` and with no `.git`: the
 * background follows no other copy, and one scene holds that a checkout is not followed. The
 * `handover` request starts the look, so no scene waits for the tick or for the copy to be quiet:
 * that rule is in test/handover.test.ts. Some scenes would wait out a timer of the product, the
 * minute a newer copy has to get ready (and the 10 s after it) and the 10 s of `start
 * --foreground`: each writes another number into its copy before anything starts from it
 * (`timer`), and test/handover.test.ts holds the numbers that ship. Every wait is on a condition,
 * for about three times as long as a passing run takes, and fails at once when the log or a process
 * that ended shows that the condition will never hold. No model is asked anything: there is no
 * loop, and the default model is one that does not exist.
 *
 * The scenes start real processes, so they run in `npm run test:slow`, not in `npm test`. They are
 * in four files, which run at the same time: the first start of a file compiles the copy (4.5 s),
 * and in one file the scenes took 80 s.
 */
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { tmp } from "../tmp.ts";
import { type HostServiceRecord, hostServiceAlive, readHostService } from "../../src/host-control.ts";
import { type HostSnapshot, askHost, hostSocketPath } from "../../src/host-control-channel.ts";
import { pidAlive } from "../../src/lock.ts";
import { piPackage } from "../../src/pi-resolver.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
/** The version this checkout states, and the one after it. */
export const BASE: string = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")).version;
export const NEXT = (() => {
	const [major, minor, patch] = BASE.split(".").map(Number);
	return `${major}.${minor}.${patch + 1}`;
})();
export const skip = process.platform === "win32" ? "POSIX signals" : false;

// How long a wait may last, times the load for each core, as the budget of scripts/test.mjs is. Each
// wait ends as soon as what it waits for comes, or as soon as it cannot come any more (`until`'s
// `lost`), so a long limit costs time only when a scene fails.
const LOAD = Math.max(1, os.loadavg()[0] / os.availableParallelism());
/**
 * A start of pi-loops from the copy, until it holds the record or has said why not: 1.5 s, and 4.5 s
 * through jiti the first time, on a machine that does nothing else. A start slows down much faster
 * than the load grows: with 24 busy loops on 16 cores it took 17.8 to 22 s the first time and 9.5 to
 * 12 s the second (issue #308), and the 1-minute load average this is scaled by lags a load that has
 * just risen. Hence ten times the cold start.
 */
export const STARTS_MS = 45_000 * LOAD;
/** A request is answered, and a process that was asked to leave is gone: half a second. */
export const SOON_MS = 5_000 * LOAD;

export interface World {
	/** The copy pi-loops is loaded from. */
	copy: string;
	dir: string;
	env: Record<string, string>;
}

/**
 * Where every scene of this file puts its installed copy, one after the other, and the temporary
 * directory of the copy's processes. jiti keeps what it compiled in the temporary directory, by
 * each file's path and content: with one path and one directory for the file, only its first start
 * compiles the copy (4.5 s), and what jiti keeps goes with the file.
 */
const SHARED = tmp("pi-loops-handover-install-");
const TEMP = path.join(SHARED, "tmp");
fs.mkdirSync(TEMP);

/**
 * A copy of this checkout, a loops directory and an agent directory. `install`: the copy sits under
 * `node_modules/<name>` with no `.git`, where an npm install puts it and where Node strips no
 * types, so it loads through pi's jiti (src/ts-entry.mjs); written again for each scene.
 * `checkout`: a git work tree that Node loads by itself.
 */
export function world(layout: "install" | "checkout" = "install"): World {
	const root = tmp("pi-loops-handover-");
	const copy = layout === "install" ? path.join(SHARED, "node_modules", "@alphacoder-v0", "pi-loops") : path.join(root, "copy");
	fs.rmSync(copy, { recursive: true, force: true });
	fs.mkdirSync(layout === "install" ? copy : path.join(copy, ".git"), { recursive: true });
	fs.copyFileSync(path.join(REPO, "package.json"), path.join(copy, "package.json"));
	fs.cpSync(path.join(REPO, "src"), path.join(copy, "src"), { recursive: true });
	// An install has the packaged recipes: without them the copy offers no starter cards, and the
	// first-run surface a person actually sees is not the one a scene or a look at the page tests.
	fs.cpSync(path.join(REPO, "recipes"), path.join(copy, "recipes"), { recursive: true });
	const dir = path.join(root, "loops");
	fs.mkdirSync(dir);
	assert.equal(path.dirname(hostSocketPath(dir)), dir, "the control socket is in the loops directory, not in a temporary directory that this process and the copy's name differently");
	return { copy, dir, env: { PI_LOOPS_DIR: dir, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_HOST_MODEL: "fake/fake-model", PI_LOOPS_PI_PACKAGE: piPackage(), TMPDIR: TEMP } };
}

/**
 * Another number for one of the product's timers, written into the copy before anything starts
 * from it. The shipped line must be there exactly once: a constant that moved fails here, and not as
 * a scene that waits the shipped time.
 */
export function timer(w: World, shipped: string, ms: number): void {
	const file = path.join(w.copy, "src", "handover.ts");
	const source = fs.readFileSync(file, "utf8");
	assert.equal(source.split(shipped).length - 1, 1, `src/handover.ts has "${shipped}" exactly once`);
	fs.writeFileSync(file, source.replace(shipped, `${shipped.slice(0, shipped.indexOf("=") + 1)} ${ms};`));
}

/** `fn` with the world's environment in this process's: `spawnHost` hands its own environment on. */
export function inEnv<T>(w: World, fn: () => T): T {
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

export const logOf = (w: World): string => {
	try {
		return fs.readFileSync(path.join(w.dir, "host.log"), "utf8");
	} catch {
		return ""; // nothing has written yet
	}
};

/** Why a wait will never see what it waits for, or nothing while it still may. */
export type Lost = () => string | undefined | false;

/**
 * Wait for `look` to answer something, `ms` at most, and say what was waited for and what the log
 * holds when it does not. `lost` ends the wait at once: what it waits for cannot come any more.
 */
export async function until<T>(what: string, w: World, look: () => T | undefined | false | Promise<T | undefined | false>, ms: number, lost?: Lost): Promise<T> {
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
export const gone = (p: number | ChildProcess): boolean => (typeof p === "number" ? !pidAlive(p) : p.exitCode !== null || p.signalCode !== null);

/**
 * The background as its record names it, once it answers on its control socket. `not`: the record
 * names another process than this one, which a hand-over that failed will never bring. `started`:
 * the process this test started, or the command that runs it; once it has ended nothing gets there.
 */
export async function up(w: World, opts: { not?: number; started?: number | ChildProcess } = {}): Promise<{ rec: HostServiceRecord; snap: HostSnapshot }> {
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

export function setVersion(w: World, version: unknown): void {
	const file = path.join(w.copy, "package.json");
	fs.writeFileSync(file, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), version }, null, 2)}\n`);
}

/** Each of `parts` is in the log, after the one before it. */
export function inOrder(w: World, parts: string[]): void {
	const log = logOf(w);
	let from = 0;
	for (const part of parts) {
		const at = log.indexOf(part, from);
		assert.ok(at >= 0, `host.log has "${part}" after what came before it:\n${log}`);
		from = at + part.length;
	}
}

/** The scene is over: whatever runs for its loops directory leaves. test/tmp.ts ends what is left. */
export async function end(w: World, ...others: ChildProcess[]): Promise<void> {
	const rec = readHostService(w.dir);
	if (rec && pidAlive(rec.pid)) {
		await askHost(w.dir, { op: "stop" });
		for (const deadline = Date.now() + SOON_MS; pidAlive(rec.pid) && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 50));
		if (pidAlive(rec.pid)) process.kill(rec.pid, "SIGKILL");
	}
	for (const child of others) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}
