// A one-second poll reads "every second" on the watch card, not "every 1 seconds".
const proposal = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=gate", "test/proposal.test.ts"],
	files: ["test/proposal.test.ts"],
};

export default [
	{
		id: "01", title: "the singular is not special", file: "src/watch-plan.ts",
		find: ' secs === 1 ? "every second" :', replace: "",
		commands: [proposal],
	},
];
