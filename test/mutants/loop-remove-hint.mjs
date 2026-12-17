// A loop card's body says where deleting it lives. The mutant undoes that signpost.
export default [{
	id: "01",
	title: "no command is named in the body",
	file: "src/web/page.js",
	find: '\'<div class="m">Delete it from your terminal: /cron remove \' + safeText(str(j.name || j.id)) + "</div>";',
	replace: '"";',
	commands: [{
		argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=where deleting it lives", "test/web-page.test.ts"],
		files: ["test/web-page.test.ts"],
	}],
}];
