const page = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=\\[(home|phone-home|desk-chat|paused-note)\\]", "test/web-page.test.ts"],
	files: ["test/web-page.test.ts"],
};

export default [
	{
		id: "01", title: "the page goes home by itself when the inbox has something new", file: "src/web/page.js",
		find: "  $(\"railList\").title = label;",
		replace: "  $(\"railList\").title = label;\n  if (attention) showPane(\"inbox\");",
		commands: [page],
	},
];
