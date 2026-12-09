import { run } from "node:test";
import { spec } from "node:test/reporters";
import { finished } from "node:stream/promises";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const fail = (message) => {
	console.error(`scripts/test.mjs: ${message}`);
	process.exit(2);
};

const mode = process.env.TEST_BUDGET ?? "enforce";
if (mode !== "enforce" && mode !== "report") fail(`TEST_BUDGET is "${mode}"; it is "enforce" (the default) or "report"`);
const budgetFile = process.env.TEST_BUDGET_FILE ?? "test/budget.json";
const rel = (file) => path.relative(process.cwd(), path.resolve(file)).split(path.sep).join("/");

function readBudget(file) {
	let budget;
	try {
		budget = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (err) {
		fail(`cannot read the budget ${file}: ${err?.message ?? err}`);
	}
	for (const key of Object.keys(budget)) if (!["testMs", "fileMs", "runMs", "over"].includes(key)) fail(`${file}: unknown key "${key}"`);
	for (const key of ["testMs", "fileMs", "runMs"]) if (key in budget && !(budget[key] > 0)) fail(`${file}: ${key} is not a positive number of milliseconds`);
	const over = budget.over ?? {};
	for (const [name, entry] of Object.entries(over)) {
		if (!fs.existsSync(name)) fail(`${file}: over names ${name}, which is not there`);
		if (!(entry?.ms > 0) || typeof entry.reason !== "string" || !entry.reason.trim()) fail(`${file}: over.${name} needs ms and a reason`);
	}
	return { ...budget, over };
}

const budget = readBudget(budgetFile);
const files = process.argv.slice(2).map(rel);
if (!files.length) fail("no test files given");
for (const file of files) if (!fs.existsSync(file)) fail(`${file} is not there`);
const allowed = (file) => budget.over[file]?.ms ?? -1;
const sizes = new Map(files.map((file) => [file, fs.statSync(file).size]));
const ordered = [...files].sort((a, b) => allowed(b) - allowed(a) || sizes.get(b) - sizes.get(a) || (a < b ? -1 : a > b ? 1 : 0));

const cores = os.availableParallelism();
const loadAtStart = os.loadavg()[0];
const started = Date.now();
const stream = run({
	files: ordered,
	concurrency: Math.max(1, cores - 1),
	execArgv: ["--import", "./src/register-pi.mjs"],
});
const fileMs = new Map();
const tests = [];
let success = false;
stream.on("test:complete", (data) => {
	if (data.nesting !== 0) return;
	const file = data.file ? rel(data.file) : "";
	if (data.name === file) fileMs.set(file, data.details.duration_ms);
	else tests.push({ file, name: data.name, ms: data.details.duration_ms });
});
stream.on("test:summary", (data) => {
	if (data.file === undefined) success = data.success;
});
const reporter = stream.compose(spec);
reporter.pipe(process.stdout, { end: false });
await finished(reporter);
const runMs = Date.now() - started;
const loadAtEnd = os.loadavg()[0];
const factor = Math.max(1, loadAtStart / cores, loadAtEnd / cores);

const seconds = (ms) => (ms / 1000).toFixed(1).padStart(6);
console.log("\ntime of each file, in seconds:");
for (const [file, ms] of [...fileMs].sort((a, b) => b[1] - a[1])) console.log(`${seconds(ms)}  ${file}`);
console.log(`${seconds(runMs)}  the run of ${files.length} ${files.length === 1 ? "file" : "files"}`);
console.log(`load factor ${factor.toFixed(2)}: the load average was ${loadAtStart.toFixed(1)} at the start and ${loadAtEnd.toFixed(1)} at the end, on ${cores} cores; each limit is multiplied by it`);

const tooLong = (ms, limit) => (limit !== undefined && ms > limit * factor ? `${seconds(ms).trim()} s; its limit is ${limit / 1000} s${factor > 1 ? `, ${seconds(limit * factor).trim()} s at this load` : ""}` : undefined);
const problems = [];
for (const [file, ms] of fileMs) {
	const took = tooLong(ms, budget.over[file]?.ms ?? budget.fileMs);
	if (took) problems.push(`${file} took ${took}`);
}
for (const t of tests) {
	const took = tooLong(t.ms, budget.over[t.file]?.ms ?? budget.testMs);
	if (took) problems.push(`${t.file}: "${t.name}" took ${took}`);
}
const runTook = tooLong(runMs, budget.runMs);
if (runTook) problems.push(`the run took ${runTook}`);
if (problems.length) {
	console.log(`\nover the budget in ${budgetFile}:`);
	for (const p of problems) console.log(`  ${p}`);
	console.log(mode === "report"
		? "TEST_BUDGET=report: these do not fail the run."
		: "Make it faster, split it, move it to test/slow/, or list the file in over with its limit and the reason.");
}
process.exitCode = success && (mode === "report" || !problems.length) ? 0 : 1;
