// An empty ask message draws no body box. The mutant brings the empty frame back.
export default [{
	id: "01",
	title: "the empty body box renders again",
	file: "src/web/page.js",
	find: "  body.hidden = !subject.trim();",
	replace: "  body.hidden = false;",
	commands: [{
		argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=no empty body box", "test/web-page.test.ts"],
		files: ["test/web-page.test.ts"],
	}],
}];
