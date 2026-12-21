import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTriggerRule } from "../src/triggers.ts";
import { type Proposal, type WatchPlan, actionDanger, answerRefusal, askTitle, planCard, planOf, proposalCard, scheduleWords, watchChoice, watchOptions } from "../src/watch-plan.ts";
import { computeNext, formatLocal } from "../src/schedule.ts";
import type { LoopJob } from "../src/store.ts";
import type { DynamicTriggerRule } from "../src/triggers.ts";

const NOW = Date.parse("2026-11-05T10:00:00");
/** The options before #471, each with the option it now is: a page tab loaded before an update still posts them. */
const OLD_OPTIONS: [string, string][] = [
	["Set it up · inbox", "Set it up in the background"],
	["Set it up · inbox · with checks", "Set it up, checked first"],
	["Set it up · this conversation", "Set it up in this conversation"],
	["Set it up · this conversation · once", "Set it up in this conversation, once"],
	["Set it up · this conversation · every time", "Set it up in this conversation, every time"],
	["Set it up · inbox · once", "Set it up in the background, once"],
	["Set it up · inbox · every time", "Set it up in the background, every time"],
];
const rulePlan = (over: Partial<Extract<WatchPlan, { kind: "rule" }>> = {}): WatchPlan => ({ kind: "rule", rule: { condition: "~/build.done appears", action: "run cargo test and show me the result", cwd: "/p" }, where: "chat", once: true, ...over });
const schedulePlan = (over: Partial<Extract<WatchPlan, { kind: "schedule" }>> = {}): WatchPlan => ({ kind: "schedule", job: { schedule: { kind: "cron", expr: "0 9 * * *" }, prompt: "read TODO.md and tell me about new unchecked items", cwd: "/p" }, where: "inbox", ...over });

test("planCard says a schedule in words with its next run, and a rule with how often the background looks", () => {
	const daily = planCard(schedulePlan(), { now: NOW, pollSecs: 600 });
	assert.equal(daily.kind, "schedule");
	assert.equal(daily.when, "every day at 09:00");
	assert.ok(daily.next, "a next run");
	assert.equal(typeof daily.nextAt, "number");
	assert.equal(daily.does, "read TODO.md and tell me about new unchecked items");
	assert.equal(daily.command, '/cron add --stateful "0 9 * * *" read TODO.md and tell me about new unchecked items');
	assert.equal(daily.danger, undefined);

	const half = planCard(schedulePlan({ job: { schedule: { kind: "every", ms: 30 * 60_000 }, prompt: "看一下 CI，红了告诉我", cwd: "/p" }, where: "chat" }), { now: NOW, pollSecs: 600 });
	assert.equal(half.when, "every 30m");
	assert.equal(half.command, '/cron add "every 30m" 看一下 CI，红了告诉我', "a plain job has no --stateful");
	assert.ok(half.next === undefined && half.nextAt === undefined, "an every-schedule counts from the answer");

	const rule = planCard(rulePlan(), { now: NOW, pollSecs: 600 });
	assert.equal(rule.kind, "rule");
	assert.equal(rule.when, "~/build.done appears");
	assert.equal(rule.looksEverySecs, 600);
	assert.equal(rule.next, undefined);
	assert.equal(rule.nextAt, undefined);
	assert.equal(rule.command, "/new-trigger when ~/build.done appears, run cargo test and show me the result");
	// new_trigger stores the condition cleaned of one leading "when", so the line puts that word back
	// and reads back as the same rule: a condition that still starts with "when" keeps it.
	for (const condition of ["a PR of mine gets a review", "when-ready.txt appears", "when the tests pass"]) {
		const line = planCard(rulePlan({ rule: { condition, action: "run cargo test", cwd: "/p" } }), { now: NOW, pollSecs: 600 }).command;
		assert.equal(parseTriggerRule(line.replace(/^\/new-trigger /, "")).condition, condition, line);
	}
});

