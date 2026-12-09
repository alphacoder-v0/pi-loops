import { type TestContext, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import { simDisk } from "./sim/disk.ts";
import { KNOWN } from "./sim/invariants.ts";
import { type Plan, type Run, plan, run } from "./sim/schedule.ts";
import { EPOCH } from "./sim/world.ts";

function setting(name: string, fallback: number): number {
	const raw = process.env[name];
	if (raw === undefined || raw === "") return fallback;
	assert.match(raw, /^\d+$/, `${name} is a whole number`);
	return Number(raw);
}

const FIRST_SEED = setting("SIM_SEED", 1);
const SCHEDULES = setting("SIM_SCHEDULES", 400);
const STEPS = setting("SIM_STEPS", 40);
const DEFAULT_RUN = ["SIM_SEED", "SIM_SCHEDULES", "SIM_STEPS"].every((name) => !process.env[name]);
const PINNED: readonly number[] = [954, 2360];
const EXITS = ["delivered", "dead", "cancelled", "stale", "refused", "job-removed", "done"];
const MUST_REACH = [...EXITS.map((exit) => `exit ${exit}`), "a clear with cancels", "a crash", "a finding decided twice", "a call asked about in a pi-loops turn"];
const firstSeedOf = new Map<string, number>();

type Play = (p: Plan, enforce?: string) => Promise<Run>;

function simulator(t: TestContext, keep: boolean): Play {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: EPOCH });
	const root = simDisk(t, "pi-loops-sim-", keep);
	const time = { setTime: (ms: number) => t.mock.timers.setTime(ms), tick: (ms: number) => t.mock.timers.tick(ms) };
	let worlds = 0;
	return async (p, enforce) => {
		const dir = path.join(root, `${p.seed}-${++worlds}`);
		const ran = await run(p, dir, time, enforce);
		if (!ran.violation || !keep) fs.rmSync(dir, { recursive: true, force: true });
		return ran;
	};
}

async function shortest(failing: Plan, invariant: string, play: (p: Plan) => Promise<Run>): Promise<Run | undefined> {
	let best = failing;
	let ran: Run | undefined;
	for (let shrunk = true; shrunk; ) {
		shrunk = false;
		for (let at = best.steps.length - 1; at >= 0; at--) {
			const shorter = { ...best, steps: best.steps.filter((_, index) => index !== at) };
			const result = await play(shorter);
			if (result.violation?.invariant !== invariant) continue;
			best = shorter;
			ran = result;
			shrunk = true;
		}
	}
	return ran;
}

const worldOf = (p: Plan): string => p.seconds.map((second, index) => `c${index}: a window (${second.modes[0]}) and ${second.kind === "window" ? `a second window (${second.modes[1]})` : "the background process"}${second.running ? "" : ", not started"}`).join("; ") + (p.ticks ? "; a message takes a millisecond" : "; the clock stands still inside a step") + (p.rewrites ? "; another extension rewrites every message" : "");

async function failure(planned: Plan, ran: Run, play: (p: Plan) => Promise<Run>, whole = true): Promise<string> {
	const { step, invariant, message } = ran.violation!;
	const short = await shortest(planned, invariant, play);
	const again = `SIM_SEED=${planned.seed} SIM_SCHEDULES=1 SIM_STEPS=${STEPS}`;
	return [
		`seed ${planned.seed}, step ${step}: ${invariant}`,
		`  ${message}`,
		...(whole ? [`the schedule (${again} runs it again; ${worldOf(planned)}):`, ...ran.lines.map((line) => `  ${line}`)] : [`${again} runs the schedule and prints it (${worldOf(planned)})`]),
		...(short ? [`a shorter schedule that breaks the same invariant (${short.lines.length} lines): ${short.violation?.message}`, ...short.lines.map((line) => `  ${line}`)] : []),
	].join("\n");
}

