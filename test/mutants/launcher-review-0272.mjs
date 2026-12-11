// Defects the 0.27.2 release review found in the launcher code. Each mutant puts one back.
const cli = {
	argv: [
		process.execPath, "--import", "./src/register-pi.mjs", "--test",
		"--test-name-pattern=the launcher goes to the first|a sh-only Windows launcher|install-launcher asks about the directory|pi-loops.exe alone",
		"test/cli.test.ts",
	],
	files: ["test/cli.test.ts"],
};
const at = (id, title, find, replace) => ({ id, title, file: "src/cli.ts", find, replace, commands: [cli] });

export default [
	at("01", "a folder named pi marks pi's directory",
		"[\"pi.cmd\", \"pi.exe\", \"pi\"].some((name) => pathIsFile(path.join(p, name)))",
		"[\"pi.cmd\", \"pi.exe\", \"pi\"].some((name) => fs.existsSync(path.join(p, name)))"),
	at("02", "a pi-loops.exe later on PATH is shadowed",
		"} else if (FOREIGN_COMMAND_EXTENSIONS.some((ext) => pathIsFile(path.join(p, `pi-loops${ext}`)))) occupied ??= p;",
		"}"),
	at("03", "the slash command asks before a refusal",
		"\tif (there === \"foreign\" || there === \"other\") return installLauncher(target, out);\n", ""),
	at("04", "a half launcher's refresh reads the missing file",
		"(states.find((piece) => piece.state === \"stale\") ?? first).file", "first.file"),
	at("05", "a pi-loops.exe does not make its directory somebody else's",
		"return command ? { file: command, state: \"foreign\" } : { file: first.file, state: \"absent\" };",
		"return { file: first.file, state: \"absent\" };"),
	at("06", "the write goes beside a pi-loops.exe",
		"return platform !== \"win32\" || !FOREIGN_COMMAND_EXTENSIONS.some(", "return true || !FOREIGN_COMMAND_EXTENSIONS.some("),
	at("07", "uninstall refuses over somebody's pi-loops.exe alone",
		"return state === \"absent\" || (state === \"foreign\" && FOREIGN_COMMAND_EXTENSIONS.includes(path.extname(file).toLowerCase()));",
		"return state === \"absent\";"),
];
