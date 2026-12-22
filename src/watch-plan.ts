/**
 * A watch from one sentence, as a question: the plan, the card it is shown as, the dialog's title and
 * options, and the one place an answer becomes the stores' fields (`watchChoice`). `cron_create` and
 * `new_trigger` in a person's own turn write a proposal (design 2.5); every surface draws this
 * question from the record (`planOf`), and `answerProposal` is the one way an answer lands: P2 sets
 * it up, P3 removes it, each only while it is still proposed.
 */
import { DEFAULT_TRIGGER_POLL_INTERVAL_SECS } from "./config.ts";
import { hashId } from "./id.ts";
import { dangerousCommandReason } from "./danger.ts";
import { gateShown } from "./gate.ts";
import { plainLine, previewRedacted, redact } from "./redact.ts";
import type { RequestStore, Row, UnclaimedRow } from "./requests.ts";
import { computeNext, formatDuration, formatLocal, formatSchedule, stamp } from "./schedule.ts";
import type { JobStore, LoopJob } from "./store.ts";
import type { CreateJobInput } from "./tools.ts";
import { type DynamicTriggerRule, type TriggerStore, auditRule } from "./triggers.ts";

export type WatchWhere = "chat" | "inbox";
/** What the person cannot change on the card. `stateful` and `verify` follow the answer, so nothing holds the same choice twice; `verify` here is only what the model asked for, the first option's default. */
export type JobDraft = Omit<CreateJobInput, "stateful" | "recipe" | "proposed">;
export interface RuleDraft {
	condition: string;
	action: string;
	cwd: string;
	sessionId?: string;
	model?: string;
	thinking?: string;
	/** A command gate the model proposed (design 3.3): the card shows it, and the rule carries it after a yes. */
	gate?: { kind: "command"; command: string };
}
export type WatchPlan =
	| { kind: "schedule"; job: JobDraft; where: WatchWhere }
	| { kind: "rule"; rule: RuleDraft; where: WatchWhere; once: boolean };

/** What the card shows, computed once here: the page parses no schedule. */
export interface WatchCard {
	kind: WatchPlan["kind"];
	/** "every day at 09:00" for a schedule; the condition for a rule. */
	when: string;
	/** A cron's or a once's next run, in local time. An every-schedule has none: it counts from the answer. */
	next?: string;
	/** The same next run (ms), which the page says in its own clock words. */
	nextAt?: number;
	/** A rule: how often the background looks (`[triggers] poll_interval_secs`). */
	looksEverySecs?: number;
	/** The action, whole, redacted: the card is the consent, so it shows all of what would run. */
	does: string;
	/** A loop that asks for a checker: each finding is reviewed before it enters the inbox. */
	verify?: boolean;
	/** Why the unattended policy would refuse the action's command, when it would. */
	danger?: string;
	/** The gate's command as `gateShown` shows it, which for a gate is the command whole: what runs before each wake (design 6.3's `Checks first` row). */
	gate?: string;
	/** The terminal line that would do the same, whole and redacted. */
	command: string;
}
/** The short reading of a five-field cron at a plain time: every day, weekdays or Monday at hh:mm. */
function plainTimeWords(f: string[]): string | undefined {
	const [minute, hour, dom, month, dow] = f;
	const plain = (v: string) => /^\d{1,2}$/.test(v);
	const hhmm = () => `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
	if (!(plain(minute) && plain(hour) && dom === "*" && month === "*")) return undefined;
	if (dow === "*") return `every day at ${hhmm()}`;
	if (dow === "1-5" || dow === "mon-fri") return `weekdays at ${hhmm()}`;
	if (dow === "1" || dow === "mon") return `every Monday at ${hhmm()}`;
	return undefined;
}

/** The short reading of a five-field cron with every other field wild: a minute step, or the top of every hour. */
function wildStepWords(f: string[]): string | undefined {
	const [minute, hour, dom, month, dow] = f;
	const step = /^\*\/(\d+)$/.exec(minute);
	if (step && hour === "*" && dom === "*" && month === "*" && dow === "*") {
		const n = Number(step[1]);
		if (n === 1) return "every minute";
		// Only a step that divides the hour: one that does not fires at uneven gaps across the hour
		// boundary, and `every 7 minutes` is not honest for it (src/schedule.ts minuteStepWords).
		if (60 % n === 0) return `every ${n} minutes`;
		return undefined;
	}
	if (minute === "0" && hour === "*" && dom === "*" && month === "*" && dow === "*") return "every hour";
	return undefined;
}

/** A schedule in words, for the card's first row; an expression with no short reading is shown as it is. */
export function scheduleWords(schedule: LoopJob["schedule"]): string {
	if (schedule.kind !== "cron") return formatSchedule(schedule);
	const f = schedule.expr.trim().split(/\s+/);
	if (f.length !== 5) return schedule.expr;
	return plainTimeWords(f) ?? wildStepWords(f) ?? schedule.expr;
}

const BACKTICK = String.fromCharCode(96);
const CODE_SPAN = new RegExp(`${BACKTICK}([^${BACKTICK}]+)${BACKTICK}`, "g");

/** The unattended policy's reason over the action and each `code span` in it, when there is one. */
export function actionDanger(action: string, home?: string): string | undefined {
	const candidates = [action, ...[...action.matchAll(CODE_SPAN)].map((m) => m[1])];
	for (const c of candidates) {
		const reason = dangerousCommandReason(c, home);
		if (reason) return reason;
	}
	return undefined;
}

/** The terminal line that would do the same, whole and redacted: one line, since that is how it would be typed. */
const oneLine = (text: string) => redact(plainLine(text)).replace(/\s+/g, " ").trim();
/** An action as the card shows it: redacted, each of its lines through `plainLine`; `askTitle` indents the lines after the first. */
const shownLines = (text: string) => redact(text.split("\n").map(plainLine).join("\n"));
/** A value as `/cron add` reads one quoted token (src/args.ts `tokenize`). */
const quoted = (value: string) => `'${value.replace(/[\\']/g, (c) => `\\${c}`)}'`;

