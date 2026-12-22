import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { tmp } from "./tmp.ts";

/**
 * The reaping AGENT-LESSONS.md owed a verification of: a process whose command line points into
 * a directory `tmp()` made is ended when the test that made the directory passes, and a process
 * whose line does not is left alone. The first test below spawns one of each and passes, so its
 * `afterEach` settle is what ends the stray; the second test — running after that hook, as
 * node:test orders a file's tests — finds the stray dead and the bystander alive. The stray's
 * script text carries the directory's path because the match is on the command line, the same
 * shape as the fake pi `src/web.mjs` starts.
 *
 * What this cannot cover, by construction: the hooks run inside the test process, so a test
 * process itself killed mid-run settles nothing. No in-process mechanism can — that boundary is
 * the honest reading of the lesson's "after the test process dies", and the SIGTERM question the
 * lesson also owed is moot since `endStrays` kills with SIGKILL, which nothing ignores.
 */

/** As hooks.test.ts: a zombie is not running, and there is no /proc on macOS. */
function running(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	try {
		return fs.readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "")[0] !== "Z";
	} catch {
		return true;
	}
}

/** A sleeper whose command line carries `tag`, or nothing when no tag is given. */
function sleeper(tag?: string): number {
	// One line, so the `ps` line the reaper parses is one line too.
	const child = spawn(process.execPath, ["-e", `setInterval(() => {}, 1000)${tag ? `; // ${tag}` : ""}`], { stdio: "ignore" });
	child.unref();
	return child.pid!;
}

let strayPid = 0;
let bystanderPid = 0;

test("spawns the stray and the bystander; passing is what settles them", () => {
	const dir = tmp("pi-loops-reap-");
	strayPid = sleeper(`${dir}/fake-pi`);
	bystanderPid = sleeper();
	assert.ok(running(strayPid) && running(bystanderPid), "both start out running");
});

test("the stray is dead and the bystander is not", async () => {
	// The kill is a signal, not an event: death and the parent's reaping take a moment.
	const deadline = Date.now() + 5000;
	while (running(strayPid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
	assert.ok(!running(strayPid), "a process whose command line points into a settled tmp directory is ended");
	try {
		assert.ok(running(bystanderPid), "a process whose line does not point into it is left alone");
	} finally {
		try {
			process.kill(bystanderPid, "SIGKILL");
		} catch {
			/* already gone */
		}
	}
});
