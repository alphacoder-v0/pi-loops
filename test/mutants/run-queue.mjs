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
		find: "active.length >= checkedLimit(limit)",
		replace: "active.length > checkedLimit(limit)",
	},
	{
		id: "05", title: "a repeat takes a free place while its job is active", file, commands,
		find: "(!item.jobId || !runningJobs.has(item.jobId)) &&",
		replace: "",
	},
	{
		id: "06", title: "the clock spends a follow-up on the running loop", file: "src/clock.ts",
		commands: [{
			argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "test/loop-end.test.ts"],
			files: ["test/loop-end.test.ts"],
		}],
		find: 'if (view.queueOverlaps && context.mineKind === "loop" && (row.run || manual)) return false;',
		replace: "",
	},
];
