const file = "test/loop-run.test.ts";
const commands = [{
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=follow-up]", file],
	files: [file],
}];

export default [
	{
		id: "01", title: "a receipt can be replayed", file: "src/guard.ts",
		find: "!seat.pendingBash.delete(event.toolCallId)", replace: "!seat.pendingBash.has(event.toolCallId)", commands,
	},
	{
		id: "02", title: "a lost claim can defer a loop", file: "src/follow-up.ts",
		find: "!owns", replace: "false", commands,
	},
	{
		id: "03", title: "a quiet request leaves the old schedule active", file: "src/follow-up.ts",
		find: 'quiet: mode === "quiet"', replace: "quiet: false", commands,
	},
	{
		id: "04", title: "the prompt hides an explicit skill", file: "src/protocol.ts",
		find: 'const prefix = explicit ? explicit + " " : "";', replace: 'const prefix = "";', commands,
	},
	{
		id: "05", title: "a missing skill silently starts a turn", file: "src/sdk-runner.ts",
		find: "if (!skill) return name;", replace: "if (!skill) return;", commands,
	},
	{
		id: "06", title: "a dated wake uses an implicit timezone", file: "src/clock.ts",
		find: 'return refuse("a dated wake needs a UTC offset or Z.");', replace: "", commands: [{
			argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test",
				"--test-name-pattern=a dated wake", "test/clock.test.ts"],
			files: ["test/clock.test.ts"],
		}],
	},
	{
		id: "07", title: "a retiring loop promises a wake", file: "src/clock.ts",
		find: 'job.schedule.kind === "once") return refuse(', replace: 'false) return refuse(', commands,
	},
	{
		id: "08", title: "the in-flight wake is missed", file: "src/follow-up.ts",
		find: "current && !history.some", replace: "false && !history.some", commands,
	},
	{
		id: "09", title: "an old caller writes during a retry", file: "src/follow-up.ts",
		find: "run.started_at === row.run.started_at", replace: "true", commands,
	},
	{
		id: "10", title: "a retry reuses the previous wake count", file: "src/follow-up.ts",
		find: "Date.parse(r.startedAt) >= Date.parse(current.started_at)", replace: "true", commands,
	},
];
