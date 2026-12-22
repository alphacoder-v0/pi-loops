// A yes from a terminal rings the host's automation queue: the run starts now, not on the next tick.
const channel = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=a watcher can see what the host", "test/host-channel.test.ts"],
	files: ["test/host-channel.test.ts"],
};
const ring = {
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=ring", "test/host-channel.test.ts"],
	files: ["test/host-channel.test.ts"],
};

export default [
	{
		id: "01", title: "the answer note is not parsed", file: "src/host-control-channel.ts",
		find: '\tif (note === "answer") return { kind: "answer" };\n', replace: "",
		commands: [ring],
	},
	{
		id: "02", title: "the answer note rings the session path instead of waking", file: "src/host-control-channel.ts",
		find: "\t\t\t\t\tif (note.kind === \"answer\") handlers.wake();\n\t\t\t\t\telse handlers.ring(note.sessionId);", replace: "\t\t\t\t\tif (note.kind !== \"answer\") handlers.ring(note.sessionId);",
		commands: [ring],
	},
];
