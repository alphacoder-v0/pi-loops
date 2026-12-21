import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { piPackage } from "../src/pi-resolver.mjs";
import { type ExtensionHarness, loadExtension } from "./extension-harness.ts";

/**
 * pi drops an extension command that shares a name with one of its own built-ins ("conflicts with
 * built-in interactive command. Skipping in autocomplete."), and the built-in wins at the prompt —
 * so the command silently does nothing in the terminal while still working in modes that have no
 * built-ins, which is exactly how `/share` shipped and was verified. The list is not exported from
 * the package, so this reads it out of the installed build.
 */
function builtinCommandNames(): string[] {
	const file = path.join(piPackage(), "dist", "core", "slash-commands.js");
	const source = fs.readFileSync(file, "utf8");
	return [...source.matchAll(/name:\s*"([a-z][a-z0-9:-]*)"/g)].map((m) => m[1]);
}

test("the page server's list of our commands is the list the extension registers", { timeout: 30_000 }, async () => {
	const ext = await loadExtension();
	const ours = [...ext.commands.keys()].sort();
	await ext.stop();
	const { PI_LOOPS_COMMANDS } = await import("../src/page-server.ts");
	assert.deepEqual([...PI_LOOPS_COMMANDS].sort(), ours, "commandRefusal names a command of ours only when it is one");
});

test("no command of ours has the name of one of pi's own", { timeout: 30_000 }, async () => {
	const builtins = new Set(builtinCommandNames());
	assert.ok(builtins.size > 10, `read ${builtins.size} built-in names — the parser has probably gone stale`);
	// The names the extension registers with pi, as pi loads it (test/extension-harness.ts).
	const ext = await loadExtension();
	const ours = [...ext.commands.keys()];
	await ext.stop();
	assert.ok(ours.length > 5, `read ${ours.length} of our commands — the parser has probably gone stale`);
	const clashes = ours.filter((name) => builtins.has(name));
	assert.deepEqual(clashes, [], `these are shadowed by pi's own commands and will not run in the terminal: ${clashes.join(", ")}`);
});

/**
 * Which subcommands a command has is decided by its dispatcher — a `switch (sub)` or a dispatch
 * table; which ones a person is *told* about is three hand-maintained lists beside it — the menu
 * printed on a mistyped word, the text `<cmd> help` prints, and the completion popup. They
 * drifted: `/cron`'s menu was missing `set`, `clear`, `cost`, `gc` and `host`, `/cron help` never
 * mentioned `snapshot`, `/triggers` had lost `hooks` and `panel` from its menu and its completions
 * both, and `/inbox` had lost `list`. The tests below read the accepted spellings out of the
 * dispatcher and hold all three lists to them, so a spelling added later fails here until every
 * list that claims to describe it says so.
 */
const EXTENSION = fs.readFileSync(path.join(process.cwd(), "src", "pi-loops.ts"), "utf8");

/**
 * The subcommand spellings of the dispatcher whose default notice prints `unknown /<command> …`:
 * the `case "…"` labels of a `switch (sub)`, or the quoted keys of its dispatch table — either
 * shape is the dispatcher's own list of the words it accepts, so either is the list the menu,
 * the help text and the completions are held to.
 */
function dispatcherCases(command: string): string[] {
	const end = EXTENSION.indexOf(`unknown /${command} `);
	assert.ok(end > 0, `no \`unknown /${command}\` arm in src/pi-loops.ts — this test's parser has gone stale`);
	const start = EXTENSION.lastIndexOf("switch (sub) {", end);
	if (start > 0) {
		const cases = [...EXTENSION.slice(start, end).matchAll(/\bcase "([a-z-]*)":/g)].map((m) => m[1]);
		assert.ok(cases.length > 5, `read ${cases.length} /${command} subcommands — this test's parser has gone stale`);
		return cases;
	}
	const keys = [...EXTENSION.slice(Math.max(0, end - 4_000), end).matchAll(/"([a-z-]*)":\s*\w+,/g)].map((m) => m[1]);
	assert.ok(keys.length > 5, `read ${keys.length} /${command} subcommands — this test's parser has gone stale`);
	return keys;
}

/** The extension, loaded once for these tests: what it prints and offers is read from it running. */
let ext: ExtensionHarness;
before(async () => {
	ext = await loadExtension();
});
after(async () => {
	await ext.stop();
});

/** What `/<command> <args>` says, run in the loaded extension. */
async function said(command: string, args: string): Promise<string> {
	const from = ext.said.length;
	await ext.command(command, args);
	return ext.said.slice(from).map((s) => s.text).join("\n");
}

/** The menu a mistyped word prints: `unknown /<command> …` with its usage line. */
async function usageOf(command: string): Promise<string> {
	const text = await said(command, "zz-no-such-word");
	const line = text.split("\n").find((l) => l.includes("usage:") || l.includes(`/${command} [`));
	assert.ok(line, `/${command} zz-no-such-word printed no usage: ${text}`);
	return line.slice(line.indexOf(`/${command} [`));
}

/** The completions `/<command> ` offers with nothing typed yet. */
function completionsOf(command: string): string[] {
	const items = (ext.commands.get(command)?.getArgumentCompletions?.("") ?? []) as { value: string }[];
	return items.map((i) => i.value);
}

