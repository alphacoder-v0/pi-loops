import { test } from "node:test";
import assert from "node:assert/strict";
import { clampFuture, computeDue, computeNext, cronLatestBetween, cronMatches, cronNextAfter, localOffset, nextRunStamp, parseCron, parseDuration, parseSchedule, scheduleWords, stamp } from "../src/schedule.ts";

const local = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s).getTime();

test("parseDuration", () => {
	assert.equal(parseDuration("30m"), 30 * 60_000);
	assert.equal(parseDuration("1h30m"), 90 * 60_000);
	assert.equal(parseDuration("45s"), 45_000);
	assert.equal(parseDuration("2d"), 2 * 86_400_000);
	assert.throws(() => parseDuration("abc"));
	assert.throws(() => parseDuration("10"));
	assert.throws(() => parseDuration("0m"));
	// The words for the units, and spaces inside, read as the same duration.
	assert.equal(parseDuration("2 hours"), 2 * 3_600_000);
	assert.equal(parseDuration("1 hour"), 3_600_000);
	assert.equal(parseDuration("90 minutes"), 90 * 60_000);
	assert.equal(parseDuration("1 minute"), 60_000);
	assert.equal(parseDuration("30 seconds"), 30_000);
	assert.equal(parseDuration("2 days"), 2 * 86_400_000);
	assert.equal(parseDuration("1 week"), 604_800_000);
	assert.equal(parseDuration("1h 30m"), 90 * 60_000, "spaces inside a compound read as nothing");
	assert.equal(parseDuration("2hours"), 2 * 3_600_000);
	assert.equal(parseDuration("10mins"), 10 * 60_000);
	assert.throws(() => parseDuration("2 hoursxyz"));
	assert.throws(() => parseDuration("fortnight"));
	assert.throws(() => parseDuration("2 hours please"), /invalid duration/, "no trailing word slips through");
});

test("parseSchedule forms", () => {
	assert.deepEqual(parseSchedule("0 9 * * *"), { kind: "cron", expr: "0 9 * * *" });
	assert.deepEqual(parseSchedule("@daily"), { kind: "cron", expr: "0 0 * * *" });
	assert.deepEqual(parseSchedule("every 30m"), { kind: "every", ms: 1_800_000 });
	const now = local(2026, 9, 8, 10, 0);
	assert.deepEqual(parseSchedule("in 10m", now), { kind: "once", at: now + 600_000 });
	assert.equal(parseSchedule("at 2026-09-08T18:00").kind, "once");
	// The minimum every interval is 1m: below it the job is refused at creation, not disabled by the first tick.
	assert.throws(() => parseSchedule("every 30s"), /the minimum every interval is 1m/);
	assert.throws(() => parseSchedule("every 59s"), /the minimum every interval is 1m/);
	assert.deepEqual(parseSchedule("every 1m"), { kind: "every", ms: 60_000 });
	// A one-shot is unbounded: `in 30s` still parses.
	assert.deepEqual(parseSchedule("in 30s", now), { kind: "once", at: now + 30_000 });
	assert.throws(() => parseSchedule("0 9 * *"), /invalid schedule/);
	assert.throws(() => parseSchedule("61 9 * * *"), /invalid cron field `61`: value 61 out of range 0-59/);
	assert.throws(() => parseCron("1 2 3 4"), /cron schedule must have 5 fields: minute hour day-of-month month day-of-week/);
	assert.throws(() => parseSchedule("*/0 * * * *"), /invalid cron field `\*\/0`: step must be at least 1/);
	assert.throws(() => parseSchedule("at yesterday"), /invalid timestamp/);
	// A bare date is midnight UTC to JavaScript — a trap as a reminder, so it refuses and says why.
	assert.throws(() => parseSchedule("at 2026-09-08"), /midnight UTC, not local/, "the date-only trap refuses");
	assert.throws(() => parseSchedule("at 2026-09-08"), /2026-09-08T18:00/, "and names how to write it");
	assert.equal(parseSchedule("at 2026-09-08T18:00").kind, "once", "the timed form is untouched");
	assert.equal(parseSchedule("at 2026-09-08T18:00Z").kind, "once", "and the explicit-UTC one");
});

test("parseSchedule reads a bare clock one-shot as its next local occurrence", () => {
	// `at 6pm` is what a person writes for a reminder; the schedule echoes the resolution, so the
	// guess is never silent. Before the hour it is today's, past it tomorrow's — `at 6` has neither
	// minutes nor a meridiem, so it is not a shape and the error says what the timestamp accepts.
	const morning = new Date(2026, 11, 21, 8, 30).getTime();
	const evening = new Date(2026, 11, 21, 19, 30).getTime();
	assert.deepEqual(parseSchedule("at 6pm", morning), { kind: "once", at: new Date(2026, 11, 21, 18, 0).getTime() }, "ahead of the hour: today");
	assert.deepEqual(parseSchedule("at 6pm", evening), { kind: "once", at: new Date(2026, 11, 22, 18, 0).getTime() }, "past it: tomorrow");
	assert.deepEqual(parseSchedule("at 18:30", morning), { kind: "once", at: new Date(2026, 11, 21, 18, 30).getTime() }, "the 24-hour clock");
	assert.deepEqual(parseSchedule("at 6:30pm", morning), { kind: "once", at: new Date(2026, 11, 21, 18, 30).getTime() }, "minutes with a meridiem");
	assert.deepEqual(parseSchedule("at 6PM", morning), { kind: "once", at: new Date(2026, 11, 21, 18, 0).getTime() }, "the meridiem is case-insensitive");
	assert.deepEqual(parseSchedule("at 12am", morning), { kind: "once", at: new Date(2026, 11, 22, 0, 0).getTime() }, "12am is midnight, already past, so tomorrow's");
	assert.deepEqual(parseSchedule("at 12pm", morning), { kind: "once", at: new Date(2026, 11, 21, 12, 0).getTime() }, "12pm is noon");
	assert.throws(() => parseSchedule("at 6"), /invalid timestamp/, "a bare hour with nothing to disambiguate it is not a shape");
	assert.throws(() => parseSchedule("at 13pm"), /no such time/, "the meridiem hour is 1-12");
	assert.throws(() => parseSchedule("at 25:30"), /no such time/, "and the clock hour 0-23");
	assert.throws(() => parseSchedule("at 6:99pm"), /no such time/, "and the minute 0-59");
});

