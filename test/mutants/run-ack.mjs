// A Run click is acknowledged in its row. The mutants drop the note or the redraw.
export default [{
	id: "01",
	title: "the click is fire-and-forget again",
	file: "src/web/page.js",
	find: "stateNote.set(b.dataset.run, r.success ? \"Running…\" : \"Could not do that: \" + str(r.error || \"no answer\"));",
	replace: "",
	commands: [{
		argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=a Run click is acknowledged", "test/web-page.test.ts"],
		files: ["test/web-page.test.ts"],
	}],
}, {
	id: "02",
	title: "no redraw after the answer",
	file: "src/web/page.js",
	find: "    stateNote.set(b.dataset.run, r.success ? \"Running…\" : \"Could not do that: \" + str(r.error || \"no answer\"));\n    refresh().catch(() => {});",
	replace: "    stateNote.set(b.dataset.run, r.success ? \"Running…\" : \"Could not do that: \" + str(r.error || \"no answer\"));",
	commands: [{
		argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=a Run click is acknowledged", "test/web-page.test.ts"],
		files: ["test/web-page.test.ts"],
	}],
}];