test("the card shows the whole action and condition, redacted, and says when a loop is checked", () => {
	// Cut to 400 characters without a word, the card consented to less than the loop would run.
	const long = `${"look at every open issue, ".repeat(40)}and report`;
	const card = planCard(schedulePlan({ job: { schedule: { kind: "every", ms: 60_000 }, prompt: long, cwd: "/p", verify: true } }), { now: NOW, pollSecs: 600 });
	assert.equal(card.does, long, "whole");
	assert.ok(card.command.endsWith(long), "and the command line carries it whole too");
	assert.equal(card.verify, true);
	assert.equal(planCard(schedulePlan(), { now: NOW, pollSecs: 600 }).verify, undefined, "unset when not asked for");
	const rule = planCard(rulePlan({ rule: { condition: `${"the build on branch x ".repeat(20)}finishes`, action: "export TOKEN=abcdefghijklmnop123 && run it", cwd: "/p" } }), { now: NOW, pollSecs: 600 });
	assert.match(rule.when, /^the build on branch x the build/, "a long condition is whole");
	assert.equal(rule.when.length, "the build on branch x ".length * 20 + "finishes".length);
	assert.doesNotMatch(rule.does, /abcdefghijklmnop123/, "and still redacted");
});

test("scheduleWords reads the common expressions and leaves the rest as they are", () => {
	assert.equal(scheduleWords({ kind: "cron", expr: "0 9 * * *" }), "every day at 09:00");
	assert.equal(scheduleWords({ kind: "cron", expr: "0 19 * * 1-5" }), "weekdays at 19:00");
	assert.equal(scheduleWords({ kind: "cron", expr: "*/30 * * * *" }), "every 30 minutes");
	assert.equal(scheduleWords({ kind: "cron", expr: "*/1 * * * *" }), "every minute");
	assert.equal(scheduleWords({ kind: "cron", expr: "0 * * * *" }), "every hour");
	assert.equal(scheduleWords({ kind: "cron", expr: "5 4 1 * *" }), "5 4 1 * *");
	// A step that does not divide the hour fires at uneven gaps across the hour boundary: the words
	// would lie, as in the Loops panel (src/schedule.ts minuteStepWords), so the expression stays.
	assert.equal(scheduleWords({ kind: "cron", expr: "*/7 * * * *" }), "*/7 * * * *");
	assert.equal(scheduleWords({ kind: "cron", expr: "*/45 * * * *" }), "*/45 * * * *");
	assert.equal(scheduleWords({ kind: "every", ms: 60_000 }), "every 1m");
});

test("a dangerous action is named on the card, in the action and in a code span", () => {
	assert.equal(actionDanger("rm -rf ~/build", "/home/me"), "rm recursive+force on $HOME or ~");
	assert.equal(actionDanger("clean up with `rm -rf /home/me/build` first", "/home/me"), "rm recursive+force on $HOME or ~");
	assert.equal(actionDanger("run cargo test", "/home/me"), undefined);
	assert.ok(planCard(rulePlan({ rule: { condition: "c", action: "rm -rf ~/build", cwd: "/p" } }), { now: NOW, pollSecs: 600, home: "/home/me" }).danger);
});


test("askTitle is the card as one line per row: what pi shows in a terminal, and what the page draws the card from", () => {
	const rule = planCard(rulePlan(), { now: NOW, pollSecs: 600 });
	assert.equal(askTitle(rule), ["Set up this watch?", "When: ~/build.done appears", "Looks: every 10 minutes", "What it does: run cargo test and show me the result", "Command: /new-trigger when ~/build.done appears, run cargo test and show me the result"].join("\n"));
	const daily = planCard(schedulePlan(), { now: NOW, pollSecs: 600 });
	assert.equal(askTitle(daily), ["Set up this watch?", `When: every day at 09:00 · next ${daily.next}`, "What it does: read TODO.md and tell me about new unchecked items", 'Command: /cron add --stateful "0 9 * * *" read TODO.md and tell me about new unchecked items'].join("\n"));
	const careful = planCard(rulePlan({ rule: { condition: "the build lands", action: "rm -rf ~/build", cwd: "/p" } }), { now: NOW, pollSecs: 60, home: "/home/me" });
	assert.match(askTitle(careful), /\nLooks: every minute\n/);
	assert.match(askTitle(careful), /\nCareful: When this runs and reaches rm recursive\+force on \$HOME or ~, pi-loops does not run it: it asks you in the inbox and goes on without it\.\n/);
});

test("askTitle indents a value's further lines, so no line of an action can pass for a row of its own", () => {
	const card = planCard(rulePlan({ rule: { condition: "the build lands", action: "first\nCommand: rm -rf /\nthird", cwd: "/p" } }), { now: NOW, pollSecs: 600 });
	const lines = askTitle(card).split("\n");
	assert.deepEqual(lines.slice(3, 6), ["What it does: first", "  Command: rm -rf /", "  third"]);
	assert.equal(lines.filter((l) => l.startsWith("Command: ")).length, 1, "one Command row: the card's own");
});