test("parseSchedule reads back every shape scheduleWords prints", () => {
	// The round trip: the Loops panel's words are a schedule when typed back, so copying what the
	// page shows — or answering in its words — parses. `0 9 * * 7` prints the same as `0 9 * * 0`
	// and parses to the canonical 0; the irregular shapes the printer leaves as expressions are
	// cron expressions, which parse as themselves already.
	for (const spec of ["*/15 * * * *", "*/30 * * * *", "*/5 * * * *", "*/1 * * * *", "0 * * * *", "0 9 * * *", "30 18 * * *", "0 9 * * 1-5", "30 18 * * 1-5", "0 9 * * 0", "0 9 * * 1", "0 9 * * 6"]) {
		const printed = scheduleWords(parseSchedule(spec));
		assert.deepEqual(parseSchedule(printed), parseSchedule(spec), `${spec} prints as ${printed}`);
	}
	assert.equal(scheduleWords(parseSchedule("0 9 * * 7")), "weekly Sun 09:00");
	assert.deepEqual(parseSchedule("weekly Sun 09:00"), { kind: "cron", expr: "0 9 * * 0" });
	// The once words are the panel's too, to the minute it prints them in: the same local
	// wall-clock moment read back, in every timezone the test runs in.
	const onceAt = new Date(2026, 11, 21, 14, 23, 37).getTime();
	assert.equal(scheduleWords({ kind: "once", at: onceAt }), "once 2026-12-21 14:23");
	assert.deepEqual(parseSchedule("once 2026-12-21 14:23"), { kind: "once", at: new Date(2026, 11, 21, 14, 23).getTime() });
});

test("parseSchedule reads a spaced local date-time after once or at", () => {
	assert.deepEqual(parseSchedule("at 2026-09-08 18:00"), { kind: "once", at: new Date(2026, 8, 8, 18, 0).getTime() });
	assert.deepEqual(parseSchedule("once 2026-02-28 09:30"), { kind: "once", at: new Date(2026, 1, 28, 9, 30).getTime() });
	// No silent normalization: a day the month does not have, or a time that is no time, refuses.
	assert.throws(() => parseSchedule("once 2026-02-30 10:00"), /no such local time/);
	assert.throws(() => parseSchedule("once 2026-02-29 10:00"), /no such local time/, "2026 is no leap year");
	assert.throws(() => parseSchedule("at 2026-09-08 25:00"), /no such local time/);
	assert.throws(() => parseSchedule("at 2026-09-08 18:60"), /no such local time/);
	assert.throws(() => parseSchedule("once 2026-13-01 10:00"), /no such local time/);
});

test("parseScheduleWords forms: clocked words, bare weekdays, relative step", () => {
	assert.deepEqual(parseSchedule("daily 09:00"), { kind: "cron", expr: "0 9 * * *" });
	assert.deepEqual(parseSchedule("daily 18:30"), { kind: "cron", expr: "30 18 * * *" });
	assert.deepEqual(parseSchedule("Daily 09:00"), { kind: "cron", expr: "0 9 * * *" }, "case-insensitive");
	assert.deepEqual(parseSchedule("daily 9:00"), { kind: "cron", expr: "0 9 * * *" }, "a one-digit hour pads");
	assert.deepEqual(parseSchedule("weekdays 09:00"), { kind: "cron", expr: "0 9 * * 1-5" });
	assert.deepEqual(parseSchedule("weekdays"), { kind: "cron", expr: "0 9 * * 1-5" }, "bare weekdays land on 09:00 like daily does");
	assert.deepEqual(parseSchedule("weekly Mon 09:00"), { kind: "cron", expr: "0 9 * * 1" });
	assert.deepEqual(parseSchedule("weekly monday 09:00"), { kind: "cron", expr: "0 9 * * 1" }, "a full day name");
	assert.deepEqual(parseSchedule("weekly Friday 17:30"), { kind: "cron", expr: "30 17 * * 5" });
	assert.deepEqual(parseSchedule("weekly Sat 10:15"), { kind: "cron", expr: "15 10 * * 6" });
	assert.deepEqual(parseSchedule("every minute"), { kind: "cron", expr: "*/1 * * * *" });
	assert.deepEqual(parseSchedule("every 15 min"), { kind: "cron", expr: "*/15 * * * *" });
	assert.deepEqual(parseSchedule("every 20 mins"), { kind: "cron", expr: "*/20 * * * *" });
	// A step that does not divide the hour is no clock pattern: the honest read is the relative every.
	assert.deepEqual(parseSchedule("every 45 min"), { kind: "every", ms: 45 * 60_000 });
	assert.deepEqual(parseSchedule("every 7 min"), { kind: "every", ms: 7 * 60_000 });
	assert.throws(() => parseSchedule("every 0 min"), /the minimum every interval is 1m/);
	// A time no clock has, in words that otherwise match, is a typo: refused with its reason, not
	// the generic list. Shapes that are not the printer's stay the generic error.
	assert.throws(() => parseSchedule("daily 25:00"), /no such time 25:00/);
	assert.throws(() => parseSchedule("weekdays 9:60"), /no such time 9:60/);
	assert.throws(() => parseSchedule("weekly Mon 24:00"), /no such time 24:00/);
	assert.throws(() => parseSchedule("weekly 09:00"), /invalid schedule/);
	assert.throws(() => parseSchedule("weekly foo 09:00"), /invalid schedule/);
	assert.throws(() => parseSchedule("daily mon 09:00"), /invalid schedule/);
	assert.throws(() => parseSchedule("weekend 10:00"), /invalid schedule/);
});

