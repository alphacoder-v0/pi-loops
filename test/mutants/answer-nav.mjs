// The Answer row's navigation: each of the two halfs of the fix is attacked in turn.
const page = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=\\[answer-nav\\]", "test/web-page.test.ts"],
	files: ["test/web-page.test.ts"],
};

export default [
	{
		id: "01", title: "the click does not ask again", file: "src/web/page.js",
		find: "    if (!retried) refreshWatch().then(() => showProposal(key, true)).catch(() => {});", replace: "",
		commands: [page],
	},
];
