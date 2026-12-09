const TEST = "test/clock-scenes.test.ts";
const named = (pattern) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, TEST],
	files: [TEST],
});

export default [
	{
		id: "01",
		title: "a stopped run's closing leaves fired as it was, so the slot it ran is due again",
		file: "src/loop-run.ts",
		find: '(end.how === "succeeded" || end.how === "failed" || end.how === "stopped") && firedBy(row) !== undefined',
		replace: '(end.how === "succeeded" || end.how === "failed") && firedBy(row) !== undefined',
		commands: [named("\\[stop-spends-slot\\]")],
	},
	{
		id: "02",
		title: "a person's stop hands the row back, as a stop nobody asked for does",
		file: "src/settle.ts",
		find: '\t\treturn { row: { do: "leave", exit: "stopped" } };',
		replace: '\t\treturn { row: { do: "owed" } };',
		commands: [named("\\[stop-spends-slot\\]")],
	},
	{
		id: "03",
		title: "the tick that writes a follow-up's row leaves the follow-up in the clock",
		file: "src/clock.ts",
		find: "\t\t\tconst next: JobClock = { ...current };\n\t\t\tdropFollowup(next, now);",
		replace: "\t\t\tconst next: JobClock = { ...current };",
		commands: [named("\\[wake-once\\]")],
	},
];
