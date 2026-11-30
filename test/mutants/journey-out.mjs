// The mutants of test/journey/run.mjs, the check that its default output directory is this user's
// alone. Each one is killed by the test of test/check-exits.test.ts that its command names. Run them
// with `node scripts/mutate.mjs journey-out`; the format is in scripts/mutate.mjs.
const SRC = "test/journey/run.mjs";
const TEST = "test/check-exits.test.ts";
/** One test of test/check-exits.test.ts, picked by a regular expression on its name. */
const named = (pattern) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, TEST],
	files: [TEST],
});

export default [
	{
		id: "01",
		title: "the default output directory is used whoever made it",
		file: SRC,
		find: "if (!process.env.PI_JOURNEY_OUT && process.getuid) {",
		replace: "if (false) {",
		commands: [named("^\\[journey-out\\]")],
	},
];
