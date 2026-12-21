// The refusal names pi-loops' absence when that is the cause. The mutant drops the branch.
const page = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=\\[refusal-truth\\]", "test/page-server.test.ts"],
	files: ["test/page-server.test.ts"],
};

export default [
	{
		id: "01", title: "a command of ours gets the built-in answer again", file: "src/page-server.ts",
		find: "\tif (child.catalog.piLoopsLoaded === false && PI_LOOPS_COMMANDS.includes(name)) {", replace: "\tif (false) {",
		commands: [page],
	},
];
