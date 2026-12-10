// #483: a starter's cost chip reads at 4.5:1 or more in every theme. Each mutant lowers the chip's
// contrast in one theme, or by one route the test resolves (an alias, the card's paper).
const page = {
	argv: [
		process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=\\[chip-contrast\\]",
		"test/web-page.test.ts",
	],
	files: ["test/web-page.test.ts"],
};

export default [
	{
		id: "01", title: "the chip goes back to --dim", file: "src/web/page.css",
		find: ".icard .chip{flex:none;font-size:var(--fs-xs);color:var(--btn-ink);",
		replace: ".icard .chip{flex:none;font-size:var(--fs-xs);color:var(--dim);",
		commands: [page],
	},
	{
		id: "02", title: "the chip uses --faint, an alias of --dim", file: "src/web/page.css",
		find: ".icard .chip{flex:none;font-size:var(--fs-xs);color:var(--btn-ink);",
		replace: ".icard .chip{flex:none;font-size:var(--fs-xs);color:var(--faint);",
		commands: [page],
	},
	{
		id: "03", title: "dark by the system has a faint --btn-ink", file: "src/web/page.css",
		find: "--shadow:rgb(0 0 0 / .25);\n}}", replace: "--shadow:rgb(0 0 0 / .25);--btn-ink:#98989f;\n}}",
		commands: [page],
	},
	{
		id: "04", title: "dark by choice has a faint --btn-ink", file: "src/web/page.css",
		find: "--shadow:rgb(0 0 0 / .25);\n}\n/* The names",
		replace: "--shadow:rgb(0 0 0 / .25);--btn-ink:#98989f;\n}\n/* The names",
		commands: [page],
	},
	{
		id: "05", title: "light has a faint --btn-ink", file: "src/web/page.css",
		find: "--fg:#111111;--dim:#636366;--btn-ink:#3c3c43;", replace: "--fg:#111111;--dim:#636366;--btn-ink:#aeaeb2;",
		commands: [page],
	},
	{
		id: "06", title: "the chip's fill is opaque grey", file: "src/web/page.css",
		find: "color:var(--btn-ink);background:var(--hover);border-radius:999px;padding:1px 8px}",
		replace: "color:var(--btn-ink);background:var(--field-line);border-radius:999px;padding:1px 8px}",
		commands: [page],
	},
];
