// The mutants of src/mcp.ts, the shared MCP credential resolver. Each one is killed by the test
// of test/mcp-token.test.ts that its command names. Run them with `node scripts/mutate.mjs mcp-token`;
// the format is in scripts/mutate.mjs.
const SRC = "src/mcp.ts";
const TEST = "test/mcp-token.test.ts";
/** One test of test/mcp-token.test.ts, picked by a regular expression on its name. */
const named = (pattern) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, TEST],
	files: [TEST],
});

export default [
	{
		id: "01",
		title: "a project's mcp.toml may read pi's credential store",
		file: SRC,
		find: 'const token = (this.config.source === "user" ? this.hooks.resolveToken?.(ref) : undefined) ?? mcpTokenFromEnv(ref);',
		replace: 'const token = this.hooks.resolveToken?.(ref) ?? mcpTokenFromEnv(ref);',
		commands: [named("^a project's mcp.toml cannot name")],
	},
	{
		id: "02",
		title: "the env fallback reads any variable",
		file: SRC,
		find: "return ref.startsWith(MCP_TOKEN_ENV_PREFIX) ? process.env[ref] : undefined;",
		replace: "return process.env[ref];",
		commands: [named("^the env fallback of the shared resolver")],
	},
];
