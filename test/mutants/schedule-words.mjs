// The panel's words parse as themselves (parseScheduleWords). Each mutant undoes one part of that read.
const schedule = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=parseSchedule", "test/schedule.test.ts"],
	files: ["test/schedule.test.ts"],
};

export default [
	{
		id: "01", title: "every minute is not the clock-aligned minute step", file: "src/schedule.ts",
		find: "	if (lower === \"every minute\") return { kind: \"cron\", expr: \"*/1 * * * *\" };", replace: "	if (false) return { kind: \"cron\", expr: \"*/1 * * * *\" };",
		commands: [schedule],
	},
	{
		id: "02", title: "a step that divides the hour is not clock-aligned", file: "src/schedule.ts",
		find: "	if (60 % n === 0) return { kind: \"cron\", expr: `*/${n} * * * *` };", replace: "	if (false) return { kind: \"cron\", expr: `*/${n} * * * *` };",
		commands: [schedule],
	},
	{
		id: "03", title: "a step that does not divide the hour is not the relative every", file: "src/schedule.ts",
		find: "	return { kind: \"every\", ms: n * 60_000 };", replace: "	if (n * 60_000 > 0) return undefined;\n	return { kind: \"every\", ms: n * 60_000 };",
		commands: [schedule],
	},
	{
		id: "04", title: "a zero step is not refused", file: "src/schedule.ts",
		find: "	if (n < 1) throw new Error(`invalid schedule \"${text}\": the minimum every interval is 1m`);", replace: "",
		commands: [schedule],
	},
	{
		id: "05", title: "bare weekdays do not land on 09:00", file: "src/schedule.ts",
		find: "	if (lower === \"weekdays\") return { kind: \"cron\", expr: \"0 9 * * 1-5\" };", replace: "	if (false) return { kind: \"cron\", expr: \"0 9 * * 1-5\" };",
		commands: [schedule],
	},
	{
		id: "06", title: "a time no clock has is not refused", file: "src/schedule.ts",
		find: "	if (!time) throw new Error(`invalid schedule \"${text}\": no such time ${hh}:${mm}`);", replace: "	if (!time) return undefined;",
		commands: [schedule],
	},
	{
		id: "07", title: "the hour is not range-checked", file: "src/schedule.ts",
		find: "	if (!Number.isInteger(h) || h > 23 || !Number.isInteger(m) || m > 59) return undefined;", replace: "	if (!Number.isInteger(h) || !Number.isInteger(m) || m > 59) return undefined;",
		commands: [schedule],
	},
	{
		id: "08", title: "the minute is not range-checked", file: "src/schedule.ts",
		find: "	if (!Number.isInteger(h) || h > 23 || !Number.isInteger(m) || m > 59) return undefined;", replace: "	if (!Number.isInteger(h) || h > 23 || !Number.isInteger(m)) return undefined;",
		commands: [schedule],
	},
	{
		id: "09", title: "daily and weekdays do not take their own day field", file: "src/schedule.ts",
		find: "	return CLOCKED_DOW[head];", replace: "	if (CLOCKED_DOW[head] !== undefined) return undefined;\n	return CLOCKED_DOW[head];",
		commands: [schedule],
	},
	{
		id: "10", title: "a word after daily or weekdays still parses", file: "src/schedule.ts",
		find: "	if (dayWord) return undefined;\n	return CLOCKED_DOW[head];", replace: "	return CLOCKED_DOW[head];",
		commands: [schedule],
	},
	{
		id: "11", title: "a full day name does not parse", file: "src/schedule.ts",
		find: "	sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tuesday: 2, wed: 3, wednesday: 3,", replace: "	sun: 0, mon: 1, tue: 2, wed: 3,",
		commands: [schedule],
	},
	{
		id: "12", title: "weekly with a day and a time does not parse", file: "src/schedule.ts",
		find: "		return day === undefined ? undefined : String(day);", replace: "		if (day !== undefined) return undefined;\n		return day === undefined ? undefined : String(day);",
		commands: [schedule],
	},
	{
		id: "13", title: "the words are never tried in parseSchedule", file: "src/schedule.ts",
		find: "	const words = parseScheduleWords(text);\n	if (words) return words;", replace: "",
		commands: [schedule],
	},
	{
		id: "14", title: "the plural minutes do not parse", file: "src/schedule.ts",
		find: "	const step = /^every (\\d+) (?:min|mins|minutes)$/.exec(lower);", replace: "	const step = /^every (\\d+) mins?$/.exec(lower);",
		commands: [schedule],
	},
	{
		id: "15", title: "every day at does not parse", file: "src/schedule.ts",
		find: "		.replace(/^every day at\\s+/, \"daily \")", replace: "",
		commands: [schedule],
	},
	{
		id: "16", title: "weekdays at does not parse", file: "src/schedule.ts",
		find: "		.replace(/^weekdays at\\s+/, \"weekdays \")", replace: "",
		commands: [schedule],
	},
	{
		id: "17", title: "every day-name at does not parse", file: "src/schedule.ts",
		find: "		.replace(/^every ([a-z]+) at\\s+/, \"weekly $1 \");", replace: "",
		commands: [schedule],
	},
];