test("parseScheduleWords reads the watch card's sentence register too", () => {
	// The card's consent words (src/watch-plan.ts) are the same schedules in another register:
	// copying either surface's words parses, whichever one a person read last.
	assert.deepEqual(parseSchedule("every day at 09:00"), { kind: "cron", expr: "0 9 * * *" });
	assert.deepEqual(parseSchedule("every day at 18:30"), { kind: "cron", expr: "30 18 * * *" });
	assert.deepEqual(parseSchedule("weekdays at 19:00"), { kind: "cron", expr: "0 19 * * 1-5" });
	assert.deepEqual(parseSchedule("every Monday at 09:00"), { kind: "cron", expr: "0 9 * * 1" });
	assert.deepEqual(parseSchedule("every mon at 09:00"), { kind: "cron", expr: "0 9 * * 1" });
	assert.deepEqual(parseSchedule("every friday at 17:30"), { kind: "cron", expr: "30 17 * * 5" });
	assert.deepEqual(parseSchedule("every Sunday at 00:00"), { kind: "cron", expr: "0 0 * * 0" });
	assert.deepEqual(parseSchedule("every 15 minutes"), { kind: "cron", expr: "*/15 * * * *" });
	assert.deepEqual(parseSchedule("every 30 minutes"), { kind: "cron", expr: "*/30 * * * *" });
	assert.deepEqual(parseSchedule("every 45 minutes"), { kind: "every", ms: 45 * 60_000 });
	assert.throws(() => parseSchedule("every day at 25:00"), /no such time 25:00/);
	assert.throws(() => parseSchedule("every day at 9:60"), /no such time 9:60/);
});

test("parseSchedule reads twelve-hour clock words and the natural duration articles", () => {
	const now = local(2026, 9, 8, 10, 0);
	// The twelve-hour words a person writes, in either register; a bare hour reads as the hour.
	assert.deepEqual(parseSchedule("every day at 9am"), { kind: "cron", expr: "0 9 * * *" });
	assert.deepEqual(parseSchedule("every day at 6pm"), { kind: "cron", expr: "0 18 * * *" });
	// `daily at` is the blend of the printer's and the card's registers a person actually writes.
	assert.deepEqual(parseSchedule("daily at 9am"), { kind: "cron", expr: "0 9 * * *" });
	assert.deepEqual(parseSchedule("daily at 6pm"), { kind: "cron", expr: "0 18 * * *" });
	assert.deepEqual(parseSchedule("daily at 9:30pm"), { kind: "cron", expr: "30 21 * * *" });
	assert.deepEqual(parseSchedule("daily at 12am"), { kind: "cron", expr: "0 0 * * *" });
	assert.deepEqual(parseSchedule("daily at 12:30pm"), { kind: "cron", expr: "30 12 * * *" });
	assert.deepEqual(parseSchedule("daily at 18:30"), { kind: "cron", expr: "30 18 * * *" });
	assert.throws(() => parseSchedule("daily at 25:00"), /no such time 25:00/);
	assert.deepEqual(parseSchedule("daily 6pm"), { kind: "cron", expr: "0 18 * * *" });
	assert.deepEqual(parseSchedule("daily 6 pm"), { kind: "cron", expr: "0 18 * * *" });
	assert.deepEqual(parseSchedule("weekdays at 9:30am"), { kind: "cron", expr: "30 9 * * 1-5" });
	assert.deepEqual(parseSchedule("every Monday at 5pm"), { kind: "cron", expr: "0 17 * * 1" });
	assert.deepEqual(parseSchedule("weekly Mon 9:30pm"), { kind: "cron", expr: "30 21 * * 1" });
	// The twelve-hour edge hours: 12am is midnight, 12pm is noon.
	assert.deepEqual(parseSchedule("daily 12am"), { kind: "cron", expr: "0 0 * * *" });
	assert.deepEqual(parseSchedule("daily 12pm"), { kind: "cron", expr: "0 12 * * *" });
	assert.deepEqual(parseSchedule("daily 12:30am"), { kind: "cron", expr: "30 0 * * *" });
	// No hour of the twelve-hour clock is 0 or 13; the typo is refused with the time it read.
	assert.throws(() => parseSchedule("daily 13pm"), /no such time 13pm/);
	assert.throws(() => parseSchedule("daily 0am"), /no such time 0am/);
	assert.throws(() => parseSchedule("daily 6:75pm"), /no such time 6:75pm/);
	// A bare hour with no letters is ambiguous and is no schedule.
	assert.throws(() => parseSchedule("daily 9"), /invalid schedule/);
	// The articles and the half: `in an hour`, `in a minute`, `every half hour`.
	assert.deepEqual(parseSchedule("in an hour", now), { kind: "once", at: now + 3_600_000 });
	assert.deepEqual(parseSchedule("in a minute", now), { kind: "once", at: now + 60_000 });
	assert.deepEqual(parseSchedule("in a day", now), { kind: "once", at: now + 86_400_000 });
	assert.throws(() => parseSchedule("in an hour and a half", now), /invalid duration/, "no compound conjunction sneaks in");
	assert.deepEqual(parseSchedule("every half hour", now), { kind: "every", ms: 30 * 60_000 });
	assert.deepEqual(parseSchedule("in half an hour", now), { kind: "once", at: now + 30 * 60_000 });
	assert.throws(() => parseSchedule("every half minute", now), /the minimum every interval is 1m/);
});

