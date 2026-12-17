// Describe your own… stays before the starter cards in the first run. The mutant undoes that order.
export default [{
	id: "01",
	title: "the cards go before Describe your own… again",
	file: "src/web/page.js",
	find: 'if (!first.hidden && slot.parentElement !== first) first.append(slot);',
	replace: 'if (!first.hidden && slot.parentElement !== first) first.insertBefore(slot, $("firstRunWatch"));',
	commands: [{
		argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", "--test-name-pattern=\\[first run\\]", "test/web-page.test.ts"],
		files: ["test/web-page.test.ts"],
	}],
}];
