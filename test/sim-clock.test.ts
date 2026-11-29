/**
 * A seeded simulation of the clock and I1 through tickers, crashes, row runs, loop settlement and
 * the follow-ups a loop's run sets.
 *
 *   SIM_SEED       first seed (default 1; schedule n runs seed SIM_SEED + n)
 *   SIM_SCHEDULES  schedules to run (default 400)
 *   SIM_STEPS      steps per schedule (default 100)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { inWorld, simDisk } from "./sim/disk.ts";
import { clockJsonSubject, play } from "./sim/clock.ts";
import { prng } from "./sim/prng.ts";

function setting(name: string, fallback: number): number {
	const raw = process.env[name];
	if (raw === undefined || raw === "") return fallback;
	assert.match(raw, /^\d+$/, `${name} is a whole number`);
	return Number(raw);
}
const FIRST_SEED = setting("SIM_SEED", 1);
const SCHEDULES = setting("SIM_SCHEDULES", 400);
const STEPS = setting("SIM_STEPS", 100);

test("[I1] one row per job and slot, and one run per follow-up, through tickers, crashes and settlement", async (t) => {
	const root = simDisk(t, "pi-loops-sim-clock-", true);
	const seen = new Set<string>();
	for (let n = 0; n < SCHEDULES; n++) {
		const seed = FIRST_SEED + n;
		for (const subjectFactory of [clockJsonSubject]) {
			const out = await inWorld(root, `${seed}-${subjectFactory.name}`, async (dir) => {
				const subject = subjectFactory(dir);
				return { ...(await play(dir, prng(seed), STEPS, subject)), subject: subject.name };
			});
			for (const item of out.seen) seen.add(item);
			if (out.violation) assert.fail(`${out.subject}, seed ${seed}: ${out.violation}\\n  the schedule (SIM_SEED=${seed} SIM_SCHEDULES=1 SIM_STEPS=${STEPS} runs it again):\\n${out.steps.map((step, i) => `    ${i + 1}. ${step}`).join("\\n")}`);
		}
	}
	if (SCHEDULES >= 400) {
		for (const must of ["dies between T2 and T3", "two tickers cross T2 and T3", "lost T3", "not-holder T3", "owed copy runs", "collapse counted", "collapse counted-before", "loop collapse leaves fired", "end succeeded", "end failed", "end stopped", "end handed-back", "end interrupted", "closing cut after record", "closing cut after job patch", "closing cut after successor", "closing cut after row", "clock forgotten", "clock newer", "follow-up row written", "follow-up joins a queued row", "dies between a follow-up's row and its removal"]) assert.ok(seen.has(must), `no schedule reached: ${must}`);
	}
	console.log(`${SCHEDULES} schedules of ${STEPS} steps; reached: ${[...seen].sort().join(", ")}`);
});