test("parseSchedule reads natural durations: english unit words, spaces, chinese steps", () => {
	const now = local(2026, 9, 8, 10, 0);
	// The hour-and-longer units are no clock shape the printer prints: the relative every, as `every 30m` reads.
	assert.deepEqual(parseSchedule("every 2 hours", now), { kind: "every", ms: 2 * 3_600_000 });
	assert.deepEqual(parseSchedule("every 90 minutes", now), { kind: "every", ms: 90 * 60_000 });
	assert.deepEqual(parseSchedule("every 3 days", now), { kind: "every", ms: 3 * 86_400_000 });
	assert.deepEqual(parseSchedule("in 2 hours", now), { kind: "once", at: now + 2 * 3_600_000 });
	assert.deepEqual(parseSchedule("in 1 hour", now), { kind: "once", at: now + 3_600_000 });
	assert.deepEqual(parseSchedule("in 90 minutes", now), { kind: "once", at: now + 90 * 60_000 });
	assert.deepEqual(parseSchedule("in 30 seconds", now), { kind: "once", at: now + 30_000 });
	assert.deepEqual(parseSchedule("every 1h30m", now), { kind: "every", ms: 90 * 60_000 });
	// 每N分钟 / 每N小时: the clock-aligned step when it divides its cycle, as 每小时 is; the relative every otherwise.
	assert.deepEqual(parseSchedule("每30分钟"), { kind: "cron", expr: "*/30 * * * *" });
	assert.deepEqual(parseSchedule("每 30 分钟"), { kind: "cron", expr: "*/30 * * * *" });
	assert.deepEqual(parseSchedule("每15分钟"), { kind: "cron", expr: "*/15 * * * *" });
	assert.deepEqual(parseSchedule("每1分钟"), { kind: "cron", expr: "*/1 * * * *" });
	assert.deepEqual(parseSchedule("每45分钟"), { kind: "every", ms: 45 * 60_000 });
	assert.deepEqual(parseSchedule("每2小时"), { kind: "cron", expr: "0 */2 * * *" });
	assert.deepEqual(parseSchedule("每 2 小时"), { kind: "cron", expr: "0 */2 * * *" });
	assert.deepEqual(parseSchedule("每6小时"), { kind: "cron", expr: "0 */6 * * *" });
	assert.deepEqual(parseSchedule("每5小时"), { kind: "every", ms: 5 * 3_600_000 });
	assert.deepEqual(parseSchedule("每1.5小时"), { kind: "every", ms: 90 * 60_000 });
	assert.throws(() => parseSchedule("每0分钟"), /the minimum every interval is 1m/);
	assert.throws(() => parseSchedule("每0.5分钟"), /the minimum every interval is 1m/);
	assert.throws(() => parseSchedule("every 30 seconds"), /the minimum every interval is 1m/);
	// 每N天 / 每N周: no cycle a number of days divides, so the relative every, as `every 2 days` reads.
	assert.deepEqual(parseSchedule("每2天"), { kind: "every", ms: 2 * 86_400_000 });
	assert.deepEqual(parseSchedule("每 3 天"), { kind: "every", ms: 3 * 86_400_000 });
	assert.deepEqual(parseSchedule("每1天"), { kind: "every", ms: 86_400_000 });
	assert.deepEqual(parseSchedule("每2周"), { kind: "every", ms: 2 * 604_800_000 });
	// bare 每周 is the alias (Monday 09:00), not a step; 每周一 the clocked shape, as before.
	assert.deepEqual(parseSchedule("每周"), { kind: "cron", expr: "0 9 * * 1" });
	assert.deepEqual(parseSchedule("每周一"), { kind: "cron", expr: "0 9 * * 1" });
	assert.throws(() => parseSchedule("每0天"), /the minimum every interval is 1m/);
});

