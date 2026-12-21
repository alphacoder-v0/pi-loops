// The watch card's step words are honest: one word for */1, and no words for a step that does not divide the hour.
const watchPlan = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=scheduleWords", "test/watch-plan.test.ts"],
	files: ["test/watch-plan.test.ts"],
};

export default [
	{
		id: "01", title: "the minute step is not one word", file: "src/watch-plan.ts",
		find: "		if (n === 1) return \"every minute\";", replace: "		if (false) return \"every minute\";",
		commands: [watchPlan],
	},
	{
		id: "02", title: "a step that does not divide the hour still gets words", file: "src/watch-plan.ts",
		find: "		if (60 % n === 0) return `every ${n} minutes`;\n		return undefined;", replace: "		return `every ${n} minutes`;",
		commands: [watchPlan],
	},
	{
		id: "03", title: "a dividing step gets no words", file: "src/watch-plan.ts",
		find: "		if (60 % n === 0) return `every ${n} minutes`;", replace: "		if (false) return `every ${n} minutes`;",
		commands: [watchPlan],
	},
];
