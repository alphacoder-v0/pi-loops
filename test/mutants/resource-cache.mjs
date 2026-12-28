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
	{
		id: "04",
		title: "a held turn does not take the trust its request carries",
		file: "src/sdk-runner.ts",
		find: "const trusted = (held && !!req.trusted) || deps.isTrusted(req.cwd);",
		replace: "const trusted = deps.isTrusted(req.cwd);",
		commands: [named("^a held turn takes the trust its request carries")],
	},
	{
		id: "05",
		title: "a held turn is told its project is not trusted",
		file: "src/sdk-runner.ts",
		find: "if (!held && !trusted) warnUntrusted(req.cwd, deps);",
		replace: "if (!trusted) warnUntrusted(req.cwd, deps);",
		commands: [named("^a held turn takes the trust its request carries")],
	},
	{
		id: "06",
		title: "a held turn is told a loop's extension did not load",
		file: "src/sdk-runner.ts",
		find: "if (!held) deps.notice?.(",
		replace: "deps.notice?.(",
		commands: [named("^a held turn takes the trust its request carries")],
	},
	{
		id: "07",
		title: "two loads of one conversation at once each make a set",
		file: "src/sdk-runner.ts",
		find: "	let entry = loadedResources.get(key);\n	if (!entry) {\n		const loading",
		replace: "	let entry = held ? undefined : loadedResources.get(key);\n	if (!entry) {\n		const loading",
		commands: [named("^a held turn takes the trust its request carries")],
	},
	{
		id: "08",
		title: "a new sibling in a nested skill directory stays hidden",
		file: "src/sdk-runner.ts",
		find: 'if (path.basename(filePath) === "SKILL.md") watched.add(path.dirname(baseDir));',
		replace: "",
		commands: [{
			argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=skill-folder",
				"test/skill-session.test.ts"],
			files: ["test/skill-session.test.ts"],
		}],
	},
];