test("parseSchedule reads the chinese clocked shapes honestly", () => {
	// The time the words carry is the time the job keeps: the loose aliases once answered 09:00
	// for any of these, and 每周三 was the Monday the bare alias means — a silent wrong time.
	assert.deepEqual(parseSchedule("每天下午3点"), { kind: "cron", expr: "0 15 * * *" });
	assert.deepEqual(parseSchedule("每天下午三点"), { kind: "cron", expr: "0 15 * * *" });
	assert.deepEqual(parseSchedule("每天上午9点"), { kind: "cron", expr: "0 9 * * *" });
	assert.deepEqual(parseSchedule("每天早上8点"), { kind: "cron", expr: "0 8 * * *" });
	assert.deepEqual(parseSchedule("每天晚上8点"), { kind: "cron", expr: "0 20 * * *" });
	assert.deepEqual(parseSchedule("每天中午12点"), { kind: "cron", expr: "0 12 * * *" });
	assert.deepEqual(parseSchedule("每天18:30"), { kind: "cron", expr: "30 18 * * *" });
	assert.deepEqual(parseSchedule("每天18点"), { kind: "cron", expr: "0 18 * * *" });
	assert.deepEqual(parseSchedule("每天下午3点15分"), { kind: "cron", expr: "15 15 * * *" });
	assert.deepEqual(parseSchedule("每天下午3点半"), { kind: "cron", expr: "30 15 * * *" });
	// 晚上12点 is the midnight the words mean; 中午12点 is noon.
	assert.deepEqual(parseSchedule("每天晚上12点"), { kind: "cron", expr: "0 0 * * *" });
	assert.deepEqual(parseSchedule("每天凌晨2点"), { kind: "cron", expr: "0 2 * * *" });
	// The day words: 工作日 the weekdays, 周末 the weekend, 每周X the named day.
	assert.deepEqual(parseSchedule("工作日 18:00"), { kind: "cron", expr: "0 18 * * 1-5" });
	assert.deepEqual(parseSchedule("工作日18点"), { kind: "cron", expr: "0 18 * * 1-5" });
	assert.deepEqual(parseSchedule("工作日"), { kind: "cron", expr: "0 9 * * 1-5" });
	assert.deepEqual(parseSchedule("周末晚上8点半"), { kind: "cron", expr: "30 20 * * 0,6" });
	assert.deepEqual(parseSchedule("周末"), { kind: "cron", expr: "0 9 * * 0,6" });
	assert.deepEqual(parseSchedule("每周一上午9点"), { kind: "cron", expr: "0 9 * * 1" });
	assert.deepEqual(parseSchedule("每周三下午2点"), { kind: "cron", expr: "0 14 * * 3" });
	assert.deepEqual(parseSchedule("每周五"), { kind: "cron", expr: "0 9 * * 5" });
	assert.deepEqual(parseSchedule("每周日10点"), { kind: "cron", expr: "0 10 * * 0" });
	// The bare words keep the aliases' answers, and the loose aliases still fire with no time carried.
	assert.deepEqual(parseSchedule("每天"), { kind: "cron", expr: "0 9 * * *" });
	assert.deepEqual(parseSchedule("每周"), { kind: "cron", expr: "0 9 * * 1" });
	assert.deepEqual(parseSchedule("每小时"), { kind: "cron", expr: "0 * * * *" });
	assert.deepEqual(parseSchedule("每小时一次"), { kind: "cron", expr: "0 * * * *" });
	// A time no clock has is refused with what was read; nothing falls back to 09:00.
	assert.throws(() => parseSchedule("每天25点"), /no such time 25点/);
	assert.throws(() => parseSchedule("每天下午13点"), /no such time 下午13点/);
	assert.throws(() => parseSchedule("每天下午3点99分"), /no such time 下午3点99分/);
	assert.throws(() => parseSchedule("每天下午3点点"), /no such time/);
});

test("parseSchedule reads the parts of day as the hour's am or pm", () => {
	// The part of day is the am/pm the bare hour needs: morning is am, afternoon, evening and
	// night are pm. The words with no time name none, and an hour past twelve is no time, as 13pm is none.
	assert.deepEqual(parseSchedule("every morning at 9"), { kind: "cron", expr: "0 9 * * *" });
	assert.deepEqual(parseSchedule("every morning at 6:30"), { kind: "cron", expr: "30 6 * * *" });
	assert.deepEqual(parseSchedule("every afternoon at 3"), { kind: "cron", expr: "0 15 * * *" });
	assert.deepEqual(parseSchedule("every afternoon at 3:30"), { kind: "cron", expr: "30 15 * * *" });
	assert.deepEqual(parseSchedule("every evening at 6"), { kind: "cron", expr: "0 18 * * *" });
	assert.deepEqual(parseSchedule("every night at 11"), { kind: "cron", expr: "0 23 * * *" });
	assert.deepEqual(parseSchedule("every night at 12"), { kind: "cron", expr: "0 0 * * *" }, "night has 晚上's own rule for twelve: midnight, not noon");
	assert.throws(() => parseSchedule("every morning at 13"), /no such time 13am/);
	assert.throws(() => parseSchedule("every evening at 25"), /no such time 25pm/);
	assert.throws(() => parseSchedule("every morning at 9:75"), /no such time 9:75am/);
	assert.throws(() => parseSchedule("every morning"), /invalid (schedule|duration)/, "the words with no time name none");
});

test("the invalid-schedule error teaches the words the parser reads", () => {
	// The error is the moment a person most needs the vocabulary: it names the clocked words in
	// both registers and the Chinese clocked shape, not only the cron and the aliases.
	let message = "";
	try {
		parseSchedule("gibberish");
	} catch (err: any) {
		message = err.message;
	}
	assert.match(message, /daily 18:30/);
	assert.match(message, /every day at 9am/);
	assert.match(message, /每天下午3点/);
	assert.match(message, /5-field cron/);
	assert.match(message, /every 30m/);
});

test("cron parsing: steps, ranges, lists, names, sunday alias", () => {
	const f = parseCron("*/15 9-17 1,15 jan-mar mon-fri");
	assert.deepEqual([...f.minutes], [0, 15, 30, 45]);
	assert.deepEqual([...f.hours], [9, 10, 11, 12, 13, 14, 15, 16, 17]);
	assert.deepEqual([...f.days], [1, 15]);
	assert.deepEqual([...f.months], [1, 2, 3]);
	assert.deepEqual([...f.dows], [1, 2, 3, 4, 5]);
	assert.ok(parseCron("0 0 * * 7").dows.has(0));
	assert.throws(() => parseCron("0 0 * * 8"));
	assert.throws(() => parseCron("a b c d e"));
});

