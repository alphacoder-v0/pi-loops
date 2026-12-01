import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * `npm run journey`: the journeys it names, in lanes side by side. A lane is one `run.mjs` process
 * that runs its journeys one after another. Each journey has its own sandbox, page port and browser
 * session, so the lanes share only `results.jsonl`, which each appends to a line at a time under one
 * `invocation`. `--receipt`, one journey, `--lanes 1` and anything `run.mjs` would refuse go to one
 * `run.mjs` as typed: a receipt is written by the one process that saw every result.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const runner = path.join(here, "run.mjs");
/** Four at once passed at a load average of 30 to 60. More is not measured, and the 15 s that pi-loops waits for a new pi has run out under load before (AGENT-LESSONS.md, the journey boot tests). */
const LANES = 4;
/** The seconds each journey took in `results.jsonl` in a run of four lanes, read only to split them evenly. A journey that is not here counts as a minute. */
const SECONDS = { J1: 12, J2: 17, J3: 100, J4: 48, J5: 71, J6: 66, J7: 12, J8: 49, J9: 22, J10: 72, J11: 187, J12: 30, J13: 190, J14: 102 };
const seconds = (id) => SECONDS[id] ?? 60;
const TAKES_VALUE = ["--against", "--reply", "--receipt", "--criterion", "--produced-by"];

const argv = process.argv.slice(2);
const known = fs.readdirSync(path.join(here, "journeys")).flatMap((name) => { const match = /^j(\d\d)-.+\.mjs$/.exec(name); return match ? [`J${Number(match[1])}`] : []; });
const ids = [];
const flags = [];
let lanes = LANES;
let asTyped = false;
for (let i = 0; i < argv.length; i++) {
	const arg = argv[i];
	if (arg === "--changed") {
		// Every journey when the change since <ref> touches one of their paths (paths.mjs), none when it does not.
		const ref = argv[++i];
		const diff = spawnSync("git", ["diff", "--name-only", ref ?? ""], { encoding: "utf8" });
		const untracked = spawnSync("git", ["ls-files", "--others", "--exclude-standard"], { encoding: "utf8" });
		if (!ref || diff.status !== 0) {
			console.error(`--changed needs a ref git knows${diff.stderr ? `: ${diff.stderr.trim()}` : ""}`);
			process.exit(2);
		}
		// Imported here: test/check-exits.test.ts runs this file alone, beside a stand-in run.mjs.
		const { journeyChanges } = await import("./paths.mjs");
		const touched = journeyChanges([...diff.stdout.split("\n"), ...untracked.stdout.split("\n")].filter(Boolean));
		if (!touched.length) {
			console.log(`no change since ${ref} touches a journey path (test/journey/paths.mjs): no journey to run`);
			process.exit(0);
		}
		console.log(`${touched.length} changed file(s) touch a journey path (${touched.slice(0, 3).join(", ")}${touched.length > 3 ? ", …" : ""}): every journey runs`);
		ids.push("all");
	} else if (arg === "--lanes") {
		lanes = Number(argv[++i]);
		// Not a count: `run.mjs` gets the flag, which it does not read, and prints the usage.
		if (!Number.isInteger(lanes) || lanes < 1) { flags.push("--lanes"); asTyped = true; }
	} else if (TAKES_VALUE.includes(arg)) {
		flags.push(arg, ...argv.slice(i + 1, i + 2));
		i++;
		if (arg === "--receipt") asTyped = true;
	} else if (arg.startsWith("--")) flags.push(arg);
	else ids.push(arg);
}
const all = ids.length === 1 && ids[0] === "all";
const selected = all ? known : ids;
if (lanes === 1 || selected.length < 2 || new Set(selected).size !== selected.length || selected.some((id) => !known.includes(id))) asTyped = true;

/** Longest first, each to the lane with the least so far: the lanes end near the same time. */
function split(journeys, count) {
	const lists = Array.from({ length: Math.min(count, journeys.length) }, () => ({ ids: [], seconds: 0 }));
	for (const id of [...journeys].sort((a, b) => seconds(b) - seconds(a))) {
		const least = lists.reduce((a, b) => (b.seconds < a.seconds ? b : a));
		least.ids.push(id);
		least.seconds += seconds(id);
	}
	return lists.map((list) => list.ids);
}

const invocation = new Date().toISOString();
const commands = asTyped ? [[...ids, ...flags]] : split(selected, lanes).map((list) => [...list, ...flags, "--invocation", invocation, ...(all ? ["--of-all"] : [])]);
const started = Date.now();
/** Whole lines only, so two lanes never share one. */
function relay(from, to) {
	let rest = "";
	from.setEncoding("utf8");
	from.on("data", (text) => {
		const end = (rest += text).lastIndexOf("\n") + 1;
		to.write(rest.slice(0, end));
		rest = rest.slice(end);
	});
	from.on("end", () => { if (rest) to.write(`${rest}\n`); });
}
// Each lane in a process group of its own: an interrupt reaches it once, from here, and it has the time to stop its sandbox.
const children = commands.map((args) => {
	const child = spawn(process.execPath, [runner, ...args], { stdio: ["ignore", "pipe", "pipe"], detached: true });
	relay(child.stdout, process.stdout);
	relay(child.stderr, process.stderr);
	return child;
});
// A hangup (the terminal closed) stops the lanes as SIGTERM does: `run.mjs` has no handler of its own for SIGHUP, and a lane is not in the terminal's process group.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => { for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill(signal === "SIGHUP" ? "SIGTERM" : signal); });
const codes = await Promise.all(children.map((child) => new Promise((resolve) => {
	child.once("error", (error) => { process.stderr.write(`lane did not start: ${error.message}\n`); resolve(1); });
	child.once("close", (code) => resolve(code ?? 1));
})));
if (commands.length > 1) console.log(`${selected.length} journeys in ${commands.length} lanes, ${Math.round((Date.now() - started) / 1000)} s`);
// As one `run.mjs` exits: interrupted, then something missing or pending, then a failure.
process.exitCode = commands.length === 1 ? codes[0] : codes.includes(130) ? 130 : codes.includes(3) ? 3 : codes.some((code) => code !== 0) ? 1 : 0;
