// The shell's recipe add points pi at the ref pi can resolve. Each mutant undoes one part of that pointing.
const cli = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=pi-loops recipe", "test/cli.test.ts"],
	files: ["test/cli.test.ts"],
};

export default [
	{
		id: "01", title: "the ref is the bare name again", file: "src/cli.ts",
		find: "	const refShown = isRecipeName(resolved.source) ? resolved.source : projectRel(cwd, resolved.dir);", replace: "	const refShown = m.name;",
		commands: [cli],
	},
	{
		id: "02", title: "a directory inside the project is not relative", file: "src/cli.ts",
		find: "	if (!rel.startsWith(\"..\") && !path.isAbsolute(rel)) return `./${rel}`;", replace: "	if (false) return `./${rel}`;",
		commands: [cli],
	},
];
