import { test } from "node:test";
import assert from "node:assert/strict";
import { tmp } from "./tmp.ts";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// What runs the checks is checked by nothing else: a runner that exits 0 after a failure makes
// every check under it green. Each runner here runs on files of this test's own, so nothing of this
// repository is run, and a stand-in takes the place of what is slow (a journey, a load average).
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

type Ended = { code: number | null; signal: NodeJS.Signals | null; out: string };

/** One command to its end, and a way to wait for a line of its output while it runs. */
function start(command: string, args: string[], cwd: string, env: Record<string, string> = {}) {
	// Run from inside a test, `node:test` in the child would otherwise report to this test's runner.
	const { NODE_TEST_CONTEXT: _, ...clean } = process.env;
	const child = spawn(command, args, { cwd, env: { ...clean, ...env }, stdio: ["ignore", "pipe", "pipe"] });
	let out = "";
	child.stdout.on("data", (d) => (out += d));
	child.stderr.on("data", (d) => (out += d));
	const ended = new Promise<Ended>((resolve) => child.on("close", (code, signal) => resolve({ code, signal, out })));
	const printed = async (pattern: RegExp, count: number) => {
		const deadline = Date.now() + 10_000;
		while ((out.match(pattern) ?? []).length < count) {
			assert.ok(Date.now() < deadline, `${pattern} is not there ${count} time(s): ${out}`);
			await new Promise((r) => setTimeout(r, 20));
		}
	};
	return { child, ended, printed };
}

/* ---------------------------------------------------------------- scripts/test.mjs */

/** A directory `scripts/test.mjs` runs in: it loads ./src/register-pi.mjs, which is empty here. */
function suite(budget: object): string {
	const dir = tmp("pi-loops-check-exits-");
	fs.mkdirSync(path.join(dir, "src"));
	fs.writeFileSync(path.join(dir, "src", "register-pi.mjs"), "");
	fs.writeFileSync(path.join(dir, "budget.json"), JSON.stringify(budget));
	fs.writeFileSync(path.join(dir, "pass.test.mjs"), 'import { test } from "node:test";\ntest("passes", () => {});\n');
	fs.writeFileSync(path.join(dir, "fail.test.mjs"), 'import { test } from "node:test";\ntest("fails", () => { throw new Error("no"); });\n');
	fs.writeFileSync(path.join(dir, "long.test.mjs"), 'import { test } from "node:test";\ntest("takes its time", () => new Promise((r) => setTimeout(r, 300)));\n');
	// A machine with a load average of a million for each core, for the run that imports it first.
	fs.writeFileSync(path.join(dir, "loaded.mjs"), 'import os from "node:os";\nimport { syncBuiltinESMExports } from "node:module";\nos.loadavg = () => [1e6 * os.availableParallelism(), 0, 0];\nsyncBuiltinESMExports();\n');
	return dir;
}

const runTests = (dir: string, files: string[], env: Record<string, string> = {}, nodeArgs: string[] = []) =>
	start(process.execPath, [...nodeArgs, path.join(ROOT, "scripts", "test.mjs"), ...files], dir, { TEST_BUDGET_FILE: "budget.json", TEST_BUDGET: "enforce", ...env }).ended;

test("[test-exit] scripts/test.mjs exits 1 when a test fails, in report mode too, and 0 when every test passes.", async () => {
	const dir = suite({});
	const [passed, failed, reported] = await Promise.all([
		runTests(dir, ["pass.test.mjs"]),
		runTests(dir, ["pass.test.mjs", "fail.test.mjs"]),
		runTests(dir, ["pass.test.mjs", "fail.test.mjs"], { TEST_BUDGET: "report" }),
	]);
	assert.equal(passed.code, 0, passed.out);
	assert.match(passed.out, /^load factor \d+\.\d\d: the load average was \d+\.\d at the start and \d+\.\d at the end, on \d+ cores; each limit is multiplied by it$/m);
	assert.equal(failed.code, 1, failed.out);
	assert.equal(reported.code, 1, reported.out);
});