/** The schedule as `/cron add` types it: a cron expression, an every, or an at. */
function specOf(schedule: Extract<WatchPlan, { kind: "schedule" }>["job"]["schedule"]): string {
	return schedule.kind === "cron" ? schedule.expr : schedule.kind === "every" ? `every ${formatDuration(schedule.ms)}` : `at ${stamp(schedule.at).slice(0, 16)}`;
}

/** The terminal line that would add the job the card proposes. */
function cronAddCommand(plan: WatchPlan & { kind: "schedule" }): string {
	const spec = specOf(plan.job.schedule);
	return `/cron add${plan.where === "inbox" ? " --stateful" : ""}${plan.job.name ? ` --name ${plan.job.name}` : ""}${plan.job.gate ? ` --gate ${quoted(plan.job.gate.command)}` : ""} "${spec}" ${plan.job.prompt}`;
}

/**
 * Every row of the card goes through `plainLine` (the gate's own through `gateShown`): a terminal
 * escape, a bidi override or a zero-width character in a condition, an action or a name would
 * otherwise repaint or hide the rows around it, the gate's among them.
 *
 * What the card says, from the plan: the schedule in words and its next run, or the condition and how often the background looks.
 */
export function planCard(plan: WatchPlan, ctx: { now: number; pollSecs: number; home?: string }): WatchCard {
	if (plan.kind === "schedule") {
		const { schedule } = plan.job;
		// An every-schedule counts from the answer (`proposalPatch` sets `createdAt`): its next run is not known yet.
		const next = schedule.kind === "every" ? undefined : computeNext({ schedule, createdAt: ctx.now }, ctx.now);
		return {
			kind: "schedule",
			when: plan.job.schedule.kind === "once" && next !== undefined ? "once" : scheduleWords(plan.job.schedule),
			next: next === undefined ? undefined : formatLocal(next),
			nextAt: next,
			does: shownLines(plan.job.prompt),
			verify: plan.job.verify || undefined,
			danger: actionDanger(plan.job.prompt, ctx.home),
			...(plan.job.gate ? { gate: gateShown(plan.job.gate.command) } : {}),
			command: oneLine(cronAddCommand(plan)),
		};
	}
	return {
		kind: "rule",
		when: gateShown(plan.rule.condition),
		looksEverySecs: ctx.pollSecs,
		does: shownLines(plan.rule.action),
		danger: actionDanger(plan.rule.action, ctx.home),
		...(plan.rule.gate ? { gate: gateShown(plan.rule.gate.command) } : {}),
		command: oneLine(`/new-trigger when ${plan.rule.condition}, ${plan.rule.action}`),
	};
}

