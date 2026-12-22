// A bare clock one-shot (`at 6pm`) reads as its next local occurrence, and a non-ISO token is refused.
const schedule = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=bare clock", "test/schedule.test.ts"],
	files: ["test/schedule.test.ts"],
};

export default [
	{
		id: "01", title: "the meridiem hour is not ranged", file: "src/schedule.ts",
		find: "meridiem ? h < 1 || h > 12 : h > 23", replace: "meridiem ? false : h > 23",
		commands: [schedule],
	},
	{
		id: "02", title: "a passed hour does not roll to tomorrow", file: "src/schedule.ts",
		find: "\treturn new Date(at.getFullYear(), at.getMonth(), at.getDate() + 1, hour, m).getTime();\n", replace: "\treturn today.getTime();\n",
		commands: [schedule],
	},
	{
		id: "03", title: "a bare number is a timestamp again", file: "src/schedule.ts",
		find: "\tif (!/^\\d{4}-\\d{2}-\\d{2}T/.test(tokens[1])) throw new Error(`invalid timestamp \"${tokens[1]}\" (use ISO 8601, e.g. 2026-09-08T18:00, or a clock, e.g. at 6pm)`);\n", replace: "",
		commands: [schedule],
	},
];
