// The mutant of the modes each executor runs (src/engine.ts `CEILING`, asked by `decideDrain` for the
// view's kind): an attended row waits for a window, never runs in the background. Run it with
// `node scripts/mutate.mjs executor-ceiling`; the format is in scripts/mutate.mjs.
const TEST = "test/engine.test.ts";

export default [
	{
		id: "01",
		title: "the background runs an attended row",
		file: "src/engine.ts",
		find: "if (!CEILING[view.kind](row.mode)) {",
		replace: "if (false) {",
		commands: [{ argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", TEST], files: [TEST] }],
	},
];