/** The dialog's first line: how the page tells a watch question from any other select. */
export const WATCH_ASK_HEAD = "Set up this watch?";
export const WATCH_CANCEL = "Cancel";

/** "every 10 minutes": how often the background looks, as the card says it. */
function looksWords(secs: number): string {
	return secs >= 120 ? `every ${Math.round(secs / 60)} minutes` : secs === 60 ? "every minute" : secs === 1 ? "every second" : `every ${secs} seconds`;
}

/** The gate's row (design 6.3, M5b.4): `Looks` is how often a rule looks, so the gate's row is `Checks first`. */
function checksFirst(command: string): [string, string] {
	return ["Checks first", `runs \`${command}\` first; no model call while it says the same`];
}

/**
 * The card's rows, as label and value: what a terminal's question and the page's card both show. The
 * first row is always When: the page puts `ProposalCard.nextAt` after it.
 */
function cardRows(card: WatchCard): [string, string][] {
	const rows: [string, string][] = [];
	if (card.kind === "rule") {
		rows.push(["When", card.when], ["Looks", looksWords(card.looksEverySecs ?? DEFAULT_TRIGGER_POLL_INTERVAL_SECS)]);
		if (card.gate !== undefined) rows.push(checksFirst(card.gate));
		rows.push(["What it does", card.does]);
	} else {
		rows.push(["When", `${card.when}${card.next ? ` · next ${card.next}` : ""}`]);
		if (card.gate !== undefined) rows.push(checksFirst(card.gate));
		rows.push(["What it does", card.does]);
	}
	if (card.danger) rows.push(["Careful", `When this runs and reaches ${card.danger}, pi-loops does not run it: it asks you in the inbox and goes on without it.`]);
	rows.push(["Command", card.command]);
	return rows;
}

/**
 * The dialog's title: the head line, then the card's rows as `Label: value`, the same text a
 * terminal shows. A value's further lines are indented two spaces, so a line inside an action never
 * reads as a row of its own.
 */
export function askTitle(card: WatchCard): string {
	return [WATCH_ASK_HEAD, ...cardRows(card).map(([label, value]) => `${label}: ${value.replace(/\r?\n/g, "\n  ")}`)].join("\n");
}

/** A yes, as the card's choices: where the result goes, whether a rule fires once, whether a loop's findings are checked. */
export type WatchChoice = { verdict: "cancel" } | { verdict: "set"; where: WatchWhere; once: boolean; checks: boolean };
export type SetChoice = Extract<WatchChoice, { verdict: "set" }>;

/**
 * Every word one choice uses, each written out: no surface cuts one from another, and the terminal's
 * selector, the page's card and the receipt read the same entry (#471).
 */
