// The mutant of the names an MCP tool may not take (src/mcp.ts `mcpTaken`): pi's built-ins first.
// A tool named as a built-in otherwise replaces it in every run it is given to. Run it with
// `node scripts/mutate.mjs mcp-names`; the format is in scripts/mutate.mjs.
const TEST = "test/mcp.test.ts";

export default [
	{
		id: "01",
		title: "a taken set leaves out pi's built-ins",
		file: "src/mcp.ts",
		find: "return new Set([...PI_BUILTIN_TOOL_NAMES, ...names]);",
		replace: "return new Set(names);",
		commands: [{ argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=named as a pi built-in", TEST], files: [TEST] }],
	},
];
