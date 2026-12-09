const SRC = "src/hooks.ts";
const TEST = "test/hooks.test.ts";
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
