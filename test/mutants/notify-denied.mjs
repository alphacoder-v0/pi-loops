// The blocked switch says the way back. The mutant drops it to the bare fact again.
export default [{
	id: "01",
	title: "blocked is a dead end again",
	file: "src/web/page.js",
	find: '    b.textContent = "Notifications are blocked for this site — allow them in the browser\'s site settings";',
	replace: '    b.textContent = "Notifications are blocked for this site";',
	commands: [{
		argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=blocked notification switch", "test/web-page.test.ts"],
		files: ["test/web-page.test.ts"],
	}],
}];
