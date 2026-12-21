// The line under the first-run starters spans the cards' row. The mutant puts it back in one column.
const page = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=\\[starter-note\\]", "test/web-page.test.ts"],
	files: ["test/web-page.test.ts"],
};

export default [
	{
		id: "01", title: "the note does not span the columns", file: "src/web/page.css",
		find: "#firstRun #startersSlot>.im{grid-column:1/-1}", replace: "#firstRun #startersSlot>.im{grid-column:auto}",
		commands: [page],
	},
];
