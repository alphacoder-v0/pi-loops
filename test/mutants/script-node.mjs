// The mutants of the node that runs a script for pi-loops (src/host-control.ts `scriptNode`, and the
// launcher's node in src/cli.ts): a pi that is not node (bun, a single executable application) must
// never hand its own binary a script. Run them with `node scripts/mutate.mjs script-node`; the format
// is in scripts/mutate.mjs.
const run = (file, pattern) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, file],
	files: [file],
});

export default [
	{
		id: "01",
		title: "a pi that is not node runs scripts on its own binary",
		file: "src/host-control.ts",
		find: "if (!runtime.notNode) return { node: runtime.execPath, version: runtime.version };",
		replace: "return { node: runtime.execPath, version: runtime.version };",
		commands: [run("test/host-ensure.test.ts", "single executable application"), run("test/cli.test.ts", "is not node")],
	},
	{
		id: "02",
		title: "the launcher names this process's binary",
		file: "src/cli.ts",
		find: "return { ...at, node: scriptNode(runtime).node };",
		replace: "return { ...at, node: runtime.execPath };",
		commands: [run("test/cli.test.ts", "is not node")],
	},
	{
		id: "03",
		title: "a single executable application counts as node",
		file: "src/host-control.ts",
		find: ': sea ? "a single executable application" : undefined;',
		replace: ": undefined;",
		commands: [run("test/host-ensure.test.ts", "single executable application")],
	},
	{
		id: "04",
		title: "the launcher of a pi under bun names node on PATH, not bun",
		file: "src/cli.ts",
		find: 'if (runtime.notNode !== "a single executable application") return { ...at, node: runtime.execPath };',
		replace: "if (!runtime.notNode) return { ...at, node: runtime.execPath };",
		commands: [run("test/cli.test.ts", "is not node")],
	},
	{
		id: "05",
		title: "with no trusted node the launcher is written to look node up as it runs",
		file: "src/cli.ts",
		find: "return { ...at, why: err instanceof Error ? err.message : String(err) };",
		replace: 'return { ...at, node: "", why: err instanceof Error ? err.message : String(err) };',
		commands: [run("test/cli.test.ts", "is not node")],
	},
];
