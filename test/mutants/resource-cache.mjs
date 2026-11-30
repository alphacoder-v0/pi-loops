// The mutants of the one cache of loaded sub-session resources (src/sdk-runner.ts): a loop's and a
// check's set per project, a held turn's per conversation, all released when idle and when pi-loops
// stops, and only conversations counted against HELD_RESOURCES_MAX. Run them with
// `node scripts/mutate.mjs resource-cache`; the format is in scripts/mutate.mjs.
const TEST = "test/sdk-runner.test.ts";
const named = (pattern) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, TEST],
	files: [TEST],
});

export default [
	{
		id: "01",
		title: "pi-loops stopping releases only the conversations' sets",
		file: "src/sdk-runner.ts",
		find: "const victims = idle.filter(([, e]) => now - e.lastUsed >= idleMs);",
		replace: "const victims = idle.filter(([, e]) => e.held && now - e.lastUsed >= idleMs);",
		commands: [named("^pi-loops stopping shuts a loop's set")],
	},
	{
		id: "02",
		title: "a loop's set counts against the conversations' cap",
		file: "src/sdk-runner.ts",
		find: "if (candidate[1].held && !victims.includes(candidate)) victims.push(candidate);",
		replace: "if (!victims.includes(candidate)) victims.push(candidate);",
		commands: [named("^pi-loops stopping shuts a loop's set")],
	},
	{
		id: "03",
		title: "a held turn's set follows the project's files as a loop's does",
		file: "src/sdk-runner.ts",
		find: "const stamp = held ? null : resourceStamp(req.cwd, deps.agentDir);",
		replace: "const stamp = resourceStamp(req.cwd, deps.agentDir);",
		commands: [named("^pi-loops stopping shuts a loop's set")],
	},
];
