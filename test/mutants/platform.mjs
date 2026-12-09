// Each change below breaks one thing src/platform.ts or its callers promise; a named test must fail.
const named = (test, pattern) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, test],
	files: [test],
});
const platform = (pattern) => named("test/platform.test.ts", pattern);

export default [
	{
		id: "01", title: "a hook runs in sh", file: "src/hooks.ts",
		find: "const how = await shellSpawn(h.command!, env);",
		replace: "const how = { file: \"sh\", args: [\"-c\", h.command!], env };",
		commands: [named("test/hooks.test.ts", "a command hook runs in the shell pi's bash tool uses")],
	},
	{
		id: "02", title: "a gate runs in sh", file: "src/gate.ts",
		find: "how = await shellSpawn(command);",
		replace: "how = { file: \"sh\", args: [\"-c\", command], env: process.env };",
		commands: [named("test/gate.test.ts", "\\[gate-shell\\]")],
	},
	{
		id: "03", title: "a gate may hold bash-only syntax", file: "src/gate.ts",
		find: "if (bashOnly) return", replace: "if (bashOnly && false) return",
		commands: [named("test/gate.test.ts", "\\[gate-bash-only\\]")],
	},
	{
		id: "04", title: "a brace expansion is not seen", file: "src/danger.ts",
		find: "(c === \",\" || (c === ", replace: "((c === ",
		commands: [named("test/gate.test.ts", "\\[gate-bash-only\\]")],
	},
	{
		id: "05", title: "the command does not reach Git Bash in the environment", file: "src/platform.ts",
		find: "const child = spawn(how.file, how.args, { cwd, env: how.env,", replace: "const child = spawn(how.file, how.args, { cwd, env: process.env,",
		commands: [platform("spawnShell runs the whole command")],
	},
	{
		id: "06", title: "a project's settings choose the shell", file: "src/platform.ts",
		find: "getShellConfig(globalShellPath())", replace: "getShellConfig(globalShellPath(path.join(process.cwd(), \".pi\")))",
		commands: [platform("a project's settings cannot choose the shell")],
	},
	{
		id: "07", title: "a setup script runs in sh", file: "src/platform.ts",
		find: "const child = spawn(shell, [script],", replace: "const child = spawn(\"sh\", [script],",
		commands: [platform("a setup script runs in bash")],
	},
	{
		id: "08", title: "a setup timeout leaves what it started", file: "src/platform.ts",
		find: "\t\t\tendTree(child);\n\t\t\tfinish(1, `timed out", replace: "\t\t\tchild.kill(\"SIGKILL\");\n\t\t\tfinish(1, `timed out",
		commands: [platform("a setup script that runs past its time ends")],
	},
	{
		id: "09", title: "a setup that ends ends its service", file: "src/platform.ts",
		find: "\t\t\tclearTimeout(timer);\n\t\t\tresolve(", replace: "\t\t\tclearTimeout(timer);\n\t\t\tendTree(child);\n\t\t\tresolve(",
		commands: [platform("a setup script that ends by itself leaves a service")],
	},
	{
		id: "10", title: "a split character is broken", file: "src/platform.ts",
		find: "\t\t\tchild[name].setEncoding(\"utf8\");\n", replace: "",
		commands: [platform("a setup script's output keeps a character")],
	},
	{
		id: "12", title: "a tool call with bash-only syntax runs unasked", file: "src/danger.ts",
		find: "return bashOnly ? bashOnlyReason(bashOnly) : undefined;", replace: "return undefined;",
		commands: [named("test/danger.test.ts", "\\[policy-bash-only\\]")],
	},
	{
		id: "13", title: "a line continuation splits a bash-only form", file: "src/danger.ts",
		find: "const joined = command.replace(/(?<!\\\\)((?:\\\\\\\\)*)\\\\\\r?\\n/g, \"$1\");", replace: "const joined = command;",
		commands: [named("test/danger.test.ts", "\\[policy-bash-only\\]")],
	},
	{
		id: "14", title: "a command substitution in double quotes hides a bash-only form", file: "src/danger.ts",
		find: "const read = /`|\\$\\(/.test(joined) ? joined : out;", replace: "const read = out;",
		commands: [named("test/danger.test.ts", "\\[policy-bash-only\\]")],
	},
	{
		id: "15", title: "a command substitution inside a brace expansion hides it", file: "src/danger.ts",
		find: "else if (c === \"(\") parens++;", replace: "else if (c === \"\\u0000\") parens++;",
		commands: [named("test/danger.test.ts", "\\[policy-bash-only\\]")],
	},
	{
		id: "16", title: "plain text outside a tool call reads as bash-only syntax", file: "src/danger.ts",
		find: "const bashOnly = context === \"tool-call\" ? bashOnlySyntax(command) : undefined;", replace: "const bashOnly = bashOnlySyntax(command);",
		commands: [named("test/danger.test.ts", "\\[policy-bash-only\\]")],
	},
	{
		id: "17", title: "a $'…' inside a command substitution is not seen", file: "src/danger.ts",
		find: "if (ansi || /(?<!\\$)\\$'/.test(read)) return", replace: "if (ansi) return",
		commands: [named("test/danger.test.ts", "\\[policy-bash-only\\]")],
	},
	{
		id: "18", title: "a bash-only tool call is refused, not asked", file: "src/guard.ts",
		find: "if (reason === UNREADABLE || reason === REWRITTEN) return", replace: "if (reason === UNREADABLE || reason === REWRITTEN || reason?.startsWith(\"the command holds\")) return",
		commands: [named("test/guard.test.ts", "\\[policy-bash-only\\]")],
	},
	{
		id: "19", title: "an escaped backslash before a line break joins the lines", file: "src/danger.ts",
		find: "const joined = command.replace(/(?<!\\\\)((?:\\\\\\\\)*)\\\\\\r?\\n/g, \"$1\");", replace: "const joined = command.replace(/\\\\\\r?\\n/g, \"\");",
		commands: [named("test/danger.test.ts", "\\[policy-bash-only\\]")],
	},
	{
		id: "20", title: "a word of braces too long to read is not a brace expansion", file: "src/danger.ts",
		find: "if (j - i > BRACE_SCAN_MAX) return true;", replace: "if (j - i > BRACE_SCAN_MAX) return false;",
		commands: [named("test/danger.test.ts", "\\[policy-bash-only\\]")],
	},
	{
		id: "21", title: "a quoted part with a blank hides a brace expansion", file: "src/danger.ts",
		find: "else if (c === \"'\" || c === '\"') {", replace: "else if (false) {",
		commands: [named("test/danger.test.ts", "\\[policy-bash-only\\]"), named("test/gate.test.ts", "\\[gate-bash-only\\]")],
	},
	{
		id: "11", title: "Windows kills an ended child's pid", file: "src/platform.ts",
		find: "else if (child.exitCode === null && child.signalCode === null) taskkill(child.pid);", replace: "else taskkill(child.pid);",
		commands: [platform("on Windows endTree runs taskkill")],
	},
];
