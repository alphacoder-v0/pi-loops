function command(file, match) {
	return {
		argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=" + match, file],
		files: [file],
	};
}

const args = command("test/args.test.ts", "parseAddArgs");

export default [
	{
		id: "01", title: "a quoted prompt extends the schedule", file: "src/args.ts",
		find: "end < tokens.length && !tokens[end].quoted", replace: "end < tokens.length",
		commands: [args],
	},
	{
		id: "02", title: "a bad clock selects the shorter alias", file: "src/schedule.ts",
		find: "const match = start.exec(lower);",
		replace: "const match = start.exec(lower); if (match) try { parseSchedule(match[0]); } catch { continue; }",
		commands: [args],
	},
	{
		id: "03", title: "a duration stops after five words", file: "src/schedule.ts",
		find: 'if (match) return match[0].split(" ").length;',
		replace: 'if (match) return Math.min(5, match[0].split(" ").length);',
		commands: [args],
	},
	{
		id: "04", title: "a clock in a recipe prompt changes the job time", file: "src/recipe.ts",
		find: "parts.push(quote(job.schedule),", replace: "parts.push(q(job.schedule),",
		commands: [command("test/recipe.test.ts", "addLineFor")],
	},
];