test("the request engine keeps its invariants through seeded schedules of appends, drains, crashes and restarts", async (t) => {
	const play = simulator(t, true);
	let steps = 0;
	let crashes = 0;
	let handOvers = 0;
	let decisions = 0;
	let turnsBesideATurn = 0;
	const clears = { drawn: 0, cancels: 0 };
	let markLess = 0;
	let cappedCalls = 0;
	let firstBeside: number | undefined;
	const exits: Record<string, number> = {};
	const reached = new Map<string, number>();
	const seeds = [...Array.from({ length: SCHEDULES }, (_, n) => FIRST_SEED + n), ...(DEFAULT_RUN ? PINNED : [])];
	for (const seed of seeds) {
		const planned = plan(seed, STEPS);
		const ran = await play(planned);
		if (SCHEDULES === 1) console.log([`schedule of seed ${seed} (${worldOf(planned)}):`, ...ran.lines.map((line) => `  ${line}`)].join("\n"));
		if (ran.violation) assert.fail(await failure(planned, ran, play));
		for (const invariant of Object.keys(ran.known)) if (!firstSeedOf.has(invariant)) firstSeedOf.set(invariant, seed);
		steps += planned.steps.length;
		crashes += ran.crashes;
		handOvers += ran.coverage.handOvers;
		decisions += ran.coverage.decisions;
		turnsBesideATurn += ran.coverage.turnsBesideATurn;
		clears.drawn += ran.clears.drawn;
		clears.cancels += ran.clears.cancels;
		markLess += ran.coverage.markLess;
		cappedCalls += ran.coverage.cappedCalls;
		if (ran.coverage.turnsBesideATurn && firstBeside === undefined) firstBeside = seed;
		for (const [exit, count] of Object.entries(ran.coverage.exits)) exits[exit] = (exits[exit] ?? 0) + count;
		const items = [
			...EXITS.filter((exit) => ran.coverage.exits[exit]).map((exit) => `exit ${exit}`),
			...(ran.clears.drawn && ran.clears.cancels ? ["a clear with cancels"] : []),
			...(ran.crashes ? ["a crash"] : []),
			...(ran.coverage.decisions ? ["a finding decided twice"] : []),
			...(ran.coverage.cappedCalls ? ["a call asked about in a pi-loops turn"] : []),
		];
		for (const item of items) if (!reached.has(item)) reached.set(item, seed);
	}
	t.diagnostic(`simulated ${seeds.length} schedules, ${steps} steps, ${crashes} crashes injected (seeds ${FIRST_SEED} to ${FIRST_SEED + SCHEDULES - 1}${DEFAULT_RUN && PINNED.length ? `, and the pinned ${PINNED.join(", ")}` : ""})`);
	t.diagnostic(`the first seed to reach each item: ${MUST_REACH.map((item) => `${item} ${reached.get(item) ?? "none"}`).join(", ")}`);
	t.diagnostic(`${handOvers} hand-overs; exits: ${EXITS.map((exit) => `${exit} ${exits[exit] ?? 0}`).join(", ")}; ${decisions} findings decided twice at once; ${turnsBesideATurn} turns handed to a pi that held another unstarted${firstBeside === undefined ? "" : ` (first in seed ${firstBeside})`}`);
	t.diagnostic(`the page cleared a queue ${clears.drawn} times, with ${clears.cancels} cancels`);
	t.diagnostic(`${cappedCalls} tool calls asked about in turns a pi-loops custom message started; ${markLess} of the person's own page messages written with no mark, in words another extension changed`);
	if (DEFAULT_RUN || (SCHEDULES >= 1000 && STEPS >= 30)) {
		assert.deepEqual(MUST_REACH.filter((item) => !reached.has(item)), [], `the run reaches every item (${clears.drawn} clears, ${clears.cancels} cancels; when the default run misses one, SIM_SCHEDULES=2700 names a seed to pin)`);
	}
});

for (const [invariant, known] of Object.entries(KNOWN)) {
	test(`known defect: ${invariant}`, { todo: known.defect }, async (t) => {
		const seed = firstSeedOf.get(invariant) ?? (process.env.SIM_SEED ? undefined : known.seed);
		if (seed === undefined) return;
		const play = simulator(t, false);
		const planned = plan(seed, STEPS);
		const ran = await play(planned, invariant);
		if (ran.violation?.invariant === invariant) assert.fail(await failure(planned, ran, (p) => play(p, invariant), false));
	});
}
