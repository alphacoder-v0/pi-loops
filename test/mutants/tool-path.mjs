// The mutants of `expandToolPath` (src/danger.ts): how a tool's `path` input is read before the
// dangerous-command policy resolves it, for the loops directory and for a git setup alike. Run them
// with `node scripts/mutate.mjs tool-path`; the format is in scripts/mutate.mjs.
const run = (...files) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", ...files],
	files,
});

export default [
	{
		id: "01",
		title: "a file:// URL this cannot read is let through instead of refused",
		file: "src/danger.ts",
		find: "\t\treturn fileURLToPath(p);\n\t} catch {\n\t\treturn undefined;\n\t}",
		replace: "\t\treturn fileURLToPath(p);\n\t} catch {\n\t\treturn p;\n\t}",
		commands: [run("test/danger.test.ts"), run("test/guard.test.ts")],
	},
	{
		id: "02",
		title: "a leading @ is kept, so @<loops dir> is not the loops directory",
		file: "src/danger.ts",
		find: '.replace(UNICODE_SPACES, " ").replace(/^@/, "");',
		replace: '.replace(UNICODE_SPACES, " ");',
		commands: [run("test/danger.test.ts"), run("test/guard.test.ts")],
	},
	{
		id: "03",
		title: "~/ is not taken as the home directory",
		file: "src/danger.ts",
		find: '\tif (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));\n',
		replace: "",
		commands: [run("test/danger.test.ts"), run("test/guard.test.ts")],
	},
	{
		id: "04",
		title: "Unicode spaces are not read as spaces",
		file: "src/danger.ts",
		find: 'given.replace(UNICODE_SPACES, " ").replace(',
		replace: "given.replace(",
		commands: [run("test/danger.test.ts"), run("test/guard.test.ts")],
	},
];
