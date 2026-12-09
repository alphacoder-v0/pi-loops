import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const runner = path.join(here, "run.mjs");
const LANES = 4;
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
		const { changedSince, journeyChanges } = await import("./paths.mjs");
		const ref = argv[++i];
		const changed = ref ? changedSince(ref) : { error: "" };
		if (!changed.files) {
			console.error(`--changed needs a ref git knows${changed.error ? `: ${changed.error}` : ""}`);
			process.exit(2);
		}
		const touched = journeyChanges(changed.files);
		if (!touched.length) {
			console.log(`no change since ${ref} touches a journey path (test/journey/paths.mjs): no journey to run`);
			process.exit(0);
		}
		console.log(`${touched.length} changed file(s) touch a journey path (${touched.slice(0, 3).join(", ")}${touched.length > 3 ? ", …" : ""}): every journey runs`);
		ids.push("all");
	} else if (arg === "--lanes") {
		lanes = Number(argv[++i]);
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
const children = commands.map((args) => {
	const child = spawn(process.execPath, [runner, ...args], { stdio: ["ignore", "pipe", "pipe"], detached: true });
	relay(child.stdout, process.stdout);
	relay(child.stderr, process.stderr);
	return child;
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => { for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill(signal === "SIGHUP" ? "SIGTERM" : signal); });
const codes = await Promise.all(children.map((child) => new Promise((resolve) => {
	child.once("error", (error) => { process.stderr.write(`lane did not start: ${error.message}\n`); resolve(1); });
	child.once("close", (code) => resolve(code ?? 1));
})));
if (commands.length > 1) console.log(`${selected.length} journeys in ${commands.length} lanes, ${Math.round((Date.now() - started) / 1000)} s`);
process.exitCode = commands.length === 1 ? codes[0] : codes.includes(130) ? 130 : codes.includes(3) ? 3 : codes.some((code) => code !== 0) ? 1 : 0;