test("cron dom/dow OR semantics like vixie cron", () => {
	const both = parseCron("0 0 1 * mon");
	// 2026-09-01 is a Tuesday, matches by dom
	assert.ok(cronMatches(both, new Date(2026, 8, 1, 0, 0)));
	// 2026-09-07 is a Monday, matches by dow
	assert.ok(cronMatches(both, new Date(2026, 8, 7, 0, 0)));
	assert.ok(!cronMatches(both, new Date(2026, 8, 2, 0, 0)));
	const domOnly = parseCron("0 0 1 * *");
	assert.ok(!cronMatches(domOnly, new Date(2026, 8, 7, 0, 0)));
});

test("cronNextAfter does not return the current minute; cronLatestBetween honors since", () => {
	const f = parseCron("0 9 * * *");
	const at9 = local(2026, 9, 8, 9, 0, 30);
	assert.equal(cronNextAfter(f, at9), local(2026, 9, 9, 9, 0));
	assert.equal(cronLatestBetween(f, local(2026, 9, 7, 12, 0), local(2026, 9, 8, 9, 5)), local(2026, 9, 8, 9, 0));
	// created after 09:00 today → nothing owed yet
	assert.equal(cronLatestBetween(f, at9, local(2026, 9, 8, 9, 5)), undefined);
});

test("an expression that parses but never matches is answered at once, not walked minute by minute", () => {
	// "0 0 30 2 *" is February 30th: five years of lookahead a minute at a time is 2.6 million
	// iterations, and the leader paid for them on every 30s tick, in every window, in every scan.
	const never = parseCron("0 0 30 2 *");
	const started = performance.now();
	assert.equal(cronNextAfter(never, local(2026, 9, 8, 12, 0)), undefined);
	assert.equal(cronLatestBetween(never, local(2020, 1, 1), local(2026, 9, 8, 12, 0)), undefined);
	const elapsed = performance.now() - started;
	assert.ok(elapsed < 50, `both scans should be well under 50ms, took ${elapsed.toFixed(0)}ms`);

	// Skipping whole days must not skip a match: vixie's dom/dow OR rule still decides the day.
	const orSemantics = parseCron("30 6 1,15 * mon");
	assert.equal(cronNextAfter(orSemantics, local(2026, 9, 8, 12, 0)), local(2026, 9, 14, 6, 30), "the next Monday, not the 15th");
	assert.equal(cronLatestBetween(orSemantics, local(2026, 9, 1, 0, 0), local(2026, 9, 8, 12, 0)), local(2026, 9, 7, 6, 30));
	// And a February-29th job finds the next leap year rather than giving up.
	assert.equal(cronNextAfter(parseCron("0 0 29 2 *"), local(2026, 9, 8, 12, 0)), local(2028, 2, 29, 0, 0));
});

test("skipping by the day finds exactly what a minute-by-minute walk finds", () => {
	// The guarantee the day-skip rests on, checked against the thing it replaced rather than against
	// hand-written expectations — including over a DST transition, where local midnight can move.
	const from = local(2026, 3, 1, 0, 0);
	const to = local(2026, 5, 1, 0, 0);
	const bruteNext = (fields: ReturnType<typeof parseCron>, after: number) => {
		for (let t = after + 60_000; t <= to; t += 60_000) if (cronMatches(fields, new Date(t))) return t;
		return undefined;
	};
	for (const expr of ["0 0 * * *", "*/7 2-4 * * *", "30 6 1,15 * mon", "0 0 30 2 *", "0 3 * 3 sun", "15 1 29 * *"]) {
		const fields = parseCron(expr);
		for (let at = from; at < to; at += 17 * 3_600_000 + 13 * 60_000) {
			const brute = bruteNext(fields, at);
			// The brute force only looks as far as `to`, so compare only where it found something.
			if (brute !== undefined) assert.equal(cronNextAfter(fields, at), brute, `${expr} after ${new Date(at).toISOString()}`);
		}
	}
});

test("computeDue collapses missed cron ticks into one", () => {
	const schedule = parseSchedule("0 9 * * *");
	const createdAt = local(2026, 9, 1, 8, 0);
	// offline for a week: owes exactly the latest 09:00
	const now = local(2026, 9, 8, 12, 0);
	assert.equal(computeDue({ schedule, createdAt }, now), local(2026, 9, 8, 9, 0));
	// after recording lastDueAt, nothing more is owed
	assert.equal(computeDue({ schedule, createdAt, due: local(2026, 9, 8, 9, 0) }, now), undefined);
	// next day
	assert.equal(computeDue({ schedule, createdAt, due: local(2026, 9, 8, 9, 0) }, local(2026, 9, 9, 9, 0, 20)), local(2026, 9, 9, 9, 0));
});

