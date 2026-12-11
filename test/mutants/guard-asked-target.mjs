// A repeated control-plane call is already asked about; its reason still names what it would change.
const guard = {
	argv: [
		process.execPath, "--import", "./src/register-pi.mjs", "--test",
		"--test-name-pattern=the yes binds to the rules", "test/guard.test.ts",
	],
	files: ["test/guard.test.ts"],
};
const at = (id, title, find, replace) => ({ id, title, file: "src/guard.ts", find, replace, commands: [guard] });

export default [
	at("01", "the target is resolved for the verdict only",
		"\t\tcall = withTarget(call, deps, conversation);\n\t\tverdict = await verdictOf(call, seat, deps, window, conversation);",
		"\t\tverdict = await verdictOf(withTarget(call, deps, conversation), seat, deps, window, conversation);"),
	at("02", "the target is never resolved",
		"\tconst target = deps.controlTarget(call.toolName, call.input, call.cwd);\n\treturn target === undefined ? call : { ...call, target };",
		"\treturn call;"),
];
