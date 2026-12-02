// Mutations of the conversation header menu. Run them with `node scripts/mutate.mjs header-menu`.
const TEST = "test/web-page.test.ts";
const named = (pattern) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", `--test-name-pattern=${pattern}`, TEST],
	files: [TEST],
});

export default [
	{
		id: "01",
		title: "the menu takes only what the header leaves out",
		file: "src/web/page.js",
		find: "...ids].map($).filter(offHeader);",
		replace: "...ids].map($);",
		commands: [named("^\\[header\\] on a desk ⋯ holds only")],
	},
	{
		id: "02",
		title: "the cost stays in the header while it shows there",
		file: "src/web/page.js",
		find: "if (offHeader($(\"cost\"))) body.append($(\"cost\"));",
		replace: "body.append($(\"cost\"));",
		commands: [named("^\\[header\\] on a desk ⋯ holds only")],
	},
	{
		id: "03",
		title: "dropdown anchors below its button",
		file: "src/web/page.js",
		find: "(r.bottom + 4) + \"px\"",
		replace: "(r.top + 4) + \"px\"",
		commands: [named("^\\[header\\] on a desk the dropdown hangs")],
	},
	{
		id: "04",
		title: "title takes the remaining header width",
		file: "src/web/page.css",
		find: "header>b{flex:1 1 4.5em",
		replace: "header>b{flex:0 1 auto",
		commands: [named("^\\[header\\] one row:")],
	},
	{
		id: "05",
		title: "the browser's settings are behind ⋯ on a desk",
		file: "src/web/page.css",
		find: ".grow>#actions>:is(#theme,#notifyMe,#adddev){display:none}",
		replace: ".grow>#actions>:is(#theme,#notifyMe,#adddev){display:inline-block}",
		commands: [named("^\\[header\\] one row:")],
	},
	{
		id: "06",
		title: "closing the menu restores its controls",
		file: "src/web/page.js",
		find: "if (e.newState !== \"closed\") return;",
		replace: "if (true) return;",
		commands: [named("^\\[header\\] on a desk ⋯ holds only")],
	},
	{
		id: "07",
		title: "opening the menu moves keyboard focus into it",
		file: "src/web/page.js",
		find: "[...$(\"menuBody\").querySelectorAll(\".mgrp > *\")].find((control) => (control.tagName === \"BUTTON\" || control.tagName === \"SELECT\") && !control.hidden)?.focus();",
		replace: "void 0;",
		commands: [named("^\\[header\\] the menu is a popover")],
	},
	{
		id: "08",
		title: "title tooltip includes the conversation title",
		file: "src/web/page.js",
		find: "title ? title + \"\\n\" + SESSION : SESSION",
		replace: "SESSION",
		commands: [named("^\\[header\\] the title's tooltip")],
	},
];