test("computeDue for every/once", () => {
	const every = parseSchedule("every 30m");
	const createdAt = local(2026, 9, 8, 10, 0);
	assert.equal(computeDue({ schedule: every, createdAt }, createdAt + 29 * 60_000), undefined);
	assert.equal(computeDue({ schedule: every, createdAt }, createdAt + 31 * 60_000), createdAt + 30 * 60_000);
	// offline for 5h → one due (latest multiple)
	assert.equal(computeDue({ schedule: every, createdAt }, createdAt + 5 * 3_600_000 + 1), createdAt + 10 * 1_800_000);
	assert.equal(computeDue({ schedule: every, createdAt, fired: createdAt + 5 * 3_600_000 }, createdAt + 5 * 3_600_000 + 1), undefined);
	const once = parseSchedule("in 10m", createdAt);
	assert.equal(computeDue({ schedule: once, createdAt }, createdAt + 9 * 60_000), undefined);
	assert.equal(computeDue({ schedule: once, createdAt }, createdAt + 11 * 60_000), createdAt + 10 * 60_000);
	assert.equal(computeDue({ schedule: once, createdAt, fired: createdAt + 11 * 60_000 }, createdAt + 20 * 60_000), undefined);
	// A one-shot the scheduler acted on but did not fire (catch-up declined) has spent its slot too;
	// rolling both stamps back is how a crashed or failed run gets it back.
	assert.equal(computeDue({ schedule: once, createdAt, due: createdAt + 10 * 60_000 }, createdAt + 20 * 60_000), undefined);
	assert.equal(computeDue({ schedule: once, createdAt }, createdAt + 20 * 60_000), createdAt + 10 * 60_000);
	assert.equal(computeNext({ schedule: every, createdAt }, createdAt + 31 * 60_000), createdAt + 60 * 60_000);
});

test("nextRunStamp advances an every job only when its next time is reached", () => {
	const t = local(2026, 11, 2, 8, 0);
	const job = { schedule: { kind: "every", ms: 60_000 }, createdAt: stamp(t) };
	assert.equal(nextRunStamp(job, t + 10_000), stamp(t + 60_000));
	assert.equal(nextRunStamp(job, t + 60_000 - 1), stamp(t + 60_000));
	assert.equal(nextRunStamp(job, t + 60_000), stamp(t + 120_000));
});

test("nextRunStamp bases an every job on its last fire", () => {
	const t = local(2026, 11, 2, 8, 0);
	assert.equal(nextRunStamp({ schedule: { kind: "every", ms: 60_000 }, createdAt: stamp(t), fired: stamp(t + 90_000) }, t + 100_000), stamp(t + 150_000));
});

test("nextRunStamp finds the next cron time strictly after now", () => {
	const createdAt = stamp(local(2026, 11, 1));
	const job = { schedule: { kind: "cron", expr: "0 9 * * *" }, createdAt };
	assert.equal(nextRunStamp(job, local(2026, 11, 2, 8, 0)), stamp(local(2026, 11, 2, 9, 0)));
	assert.equal(nextRunStamp(job, local(2026, 11, 2, 9, 0)), stamp(local(2026, 11, 3, 9, 0)));
});

test("nextRunStamp ends a one-shot when it fires or its time passes", () => {
	const t = local(2026, 11, 2, 8, 0);
	const at = t + 3_600_000;
	const job = { schedule: { kind: "once", at }, createdAt: stamp(t) };
	assert.equal(nextRunStamp(job, t), stamp(at));
	assert.equal(nextRunStamp(job, at), undefined);
	assert.equal(nextRunStamp({ ...job, fired: stamp(t) }, t), undefined);
});

test("nextRunStamp returns undefined for unusable jobs and ignores enabled", () => {
	const now = local(2026, 11, 2, 8, 0);
	for (const job of [
		{},
		{ schedule: { kind: "every", ms: 5 }, createdAt: stamp(now) },
		{ schedule: { kind: "cron", expr: "not a cron" }, createdAt: stamp(now) },
		{ schedule: { kind: "every", ms: 60_000 } },
		{ schedule: { kind: "every", ms: 60_000 }, createdAt: 5 },
	]) assert.doesNotThrow(() => assert.equal(nextRunStamp(job, now), undefined));
	const enabled = { schedule: { kind: "every", ms: 60_000 }, createdAt: stamp(now), enabled: true };
	assert.equal(nextRunStamp(enabled, now), nextRunStamp({ ...enabled, enabled: false }, now));
});

test("nextRunStamp gives no time, and does not throw, when the next time is past what a date can hold", () => {
	// `every 100000000d` is a valid interval. Its next run has no stamp, and the page asks for every job's.
	const now = local(2026, 11, 2, 8, 0);
	assert.equal(nextRunStamp({ schedule: { kind: "every", ms: 8.64e18 }, createdAt: stamp(now) }, now), undefined);
	assert.equal(nextRunStamp({ schedule: { kind: "once", at: 9e15 }, createdAt: stamp(now) }, now), undefined);
	// `stamp` moves a time by the zone's offset first, so the last day of all has no stamp in some zones.
	assert.equal(nextRunStamp({ schedule: { kind: "once", at: 8.64e15 }, createdAt: stamp(now) }, now), undefined);
	assert.equal(nextRunStamp({ schedule: { kind: "once", at: 8.64e15 - 3_600_000 }, createdAt: stamp(now) }, now), undefined, "also in a zone far ahead of UTC");
	const lastWithOne = 8.64e15 - 2 * 86_400_000;
	assert.equal(nextRunStamp({ schedule: { kind: "once", at: lastWithOne }, createdAt: stamp(now) }, now), stamp(lastWithOne), "two days before the end still has one");
});

test("the next run of an every job is worked out, not walked: a start two thousand years back costs nothing and gives the same step", () => {
	const now = local(2026, 11, 2, 8, 0);
	const createdAt = new Date(now).setFullYear(1);
	const began = Date.now();
	const next = computeNext({ schedule: { kind: "every", ms: 60_000 }, createdAt }, now)!;
	assert.ok(Date.now() - began < 100, "no walk through a thousand million minutes");
	assert.ok(next > now && next - now <= 60_000, "the first step after now");
	assert.equal((next - createdAt) % 60_000, 0, "and it is a whole number of steps from the start");
	// A base that is ahead of now (a clock that was wrong) gives its first step, as before.
	assert.equal(computeNext({ schedule: { kind: "every", ms: 60_000 }, createdAt: now + 5_000 }, now), now + 65_000);
});

