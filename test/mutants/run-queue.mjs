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
		find: 'if (view.queueOverlaps && context.mineKind === "loop" && row.run) return false;',
		replace: "",
	},
	{
		id: "07", title: "an open window retains its old queue limit", file: "src/pi-loops.ts",
		commands: [{
			argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test",
				"--test-name-pattern=window opened before a lower queue limit", "test/goal.test.ts"],
			files: ["test/goal.test.ts"],
		}],
		find: "new SubagentSlots(() => loadConfig(dir).maxActiveRuns, {",
		replace: "new SubagentSlots(() => config.maxActiveRuns, {",
	},
	{
		id: "08", title: "a producer reads the limit before taking the lock", file: "src/slots.ts", commands,
		find: "queue.claim(item.id, owner, this.getLimit)",
		replace: "queue.claim(item.id, owner, this.limit)",
	},
	{
		id: "09", title: "a click adds another run behind a scheduled check", file: "src/requests.ts",
		commands: [{
			argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test",
				"--test-name-pattern=Run twice joins", "test/loop-end.test.ts"],
			files: ["test/loop-end.test.ts"],
		}],
		find: "row.source === input.collapse_key || ",
		replace: "",
	},
	{
		id: "10", title: "the window treats a model error as success", file: "src/window-executor.ts",
		commands: [{
			argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test",
				"--test-name-pattern=a delivered window run", "test/extension.test.ts"],
			files: ["test/extension.test.ts"],
		}],
		find: 'else if (stopReason === "error") permit.fail("The model returned an error.");',
		replace: "",
	},
];
