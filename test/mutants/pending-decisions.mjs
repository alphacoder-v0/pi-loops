const check = (file, pattern) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, file],
	files: [file],
});

export default [
	{
		id: "01", title: "a report requests approval", file: "src/protocol.ts",
		find: 'tag === "decision" ? "checkpoint" : "news"', replace: '"checkpoint"',
		commands: [check("test/protocol.test.ts", "^only a decision block")],
	},
	{
		id: "02", title: "an omitted deadline stops a long loop", file: "src/sdk-runner.ts",
		find: "runDeadline(req.timeoutMs, () => {", replace: "runDeadline(req.timeoutMs ?? 900_000, () => {",
		commands: [check("test/loop-run.test.ts", "^a twenty-minute loop")],
	},
];
