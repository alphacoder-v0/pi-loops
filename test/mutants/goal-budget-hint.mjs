// The budget-limited goal carries its way back. The mutants drop it from the bar or double it in the row.
export default [{
	id: "01",
	title: "the bar drops the resume hint again",
	file: "src/web/page.js",
	find: " + goalResumeHint(reason);\n  return undefined;",
	replace: ";\n  return undefined;",
	commands: [{
		argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=goal", "test/web-page.test.ts"],
		files: ["test/web-page.test.ts"],
	}],
}, {
	id: "02",
	title: "the row doubles the instruction again",
	file: "src/goal.ts",
	find: "${/\\/goal resume/.test(said) ? \"\" : \" — /goal resume to continue\"}",
	replace: "${\" — /goal resume to continue\"}",
	commands: [{
		argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "test/goal.test.ts"],
		files: ["test/goal.test.ts"],
	}],
}];