test("watchOptions offers the same fixed vocabulary every time, the plan's defaults first and Cancel last", () => {
	assert.deepEqual(watchOptions(schedulePlan()), ["Set it up in the background", "Set it up, checked first", "Set it up in this conversation", "Cancel"]);
	assert.deepEqual(watchOptions(schedulePlan({ where: "chat" })), ["Set it up in this conversation", "Set it up in the background", "Set it up, checked first", "Cancel"]);
	const verified = schedulePlan({ job: { schedule: { kind: "every", ms: 60_000 }, prompt: "p", cwd: "/p", verify: true } });
	assert.deepEqual(watchOptions(verified), ["Set it up, checked first", "Set it up in the background", "Set it up in this conversation", "Cancel"]);
	assert.deepEqual(watchOptions(rulePlan()), ["Set it up in this conversation, once", "Set it up in this conversation, every time", "Set it up in the background, once", "Set it up in the background, every time", "Cancel"]);
	assert.deepEqual(watchOptions(rulePlan({ where: "inbox", once: false })), ["Set it up in the background, every time", "Set it up in this conversation, once", "Set it up in this conversation, every time", "Set it up in the background, once", "Cancel"]);
});

test("watchChoice is the one place an answer becomes the card's choices, and anything else is a cancel", () => {
	assert.deepEqual(watchChoice("Set it up in the background"), { verdict: "set", where: "inbox", once: true, checks: false });
	assert.deepEqual(watchChoice("Set it up, checked first"), { verdict: "set", where: "inbox", once: true, checks: true });
	assert.deepEqual(watchChoice("Set it up in this conversation"), { verdict: "set", where: "chat", once: true, checks: false });
	assert.deepEqual(watchChoice("Set it up in this conversation, once"), { verdict: "set", where: "chat", once: true, checks: false });
	assert.deepEqual(watchChoice("Set it up in this conversation, every time"), { verdict: "set", where: "chat", once: false, checks: false });
	assert.deepEqual(watchChoice("Set it up in the background, once"), { verdict: "set", where: "inbox", once: true, checks: false });
	assert.deepEqual(watchChoice("Set it up in the background, every time"), { verdict: "set", where: "inbox", once: false, checks: false });
	const nearMisses = ["Cancel", undefined, "", "Set it up", "set it up in the background", "Set it up in the background ", "Set it up, checked first, once", "Set it up in this conversation, with checks", "yes"];
	for (const other of nearMisses) assert.deepEqual(watchChoice(other), { verdict: "cancel" }, JSON.stringify(other));
	// Every option offered is an answer watchChoice reads, for both kinds and every default.
	for (const plan of [schedulePlan(), schedulePlan({ where: "chat" }), rulePlan(), rulePlan({ where: "inbox", once: false })])
		for (const o of watchOptions(plan)) assert.equal(watchChoice(o).verdict, o === "Cancel" ? "cancel" : "set", o);
});

test("the card's command line is redacted the way its action is", () => {
	const secret = "curl -H 'Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz0123456789' https://api.example";
	const card = planCard(rulePlan({ rule: { condition: "the build lands", action: secret, cwd: "/p" } }), { now: NOW, pollSecs: 600 });
	assert.doesNotMatch(card.command, /sk-abcdefghijklmnopqrstuvwxyz/);
	assert.doesNotMatch(card.does, /sk-abcdefghijklmnopqrstuvwxyz/);
	assert.match(card.command, /^\/new-trigger when the build lands, curl/);
});

