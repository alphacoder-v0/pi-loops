// The goalbar's continuation count carries its budget, as the terminal's 2/8 does. Two mutants.
export default [
	{
		id: "01",
		title: "the count loses its budget in the bar",
		file: "src/web/page.js",
		find: 'return "pursuing (" + iterations + "/" + budget + ")" + goalTail(reason);',
		replace: 'return "pursuing (" + iterations + ")" + goalTail(reason);',
		commands: [{
			argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=an active goal says its state", "test/web-page.test.ts"],
			files: ["test/web-page.test.ts"],
		}],
	},
	{
		id: "02",
		title: "the projection drops the budget",
		file: "src/page-children.ts",
		find: "maxContinuations: MAX_CONTINUATIONS, ",
		replace: "",
		commands: [{
			argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=a cleared goal leaves no goal", "test/web.test.ts"],
			files: ["test/web.test.ts"],
		}],
	},
];
