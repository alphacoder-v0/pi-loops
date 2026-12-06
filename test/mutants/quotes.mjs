// The mutants of the one reading of shell quotes the dangerous-command policy shares
// (src/danger.ts `readQuotes`). Run them with `node scripts/mutate.mjs quotes`; the format is in
// scripts/mutate.mjs.
const TEST = "test/danger.test.ts";
const all = { argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", TEST], files: [TEST] };

export default [
	{
		id: "01",
		title: "`$$` opens a `$'…'` quote",
		file: "src/danger.ts",
		find: 'if (c === "\\\\" || (c === "$" && s[i + 1] === "$")) {',
		replace: 'if (c === "\\\\") {',
		commands: [all],
	},
	{
		id: "02",
		title: "a backslash escapes inside '…'",
		file: "src/danger.ts",
		find: "const escapes = q === '\"' || ansi;",
		replace: "const escapes = true;",
		commands: [all],
	},
	{
		id: "03",
		title: "a quote left open is not said",
		file: "src/danger.ts",
		find: "if (j >= s.length) return { out: out + s.slice(i), open: true };",
		replace: "if (j >= s.length) return { out: out + s.slice(i), open: false };",
		commands: [all],
	},
	{
		id: "04",
		title: "a quoted phrase is never blanked",
		file: "src/danger.ts",
		find: "? BLANKED : head + body + q)).out;",
		replace: "? head + body + q : head + body + q)).out;",
		commands: [all],
	},
	{
		id: "05",
		title: "shell-dependent quoting is described as an open quote",
		file: "src/danger.ts",
		find: 'export const UNREADABLE = "the command\'s quoting is ambiguous, so it cannot be read safely";',
		replace: 'export const UNREADABLE = "a quote is left open, so the command cannot be read";',
		commands: [all],
	},
];
