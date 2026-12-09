import { after, afterEach, beforeEach } from "node:test";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const KEEP_ALL = !!process.env.PI_LOOPS_KEEP_TMP;
let current: string[] = [];
const shared: string[] = [];
const settled: string[] = [];
let inTest = false;
let anyFailed = false;

export function tmp(prefix = "pi-loops-"): string {
	return track(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function track(dir: string): string {
	(inTest ? current : shared).push(dir);
	return dir;
}

function endStrays(dirs: string[]): void {
	if (!dirs.length) return;
	let listing = "";
	try {
		listing = execSync("ps -eo pid=,args=", { encoding: "utf8" });
	} catch {
		return;
	}
	for (const line of listing.split("\n")) {
		const m = line.match(/^\s*(\d+)\s+(.*)$/);
		if (!m || Number(m[1]) === process.pid || !dirs.some((d) => m[2].includes(`${d}/`))) continue;
		try {
			process.kill(Number(m[1]), "SIGKILL");
		} catch {
		}
	}
}

function settle(dirs: string[], keep: boolean, why: string): void {
	if (!dirs.length) return;
	endStrays(dirs);
	if (keep) {
		process.stderr.write(`${why}: kept for inspection\n${dirs.map((d) => `  ${d}`).join("\n")}\n`);
		return;
	}
	for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
	settled.push(...dirs);
}

beforeEach(() => {
	inTest = true;
	current = [];
});

afterEach((t) => {
	inTest = false;
	const failed = (t as unknown as { passed?: boolean }).passed === false;
	if (failed) anyFailed = true;
	settle(current, failed || KEEP_ALL, `${t.name}: ${failed ? "failed" : "kept by PI_LOOPS_KEEP_TMP"}`);
	current = [];
});

after(() => {
	settle(shared, anyFailed || KEEP_ALL, anyFailed ? "a test in this file failed" : "kept by PI_LOOPS_KEEP_TMP");
	endStrays(settled);
	for (const dir of settled) fs.rmSync(dir, { recursive: true, force: true });
});
