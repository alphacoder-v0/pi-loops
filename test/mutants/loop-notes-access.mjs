const test = (name, pattern) => {
	const file = `test/${name}.test.ts`;
	return {
		argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=" + pattern, file],
		files: [file],
	};
};
const guard = test("guard", "notes-read");
const prompt = test("protocol", "the prompt carries the notes directory");
const change = (id, title, find, replace, file = "danger", check = guard) => ({
	id, title, file: `src/${file}.ts`, find, replace, commands: [check],
});

export default [
	change("01", "ask about every read", 'call.toolName === "bash" ? job : undefined', "undefined", "guard"),
	change("02", "give the same access to a different shell",
		'call.toolName === "bash" ? job : undefined', "job", "guard"),
	change("03", "ignore the real directory", "!insideOwnNotes(realpathish(file), root, job)", "false"),
	change("04", "read a glob through a link", ".every((entry) => entry.isFile())", ".every(() => true)"),
	change("05", "let one lookup hide other private paths",
		"rest === command || reachesLoopsDir(pathText(rest), loopsDir, home || undefined, platform)",
		"rest === command"),
	change("06", "let a gate use the exception", 'context === "tool-call" ? ownJob : undefined', "ownJob"),
	change("07", "allow a link to change a later lookup", "INDIRECT_NOTES.test(command)", "false"),
	change("08", "always suggest opening a listed file",
		"noteFileInstructions(dir, files.length > 0, meta?.tools)",
		"noteFileInstructions(dir, true, meta?.tools)", "protocol", prompt),
	change("09", "recommend unavailable tools", "tools: job.tools ?? job.builtinTools,", "",
		"loop-run", test("loop-run", "notes-tools")),
	change("10", "only accept the original two programs", "if (INDIRECT_NOTES.test(command)",
		"if (!/^(ls|cat) /.test(command) || INDIRECT_NOTES.test(command)"),
];