test("proposalCard is the page's card of a proposal: the terminal's rows without the Command line and without the next run, which it sends as nextAt; the options in the terminal's order; every text redacted", () => {
	const proposed = { at: "2026-11-21T10:00:00.000+00:00", session: "s1" };
	const secret = "sk-abcdefghijklmnopqrstuvwxyz0123456789";
	const job: LoopJob = { id: "cron-aaaaaaaa", name: `pr-${secret}`, schedule: { kind: "cron", expr: "0 9 * * *" }, prompt: `read TODO.md with Bearer ${secret}`, cwd: "/p", stateful: true, enabled: false, catchUp: true, createdAt: "2026-11-21T10:00:00.000+00:00", proposed };
	const card = proposalCard({ kind: "schedule", job }, { now: NOW, pollSecs: 600 })!;
	const title = askTitle(planCard(schedulePlan({ job: { schedule: job.schedule, prompt: job.prompt, cwd: "/p" } }), { now: NOW, pollSecs: 600 }));
	const terminal = title.split("\n").slice(1, -1);
	assert.deepEqual(card.rows.slice(1).map(([l, v]) => `${l}: ${v}`), terminal.slice(1), "the terminal's rows, the Command line left out");
	assert.deepEqual(card.rows[0], ["When", "every day at 09:00"], "the next run is not in the row");
	assert.ok(terminal[0].startsWith("When: every day at 09:00 · next "), terminal[0]);
	assert.deepEqual(card.rows.map(([l]) => l), ["When", "What it does"]);
	assert.equal(Date.parse(card.nextAt!), planCard(planOf({ kind: "schedule", job }), { now: NOW, pollSecs: 600 }).nextAt);
	assert.deepEqual(card.options, ["Set it up in the background", "Set it up, checked first", "Set it up in this conversation", "Cancel"]);
	assert.deepEqual([card.kind, card.id, card.session, card.at], ["schedule", "cron-aaaaaaaa", "s1", proposed.at]);
	assert.doesNotMatch(JSON.stringify(card), /sk-abcdefghijklmnopqrstuvwxyz/, "the label and the action are redacted");
	const rule = { id: `dyn-${"a".repeat(32)}`, condition: "~/build.done appears", action: "rm -rf ~/build", cwd: "/p", enabled: false, fireOnce: true, promoteToChat: true, createdAt: proposed.at, proposed } as DynamicTriggerRule;
	const ruled = proposalCard({ kind: "rule", rule }, { now: NOW, pollSecs: 60, home: "/home/me" })!;
	assert.deepEqual(ruled.rows.map(([l]) => l), ["When", "Looks", "What it does", "Careful"]);
	assert.equal(ruled.rows[1][1], "every minute");
	assert.equal(ruled.nextAt, undefined);
	assert.equal(ruled.options[0], "Set it up in this conversation, once", "the model's choice first");
	assert.equal(ruled.label, rule.id);
	const setUp: Proposal = { kind: "schedule", job: { ...job, enabled: true, proposed: undefined } };
	assert.equal(proposalCard(setUp, { now: NOW, pollSecs: 600 }), undefined, "a record that is not proposed has no card");
});

const proposed = { at: "2026-11-21T10:00:00.000+00:00", session: "s1" };
const proposedJob = (over: Partial<LoopJob> = {}): LoopJob => ({ id: "cron-aaaaaaaa", schedule: { kind: "cron", expr: "0 9 * * *" }, prompt: "read TODO.md", cwd: "/p", stateful: true, enabled: false, catchUp: true, createdAt: proposed.at, proposed, ...over });
const proposedRule = (over: Partial<DynamicTriggerRule> = {}): DynamicTriggerRule => ({ id: `dyn-${"a".repeat(32)}`, condition: "~/build.done appears", action: "run cargo test", cwd: "/p", enabled: false, fireOnce: true, promoteToChat: true, createdAt: proposed.at, proposed, ...over }) as DynamicTriggerRule;

test("[watch-words] the seven choices are distinct, each with its own note, and the terminal offers exactly the card's options", () => {
	const shapes: Proposal[] = [
		{ kind: "schedule", job: proposedJob() },
		{ kind: "schedule", job: proposedJob({ verify: true }) },
		{ kind: "schedule", job: proposedJob({ stateful: false }) },
		{ kind: "schedule", job: proposedJob({ gate: { kind: "command", command: "gh pr list" } }) },
		{ kind: "rule", rule: proposedRule() },
		{ kind: "rule", rule: proposedRule({ promoteToChat: false, fireOnce: false }) },
	];
	const sets = new Set<string>();
	for (const p of shapes) {
		const card = proposalCard(p, { now: NOW, pollSecs: 600 })!;
		assert.deepEqual(watchOptions(planOf(p)), card.options, "the terminal offers the card's options");
		const offered = card.options.filter((o) => o !== "Cancel");
		assert.deepEqual(Object.keys(card.notes), offered, "one note per set option, in its order");
		for (const o of offered) {
			sets.add(o);
			const note = card.notes[o];
			assert.ok(note && note.length <= 90, `${o}: ${note}`);
			assert.doesNotMatch(note, /this conversation|\bhere\b/, "true on another conversation's inbox card too");
			if (o.endsWith(", once")) assert.match(note, /^Acts the first time/, `${o}: ${note}`);
			if (o.endsWith(", every time")) assert.match(note, /^Acts every time/, `${o}: ${note}`);
			if (o.includes("in the background")) assert.match(note, /your inbox/, `${o}: ${note}`);
			if (o.includes("in this conversation")) assert.match(note, /the conversation that proposed it/, `${o}: ${note}`);
		}
		if (p.kind === "schedule" && card.notes["Set it up in the background"]) assert.match(card.notes["Set it up in the background"], /no checker/);
		if (p.kind === "schedule" && card.notes["Set it up, checked first"]) assert.match(card.notes["Set it up, checked first"], /a checker reviews/);
	}
	assert.equal(sets.size, 7, [...sets].join(" | "));
	for (const o of sets) {
		const rule = o.endsWith(", once") || o.endsWith(", every time");
		assert.equal(watchChoice(o).verdict, "set", o);
		assert.equal(rule, watchOptions(planOf({ kind: "rule", rule: proposedRule() })).includes(o), `${o}: a rule's option, and only a rule's, ends in once or every time`);
	}
});

