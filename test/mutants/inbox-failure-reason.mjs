// The screened reason on a failing Inbox row. Run with `node scripts/mutate.mjs inbox-failure-reason`.
const serverTest = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=^a loop that counts as failing", "test/page-server.test.ts"],
	files: ["test/page-server.test.ts"],
};
const pageTest = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=^a loop the server calls failing", "test/web-page.test.ts"],
	files: ["test/web-page.test.ts"],
};

export default [
	{
		id: "01", title: "a failing Inbox reason exposes unscreened text", file: "src/page-server.ts",
		find: "fitChars(cardText(error).trim(), 160)", replace: "error",
		commands: [serverTest],
	},
	{
		id: "02", title: "a failing Inbox card omits its reason", file: "src/web/page.js",
		find: 'if (reason) card.append(textEl("p", "ib", reason));', replace: '',
		commands: [pageTest],
	},
];