test("[test-budget] scripts/test.mjs exits 1 when a test is over its budget and 0 in report mode; a loaded machine has a larger limit.", async () => {
	// 1 ms for a test that waits 300 ms: over on any machine whose load factor is under 300.
	const dir = suite({ testMs: 1 });
	const [enforced, reported, loaded] = await Promise.all([
		runTests(dir, ["long.test.mjs"]),
		runTests(dir, ["long.test.mjs"], { TEST_BUDGET: "report" }),
		runTests(dir, ["long.test.mjs"], {}, ["--import", "./loaded.mjs"]),
	]);
	assert.equal(enforced.code, 1, enforced.out);
	assert.match(enforced.out, /long\.test\.mjs: "takes its time" took \d+\.\d s; its limit is 0\.001 s/);
	assert.equal(reported.code, 0, reported.out);
	assert.match(reported.out, /TEST_BUDGET=report: these do not fail the run\./);
	assert.equal(loaded.code, 0, loaded.out);
	assert.match(loaded.out, /^load factor 1000000\.00: /m);
	assert.doesNotMatch(loaded.out, /over the budget/);
});

test("[test-budget] scripts/test.mjs holds a file and a run to their limits, raises both for a file that over names, and exits 2 on a bad budget file.", async () => {
	const [file, run, over, missing, misspelt] = await Promise.all([
		runTests(suite({ fileMs: 1 }), ["long.test.mjs"]),
		runTests(suite({ runMs: 1 }), ["long.test.mjs"]),
		runTests(suite({ testMs: 1, fileMs: 1, over: { "long.test.mjs": { ms: 600000, reason: "a test of over" } } }), ["long.test.mjs"]),
		runTests(suite({ over: { "missing.test.mjs": { ms: 1000, reason: "x" } } }), ["pass.test.mjs"]),
		runTests(suite({ tetsMs: 1 }), ["pass.test.mjs"]),
	]);
	assert.equal(file.code, 1, file.out);
	assert.match(file.out, /long\.test\.mjs took \d+\.\d s; its limit is 0\.001 s/);
	assert.equal(run.code, 1, run.out);
	assert.match(run.out, /the run took \d+\.\d s; its limit is 0\.001 s/);
	assert.equal(over.code, 0, over.out);
	assert.doesNotMatch(over.out, /over the budget/);
	assert.equal(missing.code, 2, missing.out);
	assert.match(missing.out, /over names missing\.test\.mjs, which is not there/);
	assert.equal(misspelt.code, 2, misspelt.out);
	assert.match(misspelt.out, /unknown key "tetsMs"/);
});

/* ---------------------------------------------------------------- test/downstream/side-by-side.sh */

test("[side-by-side-exit] side_by_side returns non-zero when one check fails, and reports each check's own status.", async () => {
	const dir = tmp("pi-loops-check-exits-");
	fs.writeFileSync(path.join(dir, "good.sh"), "echo good ran\n");
	fs.writeFileSync(path.join(dir, "bad.sh"), "echo bad ran\nexit 3\n");
	const script = `. "$1"\nreport() { echo "report $1 $2"; }\nside_by_side checks "$2" $3\n`;
	const run = (checks: string) => start("sh", ["-c", script, "sh", path.join(ROOT, "test", "downstream", "side-by-side.sh"), dir, checks], dir).ended;
	const [mixed, good] = await Promise.all([run("good bad good"), run("good good")]);
	assert.notEqual(mixed.code, 0, mixed.out);
	assert.deepEqual(mixed.out.split("\n").filter((l) => /^(checks:|report|\w+ ran)/.test(l)), ["checks: good", "good ran", "report good 0", "checks: bad", "bad ran", "report bad 3", "checks: good", "good ran", "report good 0"]);
	assert.equal(good.code, 0, good.out);
});

/* ---------------------------------------------------------------- test/journey/lanes.mjs */

