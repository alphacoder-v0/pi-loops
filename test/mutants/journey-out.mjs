const SRC = "test/journey/run.mjs";
const TEST = "test/check-exits.test.ts";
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
