const named = (pattern, file) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, file],
	files: [file],
});

export default [
	{
		id: "01", title: "the goal reader keeps an old waiting state after a clear", file: "src/session-goal.ts",
		find: 'if (status !== undefined) return { status: status === "waiting", end };',
		replace: 'if (status === "waiting") return { status: true, end };',
		commands: [named("a list reads the latest valid goal past the head", "test/conversation-rows.test.ts")],
	},
	{
		id: "02", title: "a message can masquerade as a goal entry", file: "src/session-goal.ts",
		find: '"type" in entry && entry.type === "custom" && ', replace: "",
		commands: [named("a list reads the latest valid goal past the head", "test/conversation-rows.test.ts")],
	},
	{
		id: "03", title: "the browser hides a waiting goal", file: "src/web/page.js",
		find: 'if (r.goalWaiting === true) meta.append(spanOf("", "goal: waiting on you"));', replace: "",
		commands: [named("a conversation row marks a waiting goal separately", "test/web-page.test.ts")],
	},
	{
		id: "04", title: "the sessions command hides a waiting goal", file: "src/cli.ts",
		find: 'const goal = await readWaitingGoal(s.file) ? "  [goal: waiting on you]" : "";', replace: 'const goal = "";',
		commands: [named("pi-loops sessions prints one line a person can tell sessions apart by", "test/cli.test.ts")],
	},
	{
		id: "05", title: "the goal reader misses a Unicode-escaped clear", file: "src/session-goal.ts",
		find: "if (!line.includes(GOAL_MARKER) && !line.includes(UNICODE_ESCAPE)) return undefined;",
		replace: "if (!line.includes(GOAL_MARKER)) return undefined;",
		commands: [named("a list reads the latest valid goal past the head", "test/conversation-rows.test.ts")],
	},
];
