// Failures stay in job status. Only pending decisions notify the person.
const page = (pattern) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, "test/web-page.test.ts"],
	files: ["test/web-page.test.ts"],
});

export default [
	{
		id: "01", title: "a failure creates a Needs you section", file: "src/web/page.js",
		find: 'if (decisions.length || waitingProposals.length) group("Needs you");',
		replace: 'if (decisions.length || waitingProposals.length || a.failing?.length) group("Needs you");',
		commands: [page("^a failing loop stays visible")],
	},
	{
		id: "02", title: "a repeated failure sends a notification", file: "src/web/page.js",
		find: "if (!att) return [];", replace: 'if (!att) return []; if (att.failing?.length) return [{ key: "failure", text: "Failure" }];',
		commands: [page("^notifications fire only for new decisions")],
	},
];
