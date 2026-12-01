// The mutants of the modes each executor runs (src/engine.ts `CEILING`, asked by `decideDrain` for the
// view's kind): an attended row waits for a window, and the background runs one only, a plain job's
// `/cron run` row of a closed conversation, as that job's turn, capped and guarded, and only while the
// job is on (issue #272). Run it with `node scripts/mutate.mjs executor-ceiling`; the format is in
// scripts/mutate.mjs.
const TEST = "test/engine.test.ts";
const HELD = "test/background-executor.test.ts";
const held = [{ argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", HELD], files: [HELD] }];

export default [
	{
		id: "01",
		title: "the background runs an attended row",
		file: "src/engine.ts",
		find: "if (!CEILING[view.kind](row.mode)) {",
		replace: "if (false) {",
		commands: [{ argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", TEST], files: [TEST] }],
	},
	{
		id: "02",
		title: "a drain a /cron run row opens admits every attended row of the lane",
		file: "src/background-executor.ts",
		find: 'if (manualRun && row.mode === "attended" && row.id !== manualRun.id) return "turn rows wait for a window";',
		replace: "",
		commands: held,
	},
	{
		id: "03",
		title: "the background runs a disabled job's /cron run row",
		file: "src/host-runtime.ts",
		find: "!canHold(job.sessionId) || !job.enabled) continue;",
		replace: "!canHold(job.sessionId)) continue;",
		commands: held,
	},
	{
		id: "04",
		title: "a /cron run turn in the background runs without the guard",
		file: "src/background-executor.ts",
		find: "parentCwd: cwd, guard });",
		replace: 'parentCwd: cwd, guard: row.source.startsWith("cron-run:") ? undefined : guard });',
		commands: held,
	},
];