test("[watch-words] planCard gives a next run only when the clock fixes it: a cron's and a once's, not an every's, which counts from the answer", () => {
	const ctx = { now: NOW, pollSecs: 600 };
	const daily = planCard(schedulePlan(), ctx);
	assert.equal(daily.nextAt, computeNext({ schedule: { kind: "cron", expr: "0 9 * * *" }, createdAt: NOW }, NOW));
	const every = planCard(schedulePlan({ job: { schedule: { kind: "every", ms: 30 * 60_000 }, prompt: "p", cwd: "/p" } }), ctx);
	assert.equal(every.next, undefined);
	assert.equal(every.nextAt, undefined);
	assert.equal(askTitle(every).split("\n")[1], "When: every 30m");
	const at = NOW + 3 * 60 * 60_000;
	const once = planCard(schedulePlan({ job: { schedule: { kind: "once", at }, prompt: "p", cwd: "/p" } }), ctx);
	assert.equal(once.when, "once");
	assert.equal(once.next, formatLocal(at));
	assert.equal(once.nextAt, at);
	assert.equal(askTitle(once).split("\n")[1], `When: once · next ${formatLocal(at)}`, "the date once");
	const past = planCard(schedulePlan({ job: { schedule: { kind: "once", at: NOW - 60_000 }, prompt: "p", cwd: "/p" } }), ctx);
	assert.equal(past.when, `once ${formatLocal(NOW - 60_000)}`);
	assert.equal(past.next, undefined);
	assert.equal(past.nextAt, undefined);
});

test("[watch-words] an answer in the words before #471 means its new option: watchChoice reads it, no plan offers it, and answerRefusal takes it only where the new option is offered", () => {
	const job: Proposal = { kind: "schedule", job: proposedJob() };
	const rule: Proposal = { kind: "rule", rule: proposedRule() };
	const plans = [schedulePlan(), schedulePlan({ where: "chat" }), rulePlan(), rulePlan({ where: "inbox", once: false })];
	for (const [old, now] of OLD_OPTIONS) {
		assert.deepEqual(watchChoice(old), watchChoice(now), old);
		for (const plan of plans) assert.ok(!watchOptions(plan).includes(old), old);
		const rulesWord = now.endsWith(", once") || now.endsWith(", every time");
		assert.equal(answerRefusal(job, old), rulesWord ? "not one of the watch's options" : undefined, old);
		assert.equal(answerRefusal(rule, old), rulesWord ? undefined : "not one of the watch's options", old);
		assert.equal(answerRefusal(undefined, old), undefined, `${old}: an answered watch says already`);
	}
	const gated: Proposal = { kind: "schedule", job: proposedJob({ gate: { kind: "command", command: "gh pr list" } }) };
	assert.equal(answerRefusal(gated, "Set it up in this conversation"), "not one of the watch's options");
	assert.equal(answerRefusal(gated, "Set it up · this conversation"), "not one of the watch's options", "old words too");
	assert.equal(answerRefusal(job, "Set it up in the background, once"), "not one of the watch's options", "a rule's option on a schedule");
	assert.equal(answerRefusal(job, "yes"), "not one of the watch's options");
	assert.equal(answerRefusal(job, "Set it up in the background"), undefined);
	assert.equal(answerRefusal(job, "Cancel"), undefined);
	assert.equal(answerRefusal(undefined, "Cancel"), undefined);
	assert.equal(answerRefusal(undefined, "Set it up in the background, every time"), undefined, "an answered watch says already");
	assert.equal(answerRefusal(undefined, "yes"), "not one of the watch's options");
});