interface ChoiceWords {
	choice: SetChoice;
	/** The option the person picks. */
	option: string;
	/** The page's status line after a yes. */
	receipt: string;
	/** The tail of the `set up:` line. */
	line: string;
	/** The page's line under the option: true on any card, so it never says this conversation. */
	note: string;
}
const SCHEDULE_CHOICES: ChoiceWords[] = [
	{
		choice: { verdict: "set", where: "inbox", once: true, checks: false },
		option: "Set it up in the background",
		receipt: "Set up in the background",
		line: "in the background",
		note: "Runs in the background; findings go to your inbox with no checker.",
	},
	{
		choice: { verdict: "set", where: "inbox", once: true, checks: true },
		option: "Set it up, checked first",
		receipt: "Set up, checked first",
		line: "in the background, checked first",
		note: "Runs in the background; a checker reviews findings before they reach your inbox.",
	},
	{
		choice: { verdict: "set", where: "chat", once: true, checks: false },
		option: "Set it up in this conversation",
		receipt: "Set up in this conversation",
		line: "in this conversation",
		note: "Runs in the conversation that proposed it; results appear there.",
	},
];
const RULE_CHOICES: ChoiceWords[] = [
	{
		choice: { verdict: "set", where: "chat", once: true, checks: false },
		option: "Set it up in this conversation, once",
		receipt: "Set up in this conversation, once",
		line: "in this conversation, once",
		note: "Acts the first time it happens; the result appears in the conversation that proposed it.",
	},
	{
		choice: { verdict: "set", where: "chat", once: false, checks: false },
		option: "Set it up in this conversation, every time",
		receipt: "Set up in this conversation, every time",
		line: "in this conversation, every time",
		note: "Acts every time it happens; results appear in the conversation that proposed it.",
	},
	{
		choice: { verdict: "set", where: "inbox", once: true, checks: false },
		option: "Set it up in the background, once",
		receipt: "Set up in the background, once",
		line: "in the background, once",
		note: "Acts the first time it happens; the result goes to your inbox.",
	},
	{
		choice: { verdict: "set", where: "inbox", once: false, checks: false },
		option: "Set it up in the background, every time",
		receipt: "Set up in the background, every time",
		line: "in the background, every time",
		note: "Acts every time it happens; results go to your inbox.",
	},
];
/**
 * A chat schedule with checks maps to the chat entry: only a hand-made answer reaches it, and
 * `proposalPatch` drops `verify` there.
 */
function wordsOf(kind: WatchPlan["kind"], c: SetChoice): ChoiceWords {
	if (kind === "rule") return RULE_CHOICES.find((w) => w.choice.where === c.where && w.choice.once === c.once)!;
	const same = (w: ChoiceWords) => w.choice.where === c.where && (c.where === "chat" || w.choice.checks === c.checks);
	return SCHEDULE_CHOICES.find(same)!;
}
function optionText(kind: WatchPlan["kind"], c: SetChoice): string {
	return wordsOf(kind, c).option;
}
/** Every answer that sets a watch up, and what it means: the whole vocabulary, so nothing else parses. */
const VOCABULARY = new Map<string, SetChoice>([...SCHEDULE_CHOICES, ...RULE_CHOICES].map((w) => [w.option, w.choice]));
/**
 * The options before #471, each with the option it now is. A page tab loaded before an update keeps
 * its cards (src/web/page.js `drawProposals` never redraws one) and posts them, and `checkAge` shows
 * no bar after a same-version update. The owner kept these words accepted (#471). Remove them once no
 * page from before #471 can still be open, for example at the next minor release.
 */
const OLD_OPTIONS = new Map([
	["Set it up · inbox", "Set it up in the background"],
	["Set it up · inbox · with checks", "Set it up, checked first"],
	["Set it up · this conversation", "Set it up in this conversation"],
	["Set it up · this conversation · once", "Set it up in this conversation, once"],
	["Set it up · this conversation · every time", "Set it up in this conversation, every time"],
	["Set it up · inbox · once", "Set it up in the background, once"],
	["Set it up · inbox · every time", "Set it up in the background, every time"],
]);
/** The option an answer means: itself, or the option that words from before #471 now are. */
function optionOf(answer: string): string {
	return OLD_OPTIONS.get(answer) ?? answer;
}

/** The plan's choices, its own default first. */
function offeredChoices(plan: WatchPlan): ChoiceWords[] {
	if (plan.kind === "rule") {
		const first = RULE_CHOICES.find((w) => w.choice.where === plan.where && w.choice.once === plan.once)!;
		return [first, ...RULE_CHOICES.filter((w) => w !== first)];
	}
	// A gate is a loop's (design 3.3): a gated schedule is not offered as a plain job of this conversation.
	const all = plan.job.gate ? SCHEDULE_CHOICES.filter((w) => w.choice.where === "inbox") : SCHEDULE_CHOICES;
	const checks = plan.where === "inbox" && plan.job.verify === true;
	const first = all.find((w) => w.choice.where === plan.where && w.choice.checks === checks)!;
	return [first, ...all.filter((w) => w !== first)];
}

/**
 * The dialog's options: the same strings on every surface, the plan's own default first. A terminal's
 * selector highlights that one, and the page's primary button carries it.
 */
