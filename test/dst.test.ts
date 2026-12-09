import { test } from "node:test";
import assert from "node:assert/strict";
import { computeNext, cronMatches, cronNextAfter, parseCron } from "../src/schedule.ts";

const ZONE = "America/New_York";
process.env.TZ = ZONE;

const local = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime();

function inZone(zone: string, fn: () => void) {
	process.env.TZ = zone;
	try {
		fn();
	} finally {
		process.env.TZ = ZONE;
	}
}

test("a skipped hour is a job that does not run, and the next day it does", () => {
	const job = parseCron("0 2 * * *");
	for (let t = local(2026, 3, 8); t < local(2026, 3, 9); t += 60_000) {
		assert.equal(cronMatches(job, new Date(t)), false, `no 02:00 on 8 March: ${new Date(t).toString()}`);
	}
	assert.equal(cronNextAfter(job, local(2026, 3, 7, 12)), local(2026, 3, 9, 2), "so the next run is the day after");
});

test("a repeated hour is a job that runs twice", () => {
	const job = parseCron("0 1 * * *");
	const first = local(2026, 11, 1, 1);
	assert.equal(new Date(first).getTimezoneOffset(), 240, "the first 01:00 is still daylight time");
	const second = cronNextAfter(job, first);
	assert.equal(second, first + 3_600_000, "the next match is the same wall clock, an hour later");
	assert.equal(new Date(second as number).getTimezoneOffset(), 300, "and it is standard time");
});

test("a zone whose clocks jump at midnight does not lose the day after it", () => {
	inZone("America/Santiago", () => {
		const next = cronNextAfter(parseCron("30 0 7 * *"), local(2026, 9, 1, 12));
		assert.equal(next, local(2026, 9, 7, 0, 30), `the first 7th after 1 September, not the second: ${new Date(next as number).toString()}`);
	});
});

test("every 24h is immune, because it counts elapsed time", () => {
	inZone("America/Santiago", () => {
		const schedule = { kind: "every", ms: 86_400_000 } as const;
		for (const from of [local(2026, 4, 4, 12), local(2026, 9, 5, 12)]) {
			const at = computeNext({ schedule, createdAt: from, fired: from }, from);
			assert.equal(at, from + 86_400_000, `exactly 24 hours from ${new Date(from).toString()}`);
		}
	});
});
