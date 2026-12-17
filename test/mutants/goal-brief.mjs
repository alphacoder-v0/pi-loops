// A goal's continuation is folded as a recipe's hand-over is. The detection has two paths (row id
// and trigger line) that cover for each other, so the mutant is the whole undo: a goal no longer folds.
export default [{
	id: "01",
	title: "a goal's continuation is shown whole again",
	file: "src/web/page.js",
	find: "const brief = /^(recipe|goal)-/.test(str(message.details?.piLoopsRow?.id)) || /^\\[Trigger (recipe|goal)-/.test(text);",
	replace: "const brief = /^recipe-/.test(str(message.details?.piLoopsRow?.id)) || /^\\[Trigger recipe-/.test(text);",
	commands: [{
		argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=goal-brief", "test/web-page.test.ts"],
		files: ["test/web-page.test.ts"],
	}],
}];