export function watchOptions(plan: WatchPlan): string[] {
	return offeredChoices(plan)
		.map((w) => w.option)
		.concat(WATCH_CANCEL);
}

/**
 * The answer pi's select gave (`undefined` for Esc, an abort or the timeout), as the card's choices.
 * The words before #471 mean their new option. Anything else outside the vocabulary is a cancel, so
 * callers check first that it was offered (`answerRefusal`, `askProposal`).
 */
export function watchChoice(answer: string | undefined): WatchChoice {
	return (answer !== undefined && VOCABULARY.get(optionOf(answer))) || { verdict: "cancel" };
}

/**
 * Why a page's answer is refused, or undefined when it is taken. While the watch is proposed, only its
 * own options are taken, in their words before #471 too; once it is not, any option of the vocabulary
 * is, and finds it already answered.
 */
export function answerRefusal(p: Proposal | undefined, answer: string): string | undefined {
	const option = optionOf(answer);
	const offered = p ? watchOptions(planOf(p)).includes(option) :
		option === WATCH_CANCEL || watchChoice(option).verdict === "set";
	return offered ? undefined : "not one of the watch's options";
}

/** A proposed job or rule: the record its question is drawn from. */
export type Proposal = { kind: "schedule"; job: LoopJob } | { kind: "rule"; rule: DynamicTriggerRule };

/** What the question names a proposal by: a job's name, else its id; a rule's id. */
export function proposalLabel(p: Proposal): string {
	return p.kind === "schedule" ? (p.job.name ?? p.job.id) : p.rule.id;
}

/** The question a proposal asks, from its record alone, so it is the same on every surface, after a reload and after a restart. */
export function planOf(p: Proposal): WatchPlan {
	if (p.kind === "rule") {
		const r = p.rule;
		const gate = r.gate?.kind === "command" ? { gate: { kind: "command" as const, command: r.gate.command } } : {};
		return { kind: "rule", rule: { condition: r.condition, action: r.action, cwd: r.cwd, sessionId: r.createdBy?.sessionId, model: r.model, thinking: r.thinking, ...gate }, where: r.promoteToChat ? "chat" : "inbox", once: r.fireOnce };
	}
	const j = p.job;
	return { kind: "schedule", job: { schedule: j.schedule, prompt: j.prompt, name: j.name, cwd: j.cwd, verify: j.verify, catchUp: j.catchUp, model: j.model, thinking: j.thinking, tools: j.tools, timeoutMs: j.timeoutMs, checkerModel: j.checkerModel, ...(j.gate ? { gate: j.gate } : {}) }, where: j.stateful ? "inbox" : "chat" };
}

/**
 * A proposal as the page draws it (`GET /watch`): the terminal's rows without the Command line and
 * without the next run, and the options in the order the terminal offers them.
 */
export interface ProposalCard {
	kind: Proposal["kind"];
	id: string;
	/** The conversation it was proposed in, where its card is drawn and its receipt lands. */
	session: string;
	at: string;
	label: string;
	rows: [string, string][];
	options: string[];
	/** One line per set option, keyed by the option: what it does on a yes. The page shows it under Other…. */
	notes: Record<string, string>;
	/** A cron's or a once's next run (ISO), for the first row, When: the page says it in its own clock words. */
	nextAt?: string;
}

/** The card of a record that is still proposed; undefined for one that is not. Every text is redacted as `askTitle`'s. */
export function proposalCard(p: Proposal, ctx: { now: number; pollSecs: number; home?: string }): ProposalCard | undefined {
	const record = p.kind === "schedule" ? p.job : p.rule;
	if (!record.proposed) return undefined;
	const plan = planOf(p);
	const card = planCard(plan, ctx);
	const rows = cardRows({ ...card, next: undefined }).filter(([label]) => label !== "Command");
	return {
		kind: p.kind,
		id: record.id,
		session: record.proposed.session,
		at: record.proposed.at,
		label: gateShown(proposalLabel(p)),
		rows,
		options: watchOptions(plan),
		notes: Object.fromEntries(offeredChoices(plan).map((w) => [w.option, w.note])),
		...(card.nextAt === undefined ? {} : { nextAt: stamp(card.nextAt) }),
	};
}

