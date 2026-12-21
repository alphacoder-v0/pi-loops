// Mutants for the longest-prefix schedule count in src/args.ts (scheduleTokenCount). Each misreads
// where the schedule ends and the prompt begins; the terminal-path tests must fail.
const args = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=parseAddArgs", "test/args.test.ts"],
	files: ["test/args.test.ts"],
};

export default [
	{
		id: "01", title: "shortest prefix first: the clocked time opens the prompt", file: "src/args.ts",
		find: "	for (let count = Math.min(5, rest); count > 1; count--) {", replace: "	for (let count = 2; count <= Math.min(5, rest); count++) {",
		commands: [args],
	},
	{
		id: "02", title: "the loose zh alias swallows the prompt", file: "src/args.ts",
		find: "		if (text.includes(\"每\") && normalizeScheduleAlias(text) !== undefined) continue;", replace: "",
		commands: [args],
	},
	{
		id: "03", title: "the count caps below the bare cron's five", file: "src/args.ts",
		find: "Math.min(5, rest)", replace: "Math.min(3, rest)",
		commands: [args],
	},
	{
		id: "04", title: "a quoted schedule token is not whole by itself", file: "src/args.ts",
		find: "	if (head.quoted || lower.startsWith(\"@\")) return 1;", replace: "",
		commands: [args],
	},
];