/** The names a `[a|b <id>|c]` menu offers: the first word of each alternative. */
function menuNames(usage: string): string[] {
	// To the *matching* bracket, so a menu that spells an argument (`add [--stateful] …`) is read
	// whole rather than cut off at the first `]` and reported as a disagreement it is not.
	const open = usage.indexOf("[");
	let depth = 0;
	let close = -1;
	for (let i = open; i >= 0 && i < usage.length; i++) {
		if (usage[i] === "[") depth++;
		else if (usage[i] === "]" && --depth === 0) {
			close = i;
			break;
		}
	}
	assert.ok(open >= 0 && close > open, `this usage line is not an [a|b|c] menu: ${usage}`);
	// A name assembled from pieces (`"sched" + "uler"`) is not a quoted case label, so it is not read here either.
	return [...new Set(usage.slice(open + 1, close).split("|").map((part) => part.trim().split(/\s/)[0]).filter((name) => !name.includes('"')))].filter(Boolean);
}

const COMMANDS = [
	{
		command: "cron",
		usage: "CRON_USAGE",
		help: "CRON_HELP",
		completionsAfter: "const cronCompletions",
		// Second spellings of the case they fall through to: deliberately in none of the three lists.
		// `host` is 0.22.8's spelling of /pi-loops status|start|stop: it still works, and a person never meets the word.
		// `status` stays because README.zh-CN.md tells people it is another name for the bare `/cron`.
		aliases: ["", "status", "host"],
		// The dispatcher's `case schedulerCommand:`, a name pi-loops.ts assembles from pieces, so no quoted label shows it.
		computedCases: ["scheduler"],
		// In the menu and the completions, but not written `/cron <sub>` in the help text — and why.
		helpSpellsDifferently: { list: "the first line of the help shows it as the bare `/cron`", help: "it is the text being read" },
		alsoCompleted: [],
	},
	{
		command: "inbox",
		usage: "INBOX_USAGE",
		help: "INBOX_HELP",
		completionsAfter: 'registerCommand("inbox"',
		aliases: ["", "--all"],
		helpSpellsDifferently: { list: "the first line of the help shows it as the bare `/inbox`", help: "it is the text being read" },
		// `--all` is a flag, not a subcommand — it may follow any of them, so it is worth completing.
		alsoCompleted: ["--all"],
	},
	{
		command: "recipe",
		usage: "RECIPE_USAGE",
		help: "RECIPE_HELP",
		completionsAfter: 'registerCommand("recipe"',
		aliases: [""],
		helpSpellsDifferently: { list: "the first line of the help shows it as the bare `/recipe`", help: "it is the text being read" },
		alsoCompleted: [],
	},
	{
		command: "triggers",
		usage: "TRIGGERS_USAGE",
		help: "TRIGGERS_HELP",
		completionsAfter: 'registerCommand("triggers"',
		aliases: [""],
		helpSpellsDifferently: { help: "it is the text being read" },
		alsoCompleted: [],
	},
];

for (const c of COMMANDS) {
	test(`every /${c.command} subcommand the dispatcher accepts is named in the menu, the help text and the completions`, { timeout: 30_000 }, async () => {
		const cases = [...dispatcherCases(c.command), ...(("computedCases" in c ? c.computedCases : []) as string[])];
		const stale = c.aliases.filter((a) => !cases.includes(a));
		assert.deepEqual(stale, [], `these are declared aliases of /${c.command} but no longer case labels: ${stale.join(", ")}`);
		const subs = cases.filter((sub) => !c.aliases.includes(sub)).sort();

		assert.deepEqual(menuNames(await usageOf(c.command)).sort(), subs, `${c.usage} and the /${c.command} dispatcher disagree about which subcommands exist`);

		const help = await said(c.command, "help");
		const excused = Object.keys(c.helpSpellsDifferently) as string[];
		const strayExcuse = excused.filter((sub) => !subs.includes(sub));
		assert.deepEqual(strayExcuse, [], `${c.help} excuses subcommands that do not exist: ${strayExcuse.join(", ")}`);
		for (const sub of subs) {
			if (excused.includes(sub)) continue;
			assert.ok(help.includes(`/${c.command} ${sub}`), `${c.help} never mentions /${c.command} ${sub} — say what it does, or excuse it above with a reason`);
		}

		assert.deepEqual(completionsOf(c.command).sort(), [...subs, ...c.alsoCompleted].sort(), `the /${c.command} completions and the dispatcher disagree`);
	});
}

test("a word that is an Object prototype key is still an unknown subcommand", { timeout: 30_000 }, async () => {
	// The /cron dispatcher is a table lookup; `/cron constructor` must print the usage menu,
	// not call Object's constructor as a subcommand (a plain `table[sub]` lookup would).
	for (const word of ["constructor", "toString", "hasOwnProperty"]) {
		const text = await said("cron", word);
		assert.ok(text.includes("usage:"), `/cron ${word} printed no usage: ${text}`);
	}
});

test("the /cron and /triggers menus fit a notification, and say where the arguments went", { timeout: 30_000 }, async () => {
	for (const name of ["CRON_USAGE", "TRIGGERS_USAGE"]) {
		const command = name === "CRON_USAGE" ? "cron" : "triggers";
		const usage = await usageOf(command);
		// Printed inside `unknown /cron command: sdf. usage: /cron …`, in one notification line: naming
		// all nineteen *and* spelling their arguments is more than that line can carry, so the names
		// are here and the arguments are one `help` away. That trade is what this asserts.
		assert.ok(!usage.includes("\n") && usage.length <= 170, `${name} has to stay one short line (${usage.length} chars)`);
		assert.match(usage, new RegExp(`/${command} help`), `${name} drops the argument spellings, so it has to point at /${command} help`);
	}
});