/**
 * P2's one patch, applied to the record under its store's lock while `proposed` is set: the fields
 * the choice names, `enabled`, and no `proposed`. A job that becomes a loop belongs to no
 * conversation and keeps the model captured when it was proposed; one that becomes a plain job
 * belongs to the conversation it was proposed in and runs on that conversation's model. A job's
 * schedule counts from the answer, so a slot that passed while it waited is not owed.
 */
export function proposalPatch(p: Proposal, choice: SetChoice, now: number): void {
	if (p.kind === "rule") {
		p.rule.fireOnce = choice.once;
		p.rule.promoteToChat = choice.where === "chat";
		p.rule.enabled = true;
		delete p.rule.proposed;
		return;
	}
	const job = p.job;
	const stateful = choice.where === "inbox";
	if (stateful !== job.stateful) job.catchUp = stateful;
	job.stateful = stateful;
	if (stateful) delete job.sessionId;
	else {
		job.sessionId = job.proposed?.session;
		delete job.model;
		delete job.thinking;
		// A plain job has no gate; the card of a gated watch does not offer one, so only a hand-made answer gets here.
		delete job.gate;
	}
	if (stateful && choice.checks) job.verify = true;
	else {
		delete job.verify;
		delete job.checkerModel;
	}
	job.createdAt = stamp(now);
	job.enabled = true;
	delete job.disabled;
	delete job.proposed;
}

/** The receipt's id: one per proposal, so a second writer finds it there (`appendIfAbsent`). */
export function receiptRowId(id: string): `rcp-${string}` {
	return hashId("rcp", `proposal | ${id}`);
}

/** What the model reads at its next turn in the conversation the watch was proposed in. */
function receiptText(id: string, p: Proposal, choice: WatchChoice, now: number): string {
	const head = `[Trigger ${id}] The person answered "${WATCH_ASK_HEAD}": `;
	if (choice.verdict === "cancel") return `${head}${WATCH_CANCEL}.\nThe watch was removed and nothing runs. Do not do the action now.`;
	const answered = `${head}${optionText(p.kind, choice)}.`;
	if (p.kind === "rule") {
		const r = p.rule;
		return `${answered}\ndynamic trigger ${r.id} is set up: it fires when ${previewRedacted(r.condition, 200)}, ${r.fireOnce ? "once" : "every time"}. ${r.promoteToChat ? "Its result appears in this conversation." : "Results go to /inbox."}`;
	}
	const j = p.job;
	const next = computeNext({ schedule: j.schedule, createdAt: Date.parse(j.createdAt) }, now);
	const outlet = j.stateful ? `Findings go to /inbox${j.verify ? " after a checker reviews them" : ""}.` : "Its result appears in this conversation.";
	return `${answered}\ncron job ${j.id}${j.name ? ` "${j.name}"` : ""} is set up: ${scheduleWords(j.schedule)}, next run ${next === undefined ? "—" : formatLocal(next)}. ${outlet}`;
}

/** The receipt row (design 2.5): an append to the proposal's conversation, with no finding and no turn. */
export function receiptRow(p: Proposal, session: string, choice: WatchChoice, now: number, by: Row["created_by"]): UnclaimedRow {
	const record = p.kind === "schedule" ? p.job : p.rule;
	const id = receiptRowId(record.id);
	return { v: 3, id, lane: session, kind: "input", source: "answer", mode: "none", wake: "append", payload: { text: receiptText(id, p, choice, now), cwd: record.cwd }, created_at: stamp(now), created_by: by, attempts: 0 };
}

export type WatchAnswered =
	| { outcome: "set"; proposal: Proposal; line: string; receipt: string }
	| { outcome: "cancelled"; proposal: Proposal; line: string }
	| { outcome: "already"; was: "set up" | "cancelled"; line: string };

export interface ProposalStores {
	jobs: Pick<JobStore, "mutate">;
	rules: Pick<TriggerStore, "mutate" | "appendAudit">;
	requests: Pick<RequestStore, "appendIfAbsent">;
}

export interface AnswerContext {
	now(): number;
	by: Row["created_by"];
	/** Who answered, for the audit: `slash` in a terminal, `page` on the page. */
	actor: "slash" | "page";
	/** A job's audit line where this process writes it (a window's session entry, the background's audit). */
	auditJob(op: "enable" | "remove", before: LoopJob, after: LoopJob | undefined): void;
}

