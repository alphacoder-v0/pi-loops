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
		id: "03", title: "the relative step is not the minutes it says", file: "src/schedule.ts",
		find: "	return { kind: \"every\", ms: n * 60_000 };", replace: "	return { kind: \"every\", ms: n * 30_000 };",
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
		find: "	if (!time) throw new Error(`invalid schedule \"${text}\": no such time ${hh}${mm === undefined ? \"\" : `:${mm}`}${ampm ?? \"\"}`);", replace: "	if (!time) return undefined;",
		commands: [schedule],
	},
	{
		id: "07", title: "the hour is not range-checked", file: "src/schedule.ts",
		find: "	if (mm === undefined || h > 23) return undefined;", replace: "	if (mm === undefined) return undefined;",
		commands: [schedule],
	},
	{
		id: "08", title: "the minute is not range-checked", file: "src/schedule.ts",
		find: "	if (!Number.isInteger(m) || m > 59) return undefined;", replace: "	if (!Number.isInteger(m)) return undefined;",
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
	{
		id: "18", title: "the long unit words do not parse", file: "src/schedule.ts",
		find: "compact.match(/\\d+(?:\\.\\d+)?(?:milliseconds|ms|seconds|second|minutes|minute|mins|min|hours|hour|weeks|week|days|day|m|s|h|d|w)/g)", replace: "compact.match(/\\d+(?:\\.\\d+)?(?:ms|s|m|h|d|w)/g)",
		commands: [schedule],
	},
	{
		id: "19", title: "spaces inside a duration are not stripped", file: "src/schedule.ts",
		find: "	const compact = counted.replace(/\\s+/g, \"\");", replace: "	const compact = counted;",
		commands: [schedule],
	},
	{
		id: "20", title: "every and in do not read past the second token", file: "src/schedule.ts",
		find: "	if ((head === \"every\" || head === \"in\") && tokens.length >= 2) {", replace: "	if ((head === \"every\" || head === \"in\") && tokens.length === 2) {",
		commands: [schedule],
	},
	{
		id: "21", title: "the chinese minute step does not parse", file: "src/schedule.ts",
		find: "	const minutes = /^每\\s*(\\d+(?:\\.\\d+)?)\\s*分钟$/.exec(lower);", replace: "	const minutes = null;",
		commands: [schedule],
	},
	{
		id: "22", title: "the chinese hour step does not parse", file: "src/schedule.ts",
		find: "	const hours = /^每\\s*(\\d+(?:\\.\\d+)?)\\s*(?:个)?小时$/.exec(lower);", replace: "	const hours = null;",
		commands: [schedule],
	},
	{
		id: "23", title: "a chinese step that divides its cycle is not clock-aligned", file: "src/schedule.ts",
		find: "if (cycle > 0 && Number.isInteger(n) && cycle % n === 0) return { kind: \"cron\", expr: cron(n) };", replace: "if (cycle > 0 && Number.isInteger(n) && cycle % n !== 0) return { kind: \"cron\", expr: cron(n) };",
		commands: [schedule],
	},
	{
		id: "24", title: "a chinese step below the minimum is not refused", file: "src/schedule.ts",
		find: "	if (!(ms >= EVERY_MIN_MS)) throw new Error(`invalid schedule \"${text}\": the minimum every interval is 1m`);", replace: "",
		commands: [schedule],
	},
	{
		id: "25", title: "pm does not add twelve", file: "src/schedule.ts",
		find: "		return { h: (h % 12) + (ampm === \"pm\" ? 12 : 0), m };", replace: "		return { h: h % 12, m };",
		commands: [schedule],
	},
	{
		id: "26", title: "a twelve-hour hour past twelve is not refused", file: "src/schedule.ts",
		find: "		if (h < 1 || h > 12) return undefined;", replace: "		if (false) return undefined;",
		commands: [schedule],
	},
	{
		id: "27", title: "the twelve-hour edge hours do not wrap", file: "src/schedule.ts",
		find: "(h % 12) + (ampm === \"pm\" ? 12 : 0)", replace: "h + (ampm === \"pm\" ? 12 : 0)",
		commands: [schedule],
	},
	{
		id: "28", title: "a leading article is no one", file: "src/schedule.ts",
		find: ".replace(/^(?:a|an)\\s+/, \"1 \").", replace: ".",
		commands: [schedule],
	},
	{
		id: "29", title: "a leading half is no half", file: "src/schedule.ts",
		find: ".replace(/^half\\s+(?:an?\\s+)?/, \"0.5 \");", replace: ";",
		commands: [schedule],
	},
	{
		id: "30", title: "a bare twelve-hour hour reads as no hour", file: "src/schedule.ts",
		find: "	const m = mm === undefined ? 0 : Number(mm);", replace: "	if (mm === undefined) return undefined;\n	const m = Number(mm);",
		commands: [schedule],
	},
	{
		id: "31", title: "the afternoon words do not add twelve", file: "src/schedule.ts",
		find: "if (period === \"\u4e0b\u5348\" || period === \"\u4e2d\u5348\") return hour < 12 ? hour + 12 : 12;", replace: "if (period === \"\u4e0b\u5348\" || period === \"\u4e2d\u5348\") return hour < 12 ? hour : 12;",
		commands: [schedule],
	},
	{
		id: "32", title: "the late evening twelve is not the midnight the words mean", file: "src/schedule.ts",
		find: "if (period === \"\u665a\u4e0a\") return hour === 12 ? 0 : hour + 12;", replace: "if (period === \"\u665a\u4e0a\") return hour + 12;",
		commands: [schedule],
	},
	{
		id: "33", title: "the half after the hour word is no half", file: "src/schedule.ts",
		find: "if (word === \"\u534a\") return 30;", replace: "if (word === \"\u534a\") return 0;",
		commands: [schedule],
	},
	{
		id: "34", title: "a minute past the clock is not refused", file: "src/schedule.ts",
		find: "return m <= 59 ? m : undefined;", replace: "return m;",
		commands: [schedule],
	},
	{
		id: "35", title: "the working days are not the weekdays", file: "src/schedule.ts",
		find: "if (word === \"\u5de5\u4f5c\u65e5\") return \"1-5\";", replace: "if (word === \"\u5de5\u4f5c\u65e5\") return \"*\";",
		commands: [schedule],
	},
	{
		id: "36", title: "a spec that carries a time still answers the alias nine", file: "src/schedule.ts",
		find: "if (carriesTime) return undefined;", replace: "",
		commands: [schedule],
	},
	{
		id: "37", title: "a malformed chinese time is not refused", file: "src/schedule.ts",
		find: "if (!time) throw new Error(`invalid schedule \"${text}\": no such time ${rest}`);", replace: "if (!time) return undefined;",
		commands: [schedule],
	},
	{
		id: "38", title: "an hour past twelve with a period word is not refused", file: "src/schedule.ts",
		find: "if (hour > 12) return undefined;", replace: "if (false) return undefined;",
		commands: [schedule],
	},
	{
		id: "39", title: "the part of day is not the hour's am or pm", file: "src/schedule.ts",
		find: "const ampm = part[1] === \"morning\" ? \"am\" : \"pm\";", replace: "const ampm = \"am\";",
		commands: [schedule],
	},
	{
		id: "40", title: "night's twelve is not the midnight the word means", file: "src/schedule.ts",
		find: "const h = part[1] === \"night\" && Number(part[2]) === 12 ? 0 : time.h;", replace: "const h = time.h;",
		commands: [schedule],
	},
	{
		id: "41", title: "a part-of-day time no clock has is not refused", file: "src/schedule.ts",
		find: "if (!time) throw new Error(`invalid schedule \"${text}\": no such time ${part[2]}${part[3] === undefined ? \"\" : `:${part[3]}`}${ampm}`);", replace: "if (!time) return undefined;",
		commands: [schedule],
	},
	{
		id: "42", title: "the parts of day do not parse", file: "src/schedule.ts",
		find: "return zhClockedWords(lower, text) ?? stepWords(lower, text) ?? dayPartWords(lower, text) ?? clockedWords(lower, text) ?? zhStepWords(lower, text);", replace: "return zhClockedWords(lower, text) ?? stepWords(lower, text) ?? clockedWords(lower, text) ?? zhStepWords(lower, text);",
		commands: [schedule],
	},
	{
		id: "43", title: "the chinese day step does not parse", file: "src/schedule.ts",
		find: "const days = /^\u6bcf\\s*(\\d+(?:\\.\\d+)?)\\s*\u5929$/.exec(lower);", replace: "const days = null;",
		commands: [schedule],
	},
	{
		id: "44", title: "the chinese week step does not parse", file: "src/schedule.ts",
		find: "const weeks = /^\u6bcf\\s*(\\d+(?:\\.\\d+)?)\\s*(?:\u4e2a)?\u5468$/.exec(lower);", replace: "const weeks = null;",
		commands: [schedule],
	},
	{
		id: "45", title: "a step of days is no clock pattern", file: "src/schedule.ts",
		find: "if (cycle > 0 && Number.isInteger(n) && cycle % n === 0) return { kind: \"cron\", expr: cron(n) };", replace: "if (Number.isInteger(n) && cycle % n === 0) return { kind: \"cron\", expr: cron(n) };",
		commands: [schedule],
	},
	{
		id: "46", title: "the once words do not parse back", file: "src/schedule.ts",
		find: "	if ((head === \"at\" || head === \"once\") && tokens.length <= 3) {", replace: "	if (false) {",
		commands: [schedule],
	},
	{
		id: "47", title: "a day the month does not have is not refused", file: "src/schedule.ts",
		find: "if (mo >= 1 && mo <= 12 && d >= 1 && d <= daysIn && hh <= 23 && mm <= 59) return", replace: "if (true) return",
		commands: [schedule],
	},
	{
		id: "48", title: "the once words read a month early", file: "src/schedule.ts",
		find: "new Date(y, mo - 1, d, hh, mm).getTime()", replace: "new Date(y, mo, d, hh, mm).getTime()",
		commands: [schedule],
	},
	{
		id: "49", title: "the hour is not ranged", file: "src/schedule.ts",
		find: "hh <= 23 && mm <= 59", replace: "hh <= 24 && mm <= 60",
		commands: [schedule],
	},
	{
		id: "50", title: "daily at does not drop its at", file: "src/schedule.ts",
		find: "		.replace(/^daily at\\s+/, \"daily \")\n", replace: "",
		commands: [schedule],
	},
	{
		id: "99", title: "a bare date is not refused as the midnight-UTC trap", file: "src/schedule.ts",
		find: "		if (/^\\d{4}-\\d{2}-\\d{2}$/.test(tokens[1])) throw new Error(`invalid timestamp \"${tokens[1]}\": a date with no time reads as midnight UTC, not local — write the time you mean, e.g. ${tokens[1]}T18:00`);", replace: "",
		commands: [schedule],
	},
];
