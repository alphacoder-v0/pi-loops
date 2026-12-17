// The empty inbox says what the inbox is for. The mutant drops the line.
export default [{
	id: "01",
	title: "the inbox's mental-model line is gone",
	file: "src/web/page.js",
	find: 'slot.append(textEl("div", "im", "When your loops find something or need you, it lands here."));',
	replace: "",
	commands: [{
		argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=at home the starters", "test/web-page.test.ts"],
		files: ["test/web-page.test.ts"],
	}],
}];
