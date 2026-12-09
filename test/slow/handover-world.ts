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
export const BASE: string = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")).version;
export const NEXT = (() => {
	const [major, minor, patch] = BASE.split(".").map(Number);
	return `${major}.${minor}.${patch + 1}`;
})();
export const skip = process.platform === "win32" ? "POSIX signals" : false;

const LOAD = Math.max(1, os.loadavg()[0] / os.availableParallelism());
export const STARTS_MS = 45_000 * LOAD;
export const SOON_MS = 5_000 * LOAD;

export interface World {
	copy: string;
	dir: string;
	env: Record<string, string>;
}

const SHARED = tmp("pi-loops-handover-install-");
const TEMP = path.join(SHARED, "tmp");
fs.mkdirSync(TEMP);

export function world(layout: "install" | "checkout" = "install"): World {
	const root = tmp("pi-loops-handover-");
	const copy = layout === "install" ? path.join(SHARED, "node_modules", "@alphacoder-v0", "pi-loops") : path.join(root, "copy");
	fs.rmSync(copy, { recursive: true, force: true });
	fs.mkdirSync(layout === "install" ? copy : path.join(copy, ".git"), { recursive: true });
	fs.copyFileSync(path.join(REPO, "package.json"), path.join(copy, "package.json"));
	fs.cpSync(path.join(REPO, "src"), path.join(copy, "src"), { recursive: true });
	const dir = path.join(root, "loops");
	fs.mkdirSync(dir);
	assert.equal(path.dirname(hostSocketPath(dir)), dir, "the control socket is in the loops directory, not in a temporary directory that this process and the copy's name differently");
	return { copy, dir, env: { PI_LOOPS_DIR: dir, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_LOOPS_HOST_MODEL: "fake/fake-model", PI_LOOPS_PI_PACKAGE: piPackage(), TMPDIR: TEMP } };
}

export function timer(w: World, shipped: string, ms: number): void {
	const file = path.join(w.copy, "src", "handover.ts");
	const source = fs.readFileSync(file, "utf8");
	assert.equal(source.split(shipped).length - 1, 1, `src/handover.ts has "${shipped}" exactly once`);
	fs.writeFileSync(file, source.replace(shipped, `${shipped.slice(0, shipped.indexOf("=") + 1)} ${ms};`));
}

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
		return "";
	}
};

export type Lost = () => string | undefined | false;

export async function until<T>(what: string, w: World, look: () => T | undefined | false | Promise<T | undefined | false>, ms: number, lost?: Lost): Promise<T> {
	for (const deadline = Date.now() + ms; ; ) {
		const got = await look();
		if (got) return got;
		const why = lost?.();
		if (why) return (await look()) || assert.fail(`${what}: ${why}; host.log:\n${logOf(w)}`);
		if (Date.now() > deadline) assert.fail(`${what}: not within ${ms / 1000} s; host.log:\n${logOf(w)}`);
		await new Promise((r) => setTimeout(r, 50));
	}
}

export const gone = (p: number | ChildProcess): boolean => (typeof p === "number" ? !pidAlive(p) : p.exitCode !== null || p.signalCode !== null);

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

export function inOrder(w: World, parts: string[]): void {
	const log = logOf(w);
	let from = 0;
	for (const part of parts) {
		const at = log.indexOf(part, from);
		assert.ok(at >= 0, `host.log has "${part}" after what came before it:\n${log}`);
		from = at + part.length;
	}
}

export async function end(w: World, ...others: ChildProcess[]): Promise<void> {
	const rec = readHostService(w.dir);
	if (rec && pidAlive(rec.pid)) {
		await askHost(w.dir, { op: "stop" });
		for (const deadline = Date.now() + SOON_MS; pidAlive(rec.pid) && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 50));
		if (pidAlive(rec.pid)) process.kill(rec.pid, "SIGKILL");
	}
	for (const child of others) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}