const ALREADY = (was: "set up" | "cancelled"): WatchAnswered => ({ outcome: "already", was, line: `already answered: ${was}` });

/**
 * P2 (a yes) or P3 (Cancel), in design 2.5's order: (a) the one write under the store's lock, which
 * applies only while `proposed` is set, then the audit line; (b) the receipt, by this process only
 * when its write applied. A second answer finds `proposed` gone (set up) or the record gone
 * (cancelled), changes nothing and writes no receipt.
 */
export async function answerProposal(stores: ProposalStores, ref: { kind: Proposal["kind"]; id: string }, choice: WatchChoice, ctx: AnswerContext): Promise<WatchAnswered> {
	const now = ctx.now();
	type Applied = { before: Proposal; after?: Proposal } | "set up" | "cancelled";
	const applied: Applied =
		ref.kind === "schedule"
			? await stores.jobs.mutate<Applied>((jobs) => {
					const job = jobs.find((j) => j.id === ref.id);
					if (!job) return { jobs, result: "cancelled" };
					if (!job.proposed) return { jobs, result: "set up" };
					const before: Proposal = { kind: "schedule", job: structuredClone(job) };
					if (choice.verdict === "cancel") return { jobs: jobs.filter((j) => j !== job), result: { before } };
					proposalPatch({ kind: "schedule", job }, choice, now);
					return { jobs, result: { before, after: { kind: "schedule", job } } };
				})
			: await stores.rules.mutate((rules): Applied => {
					const rule = rules.find((r) => r.id === ref.id);
					if (!rule) return "cancelled";
					if (!rule.proposed) return "set up";
					const before: Proposal = { kind: "rule", rule: structuredClone(rule) };
					if (choice.verdict === "cancel") {
						rules.splice(rules.indexOf(rule), 1);
						return { before };
					}
					proposalPatch({ kind: "rule", rule }, choice, now);
					return { before, after: { kind: "rule", rule } };
				});
	if (typeof applied === "string") return ALREADY(applied);
	const { before, after } = applied;
	const op = after ? "enable" : "remove";
	if (before.kind === "schedule") ctx.auditJob(op, before.job, after?.kind === "schedule" ? after.job : undefined);
	else auditRule(stores.rules, op, ctx.actor, after?.kind === "rule" ? after.rule : before.rule);
	const session = before.kind === "schedule" ? before.job.proposed!.session : before.rule.proposed!.session;
	stores.requests.appendIfAbsent(receiptRow(after ?? before, session, choice, now, ctx.by));
	const label = gateShown(proposalLabel(before));
	if (!after || choice.verdict === "cancel") return { outcome: "cancelled", proposal: before, line: `cancelled: ${label} is removed and nothing ran` };
	const when = after.kind === "schedule" ? scheduleWords(after.job.schedule) : `fires when ${previewRedacted(after.rule.condition, 60)}`;
	const words = wordsOf(after.kind, choice);
	const line = `set up: ${label} · ${when} · ${words.line}`;
	return { outcome: "set", proposal: after, line, receipt: words.receipt };
}

/**
 * `/cron enable` and `/triggers enable` on a proposal: the same question, through pi's selector, and
 * its answer. Esc, or an answer the question did not offer, leaves it proposed.
 */
export async function askProposal(p: Proposal, select: (title: string, options: string[]) => Promise<string | undefined>, stores: ProposalStores, ctx: AnswerContext & { pollSecs: number; home?: string }): Promise<WatchAnswered | { outcome: "still"; line: string }> {
	const plan = planOf(p);
	const options = watchOptions(plan);
	const answer = await select(askTitle(planCard(plan, { now: ctx.now(), pollSecs: ctx.pollSecs, home: ctx.home })), options);
	if (answer === undefined || !options.includes(answer)) return { outcome: "still", line: `${proposalLabel(p)} is still proposed` };
	const ref = { kind: p.kind, id: p.kind === "schedule" ? p.job.id : p.rule.id };
	return answerProposal(stores, ref, watchChoice(answer), ctx);
}
