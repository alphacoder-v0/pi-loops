import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { piPackage } from "../src/pi-resolver.mjs";
import { type ExtensionHarness, loadExtension } from "./extension-harness.ts";

function builtinCommandNames(): string[] {
	const file = path.join(piPackage(), "dist", "core", "slash-commands.js");
	const source = fs.readFileSync(file, "utf8");
	return [...source.matchAll(/name:\s*"([a-z][a-z0-9:-]*)"/g)].map((m) => m[1]);
}

test("no command of ours has the name of one of pi's own", { timeout: 30_000 }, async () => {
	const builtins = new Set(builtinCommandNames());
	assert.ok(builtins.size > 10, `read ${builtins.size} built-in names — the parser has probably gone stale`);
	const ext = await loadExtension();
	const ours = [...ext.commands.keys()];
	await ext.stop();
	assert.ok(ours.length > 5, `read ${ours.length} of our commands — the parser has probably gone stale`);
	const clashes = ours.filter((name) => builtins.has(name));
	assert.deepEqual(clashes, [], `these are shadowed by pi's own commands and will not run in the terminal: ${clashes.join(", ")}`);
});

const EXTENSION = fs.readFileSync(path.join(process.cwd(), "src", "pi-loops.ts"), "utf8");

function dispatcherCases(command: string): string[] {
	const end = EXTENSION.indexOf(`unknown /${command} `);
	assert.ok(end > 0, `no \`unknown /${command}\` arm in src/pi-loops.ts — this test's parser has gone stale`);
	const start = EXTENSION.lastIndexOf("switch (sub) {", end);
	assert.ok(start > 0, `no \`switch (sub)\` before the /${command} default arm — this test's parser has gone stale`);
	const cases = [...EXTENSION.slice(start, end).matchAll(/\bcase "([a-z-]*)":/g)].map((m) => m[1]);
	assert.ok(cases.length > 5, `read ${cases.length} /${command} subcommands — this test's parser has gone stale`);
	return cases;
}

let ext: ExtensionHarness;
before(async () => {
	ext = await loadExtension();
});
after(async () => {
	await ext.stop();
});

async function said(command: string, args: string): Promise<string> {
	const from = ext.said.length;
	await ext.command(command, args);
	return ext.said.slice(from).map((s) => s.text).join("\n");
}

async function usageOf(command: string): Promise<string> {
	const text = await said(command, "zz-no-such-word");
	const line = text.split("\n").find((l) => l.includes("usage:") || l.includes(`/${command} [`));
	assert.ok(line, `/${command} zz-no-such-word printed no usage: ${text}`);
	return line.slice(line.indexOf(`/${command} [`));
}

function completionsOf(command: string): string[] {
	const items = (ext.commands.get(command)?.getArgumentCompletions?.("") ?? []) as { value: string }[];
	return items.map((i) => i.value);
}

function menuNames(usage: string): string[] {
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
	return [...new Set(usage.slice(open + 1, close).split("|").map((part) => part.trim().split(/\s/)[0]).filter((name) => !name.includes('"')))].filter(Boolean);
}

const COMMANDS = [
	{
		command: "cron",
		usage: "CRON_USAGE",
		help: "CRON_HELP",
		completionsAfter: "const cronCompletions",
		aliases: ["", "status", "host"],
		computedCases: ["scheduler"],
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

test("the /cron and /triggers menus fit a notification, and say where the arguments went", { timeout: 30_000 }, async () => {
	for (const name of ["CRON_USAGE", "TRIGGERS_USAGE"]) {
		const command = name === "CRON_USAGE" ? "cron" : "triggers";
		const usage = await usageOf(command);
		assert.ok(!usage.includes("\n") && usage.length <= 170, `${name} has to stay one short line (${usage.length} chars)`);
		assert.match(usage, new RegExp(`/${command} help`), `${name} drops the argument spellings, so it has to point at /${command} help`);
	}
});
