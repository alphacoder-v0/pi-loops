// A yes from the page rings the automation queue: the run starts now, not on the next tick.
const page = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=a yes from the page queues one answer row", "test/page-server.test.ts"],
	files: ["test/page-server.test.ts"],
};

export default [
	{
		id: "01", title: "the yes does not ring the queue", file: "src/page-server.ts",
		find: "\t\topts.wakeAutomation?.();\n", replace: "",
		commands: [page],
	},
];