// lanes.mjs beside a stand-in `run.mjs`: it exits with the largest EXIT_<id> of its journeys, or,
// with HOLD set, waits for a signal as the real one does and exits 130 at SIGINT or SIGTERM.
const RUN = `const ids = process.argv.slice(2).filter((arg) => /^J\\d+$/.test(arg));
if (process.env.HOLD) {
	for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { console.log(\`stopped \${ids.join(" ")} by \${signal}\`); process.exit(130); });
	// A lane nobody stops ends by itself: this test leaves no process behind.
	setTimeout(() => process.exit(1), 15_000);
	console.log(\`holding \${ids.join(" ")}\`);
} else process.exit(Math.max(...ids.map((id) => Number(process.env[\`EXIT_\${id}\`] ?? 0))));
`;

function lanesDir(): string {
	const dir = tmp("pi-loops-check-exits-");
	fs.copyFileSync(path.join(ROOT, "test", "journey", "lanes.mjs"), path.join(dir, "lanes.mjs"));
	fs.writeFileSync(path.join(dir, "run.mjs"), RUN);
	fs.mkdirSync(path.join(dir, "journeys"));
	for (const name of ["j01-one.mjs", "j02-two.mjs", "j03-three.mjs"]) fs.writeFileSync(path.join(dir, "journeys", name), "");
	return dir;
}

test("[lanes-exit] lanes.mjs exits as one run.mjs does: 0 when every lane passes, then a failure, something missing, an interrupt.", async () => {
	const dir = lanesDir();
	const run = (env: Record<string, string>) => start(process.execPath, ["lanes.mjs", "J1", "J2", "J3", "--lanes", "3"], dir, env).ended;
	const [passed, failed, missing, interrupted, alone] = await Promise.all([
		run({}),
		run({ EXIT_J2: "1" }),
		run({ EXIT_J2: "1", EXIT_J3: "3" }),
		run({ EXIT_J1: "130", EXIT_J2: "1", EXIT_J3: "3" }),
		start(process.execPath, ["lanes.mjs", "J2"], dir, { EXIT_J2: "1" }).ended,
	]);
	assert.equal(passed.code, 0, passed.out);
	assert.match(passed.out, /^3 journeys in 3 lanes, \d+ s$/m);
	assert.equal(failed.code, 1, failed.out);
	assert.equal(missing.code, 3, missing.out);
	assert.equal(interrupted.code, 130, interrupted.out);
	assert.equal(alone.code, 1, alone.out);
});

test("[lanes-hangup] lanes.mjs stops each lane at SIGHUP as it does at SIGTERM, and exits 130.", async () => {
	const dir = lanesDir();
	for (const signal of ["SIGTERM", "SIGHUP"] as const) {
		const lanes = start(process.execPath, ["lanes.mjs", "J1", "J2", "--lanes", "2"], dir, { HOLD: "1" });
		await lanes.printed(/^holding J\d$/gm, 2);
		lanes.child.kill(signal);
		const ended = await lanes.ended;
		assert.equal(ended.code, 130, `${signal}: ${ended.signal} ${ended.out}`);
		assert.equal((ended.out.match(/^stopped J\d by SIGTERM$/gm) ?? []).length, 2, `${signal}: ${ended.out}`);
	}
});

test("[journey-out] run.mjs refuses a default output directory that another user could have made: one with group or other access, or a symlink.", { skip: !process.getuid || process.env.PI_JOURNEY_OUT !== undefined }, async () => {
	const name = `pi-loops-journey-${process.getuid!()}`;
	const wide = tmp("journey-out-");
	fs.mkdirSync(path.join(wide, name));
	fs.chmodSync(path.join(wide, name), 0o770);
	const linked = tmp("journey-out-");
	fs.mkdirSync(path.join(linked, "real"), { mode: 0o700 });
	fs.symlinkSync(path.join(linked, "real"), path.join(linked, name));
	for (const [label, dir] of [["group-writable", wide], ["symlink", linked]] as const) {
		// PATH has node only: a runner that went past the check fails at once instead of booting a journey.
		const ended = await start(process.execPath, ["test/journey/run.mjs", "J1"], ROOT, { TMPDIR: dir, PATH: path.dirname(process.execPath) }).ended;
		assert.equal(ended.code, 2, `${label}: ${ended.out}`);
		assert.match(ended.out, /is not a directory that only this user can use/, label);
		assert.deepEqual(fs.readdirSync(path.join(dir, name)), [], `${label}: nothing is written into it`);
	}
});
