// The receipt says where a finding goes. The mutant drops the line.
export default [{
	id: "01",
	title: "the receipt never mentions the inbox again",
	file: "src/pi-loops.ts",
	find: "\t\tlines.push(`  when a loop finds something or needs you, it lands in your inbox`, \"\");",
	replace: "",
	commands: [{
		argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=receipt leads with the job", "test/extension.test.ts"],
		files: ["test/extension.test.ts"],
	}],
}];
