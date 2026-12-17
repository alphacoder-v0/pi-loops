// A select's choices are rows, not a native select. The mutant brings the overflow back.
export default [{
	id: "01",
	title: "the choices are a native select again",
	file: "src/web/page.js",
	find: "    const input = { value: str((req.options || [])[0] ?? \"\") };",
	replace: "    const input = document.createElement(\"select\");\n    for (const o of req.options || []) input.append(new Option(o, o));\n    field.append(input);\n    return input;\n    const dead = { value: str((req.options || [])[0] ?? \"\") };",
	commands: [{
		argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=a select's choices", "test/web-page.test.ts"],
		files: ["test/web-page.test.ts"],
	}],
}];
