// The mutants of src/hooks.ts, the gate that loads project hooks only with trust. Each one is
// killed by the test of test/hooks.test.ts that its command names. Run them with
// `node scripts/mutate.mjs hooks-trust`; the format is in scripts/mutate.mjs.
const SRC = "src/hooks.ts";
const TEST = "test/hooks.test.ts";
/** One test of test/hooks.test.ts, picked by a regular expression on its name. */
const named = (pattern) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, TEST],
	files: [TEST],
});

export default [
	{
		id: "01",
		title: "a project's hooks.toml loads in an untrusted project",
		file: SRC,
		find: "if (allowProject && this.opts.projectTrust !== true) {",
		replace: "if (false) {",
		commands: [named("^a project's own hooks.toml loads only for a trusted project")],
	},
];
