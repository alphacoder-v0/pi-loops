const file = "src/run-queue.ts";
const tests = "test/run-queue.test.ts";
const commands = [{ argv: [process.execPath, "--test", tests], files: [tests] }];

export default [
	{
		id: "01", title: "a producer can claim ahead of the first waiter", file, commands,
		find: "if (wait) return undefined;",
		replace: "if (false) return undefined;",
	},
	{
		id: "02", title: "a retry recreates an item cancelled by a person", file, commands,
		find: 'if (exact?.state === "cancelled") return copy(exact);',
		replace: "",
	},
	{
		id: "03", title: "another process recovers a late heartbeat from a live owner", file, commands,
		find: "if (this.ownerAlive(item)) continue;",
		replace: "",
	},
	{
		id: "04", title: "the last available place can be taken twice", file, commands,
		find: '.filter((item) => item.state === "running").length >= checkedLimit(limit)',
		replace: '.filter((item) => item.state === "running").length > checkedLimit(limit)',
	},
];