test("schedule aliases: hourly/daily/weekly, english phrases, chinese", () => {
	assert.deepEqual(parseSchedule("hourly"), { kind: "cron", expr: "0 * * * *" });
	assert.deepEqual(parseSchedule("every hour"), { kind: "cron", expr: "0 * * * *" });
	assert.deepEqual(parseSchedule("once a day"), { kind: "cron", expr: "0 9 * * *" });
	assert.deepEqual(parseSchedule("Weekly"), { kind: "cron", expr: "0 9 * * 1" });
	assert.deepEqual(parseSchedule("每天"), { kind: "cron", expr: "0 9 * * *" });
	assert.deepEqual(parseSchedule("每小时检查"), { kind: "cron", expr: "0 * * * *" });
	assert.deepEqual(parseSchedule("每周"), { kind: "cron", expr: "0 9 * * 1" });
	assert.throws(() => parseSchedule("sometimes"), /an alias \(hourly/);
});

test("a stamp from the future does not wedge the clock forever", () => {
	const now = Date.now();
	const future = now + 30 * 86_400_000; // a wrong clock, later corrected by NTP
	// cron: `since > now` used to make cronLatestBetween return undefined for 30 days.
	const daily = { kind: "cron", expr: "0 9 * * *" } as const;
	assert.notEqual(computeDue({ schedule: daily, createdAt: now - 86_400_000, due: future }, now), undefined, "a daily job still fires");
	// every: `now - base < ms` was true for the whole window.
	assert.notEqual(computeDue({ schedule: { kind: "every", ms: 60_000 }, createdAt: now - 120_000, fired: future }, now), undefined);
	// A createdAt in the future is discarded too: the job is treated as created now, so it waits one
	// interval rather than being stuck for 30 days.
	assert.notEqual(computeDue({ schedule: { kind: "every", ms: 60_000 }, createdAt: future }, now), undefined, "due once, then it runs from its own real stamps");

	assert.equal(clampFuture(future, now), undefined, "a future stamp is not evidence about the past");
	assert.equal(clampFuture(now - 1000, now), now - 1000, "the past is left alone");
	assert.equal(clampFuture(now + 5_000, now), now + 5_000, "a little clock skew is tolerated");
	assert.equal(clampFuture(undefined, now), undefined);
	assert.equal(clampFuture(Number.NaN, now), undefined);

	// A one-shot is the exception: dropping its future stamps would make it owe its single slot all
	// over again, and `run this at 3pm` is not a thing to run twice. runCount says it already went.
	const once = { kind: "once", at: now - 600_000 } as const;
	assert.equal(computeDue({ schedule: once, createdAt: now - 900_000, fired: future }, now), undefined, "already ran, whatever the clock says");
	assert.equal(computeDue({ schedule: once, createdAt: now - 900_000, due: future }, now), undefined, "a slot the scheduler declined is spent too");
	// The retry a failed one-shot gets clears both stamps on purpose, and must still come due.
	assert.notEqual(computeDue({ schedule: once, createdAt: now - 900_000 }, now), undefined, "the deliberate retry is not blocked");
});

test("a stamp is this machine's time, carrying the offset that makes it an instant", () => {
	// Everything pi-loops writes goes through this: cron expressions are matched against this
	// machine's clock, and a file whose timestamps are eight hours from the screen describing them
	// is a file nobody can read against what they just did.
	const at = Date.UTC(2026, 8, 11, 12, 37, 59, 405);
	const s = stamp(at);
	assert.equal(Date.parse(s), at, "the instant survives the spelling");
	assert.match(s, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/, "and says which clock it came off");
	assert.equal(s.slice(0, 19), new Date(at).toLocaleString("sv-SE").replace(" ", "T"), "the wall clock is the local one");

	// What was written before this convention — and by pi — still reads back the same.
	assert.equal(Date.parse("2026-09-11T12:37:59.405Z"), at, "a UTC stamp is still an instant");
	const mixed = ["2026-09-11T12:37:59.405Z", stamp(at + 1000)].sort((a, b) => Date.parse(a) - Date.parse(b));
	assert.equal(Date.parse(mixed[0]), at, "and the two spellings order by moment, not by text");
});

test("scheduleWords says the common cron shapes in words and leaves anything else as it is", () => {
	const words = (spec: string) => scheduleWords(parseSchedule(spec));
	assert.equal(words("hourly"), "every hour");
	assert.equal(words("daily"), "daily 09:00");
	assert.equal(words("weekly"), "weekly Mon 09:00");
	assert.equal(words("30 18 * * 1-5"), "weekdays 18:30");
	assert.equal(words("0 0 * * 0"), "weekly Sun 00:00");
	assert.equal(words("0 0 * * 7"), "weekly Sun 00:00");
	assert.equal(words("*/15 * * * *"), "every 15 min");
	assert.equal(words("*/1 * * * *"), "every minute");
	assert.equal(words("*/30 * * * *"), "every 30 min");
	// A step that does not divide the hour is irregular across hour boundaries: no honest words, the
	// expression stays. `0 9-17` and lists are not one interval either.
	for (const raw of ["*/7 * * * *", "*/45 * * * *", "0 9 1 * *", "0 9 * * 1,3", "0 9-17 * * *"]) assert.equal(words(raw), raw, raw);
	assert.equal(words("every 30m"), "every 30m");
});
