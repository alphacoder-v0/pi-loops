/**
 * A seeded simulation of the request engine: random schedules of what happens to a conversation's
 * queue (rows appended, drains, pi's turns, crashes, restarts, the lease moving, a file deleted),
 * run against the real `drain`, `RequestStore` and `Inbox`, with the invariants of
 * test/sim/invariants.ts checked after every step. test/sim/world.ts says what is simulated.
 *
 *   SIM_SEED       the first seed (default 1; schedule n runs seed SIM_SEED + n)
 *   SIM_SCHEDULES  how many schedules (default 400)
 *   SIM_STEPS      steps in each (default 40)
 *
 * With none of the three set, the seeds of `PINNED` run after the 400, and the run must reach every
 * item of `MUST_REACH`. A failure names its seed; `SIM_SEED=<seed> SIM_SCHEDULES=1` runs that schedule
 * alone and prints it.
 */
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
/** The run nobody chose seeds or steps for: it adds the pinned seeds and checks that it reached every item. */
const DEFAULT_RUN = ["SIM_SEED", "SIM_SCHEDULES", "SIM_STEPS"].every((name) => !process.env[name]);
/**
 * Seeds after the first 400 that a default run adds, each for one of two reasons.
 *
 * It is the first seed to reach an item of `MUST_REACH`, found by one run of `SIM_SCHEDULES=2700`,
 * whose diagnostic names the first seed of each item. A change to what a seed draws
 * (test/sim/schedule.ts) can move them: when a default run misses an item, run 2700 again and pin
 * the first seeds it names. The run of 2026-11-29 reached every item by seed 57, so none is pinned
 * for this reason.
 *
 * Or it fails for a defect that seeds 1 to 400 pass with (measured 2026-11-29, each defect put into
 * a copy of src/):
 *
 *   954   `decideDrain` (src/engine.ts) does not abort the running row that a stop names; the seed
 *         fails "a stop and a cancel do what they name".
 *   2360  `messageEnded` (src/window-executor.ts) never marks the message of an aborted turn; the
 *         seed fails "an aborted message proves no row of the same id queued after it".
 *
 * A change to test/sim/schedule.ts moves these too: put each defect back, run 2700, and pin the
 * first seed that fails.
 */
const PINNED: readonly number[] = [954, 2360];
/** The exits a full run must have taken at least once each: a generator that stopped reaching one checks nothing about it. */
const EXITS = ["delivered", "dead", "cancelled", "stale", "refused", "job-removed", "done"];
/** What a run must reach: every exit, the page's clear with its cancels, a crash, a finding decided twice, a tool call asked about in a turn a pi-loops custom message started. */
const MUST_REACH = [...EXITS.map((exit) => `exit ${exit}`), "a clear with cancels", "a crash", "a finding decided twice", "a call asked about in a pi-loops turn"];
/** The first seed of this run that showed each known defect: the main test finds them, the `todo` tests show them. */
const firstSeedOf = new Map<string, number>();

type Play = (p: Plan, enforce?: string) => Promise<Run>;

/**
 * What a simulated run needs from the test it is in: a clock that only the schedule moves, a disk
 * that does not sync, and a directory. Returns `play`, which runs one plan in a world of its own.
 * `keep` leaves a failed schedule's files for whoever reads the failure (test/tmp.ts keeps the
 * directory of a failed test); without it everything is removed when the test ends.
 */
function simulator(t: TestContext, keep: boolean): Play {
	// Nothing here waits: the engine's clock, its stamps and the inbox lock's sleep all read these mocks.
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

/**
 * A schedule of fewer steps than `failing` that breaks the same invariant: each step is left out in
 * turn, last first, and stays out when the schedule still fails the same way, until a whole pass
 * takes none out. Not always the least there is, but short enough to read.
 */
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

/**
 * What a failure says: the seed, the step, the invariant, the schedule as it ran, and a shorter one
 * that fails the same way. `whole: false` leaves the schedule as it ran to the seed, which runs it again.
 */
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
	/** The first seed that reached each item a run must reach: a generator that stopped reaching one checks nothing about it. */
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

// A check today's engine fails is not left out in silence: it runs here under `todo`, on the first
// seed of the run above that broke it, so the output shows the defect with a seed and a schedule,
// and shows the day that seed breaks it no more.
for (const [invariant, known] of Object.entries(KNOWN)) {
	test(`known defect: ${invariant}`, { todo: known.defect }, async (t) => {
		// A run of chosen seeds shows what those seeds show; the usual run falls back on the seed the defect was found with.
		const seed = firstSeedOf.get(invariant) ?? (process.env.SIM_SEED ? undefined : known.seed);
		if (seed === undefined) return;
		const play = simulator(t, false);
		const planned = plan(seed, STEPS);
		const ran = await play(planned, invariant);
		if (ran.violation?.invariant === invariant) assert.fail(await failure(planned, ran, (p) => play(p, invariant), false));
	});
}
