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
export type JobDraft = Omit<CreateJobInput, "stateful" | "recipe" | "proposed">;
export interface RuleDraft {
	condition: string;
	action: string;
	cwd: string;
	sessionId?: string;
	model?: string;
	thinking?: string;
	gate?: { kind: "command"; command: string };
}
export type WatchPlan =
	| { kind: "schedule"; job: JobDraft; where: WatchWhere }
	| { kind: "rule"; rule: RuleDraft; where: WatchWhere; once: boolean };

export interface WatchCard {
	kind: WatchPlan["kind"];
	when: string;
	next?: string;
	looksEverySecs?: number;
	does: string;
	verify?: boolean;
	danger?: string;
	gate?: string;
	command: string;
}
export function scheduleWords(schedule: LoopJob["schedule"]): string {
	if (schedule.kind !== "cron") return formatSchedule(schedule);
	const f = schedule.expr.trim().split(/\s+/);
	if (f.length !== 5) return schedule.expr;
	const [minute, hour, dom, month, dow] = f;
	const plain = (v: string) => /^\d{1,2}$/.test(v);
	const hhmm = () => `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
	if (plain(minute) && plain(hour) && dom === "*" && month === "*") {
		if (dow === "*") return `every day at ${hhmm()}`;
		if (dow === "1-5" || dow === "mon-fri") return `weekdays at ${hhmm()}`;
		if (dow === "1" || dow === "mon") return `every Monday at ${hhmm()}`;
	}
	const step = /^\*\/(\d+)$/.exec(minute);
	if (step && hour === "*" && dom === "*" && month === "*" && dow === "*") return `every ${step[1]} minutes`;
	if (minute === "0" && hour === "*" && dom === "*" && month === "*" && dow === "*") return "every hour";
	return schedule.expr;
}

const BACKTICK = String.fromCharCode(96);
const CODE_SPAN = new RegExp(`${BACKTICK}([^${BACKTICK}]+)${BACKTICK}`, "g");

export function actionDanger(action: string, home?: string): string | undefined {
	const candidates = [action, ...[...action.matchAll(CODE_SPAN)].map((m) => m[1])];
	for (const c of candidates) {
		const reason = dangerousCommandReason(c, home);
		if (reason) return reason;
	}
	return undefined;
}

const oneLine = (text: string) => redact(plainLine(text)).replace(/\s+/g, " ").trim();
const shownLines = (text: string) => redact(text.split("\n").map(plainLine).join("\n"));
const quoted = (value: string) => `'${value.replace(/[\\']/g, (c) => `\\${c}`)}'`;

export function planCard(plan: WatchPlan, ctx: { now: number; pollSecs: number; home?: string }): WatchCard {
	if (plan.kind === "schedule") {
		const next = computeNext({ schedule: plan.job.schedule, createdAt: ctx.now }, ctx.now);
		const spec = plan.job.schedule.kind === "cron" ? plan.job.schedule.expr : plan.job.schedule.kind === "every" ? `every ${formatDuration(plan.job.schedule.ms)}` : `at ${stamp(plan.job.schedule.at).slice(0, 16)}`;
		return {
			kind: "schedule",
			when: scheduleWords(plan.job.schedule),
			next: next === undefined ? undefined : formatLocal(next),
			does: shownLines(plan.job.prompt),
			verify: plan.job.verify || undefined,
			danger: actionDanger(plan.job.prompt, ctx.home),
			...(plan.job.gate ? { gate: gateShown(plan.job.gate.command) } : {}),
			command: oneLine(`/cron add${plan.where === "inbox" ? " --stateful" : ""}${plan.job.name ? ` --name ${plan.job.name}` : ""}${plan.job.gate ? ` --gate ${quoted(plan.job.gate.command)}` : ""} "${spec}" ${plan.job.prompt}`),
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

export const WATCH_ASK_HEAD = "Set up this watch?";
export const WATCH_CANCEL = "Cancel";

function looksWords(secs: number): string {
	return secs >= 120 ? `every ${Math.round(secs / 60)} minutes` : secs === 60 ? "every minute" : `every ${secs} seconds`;
}

function checksFirst(command: string): [string, string] {
	return ["Checks first", `runs \`${command}\` first; no model call while it says the same`];
}

function cardRows(card: WatchCard): [string, string][] {
	const rows: [string, string][] = [];
	if (card.kind === "rule") {
		rows.push(["Waits for", card.when], ["Looks", looksWords(card.looksEverySecs ?? DEFAULT_TRIGGER_POLL_INTERVAL_SECS)]);
		if (card.gate !== undefined) rows.push(checksFirst(card.gate));
		rows.push(["Then", card.does]);
	} else {
		rows.push(["Runs", `${card.when}${card.next ? ` · next ${card.next}` : ""}`]);
		if (card.gate !== undefined) rows.push(checksFirst(card.gate));
		rows.push(["Does", card.does]);
	}
	if (card.danger) rows.push(["Careful", `When this runs and reaches ${card.danger}, pi-loops does not run it: it asks you in the inbox and goes on without it.`]);
	rows.push(["Command", card.command]);
	return rows;
}

export function askTitle(card: WatchCard): string {
	return [WATCH_ASK_HEAD, ...cardRows(card).map(([label, value]) => `${label}: ${value.replace(/\r?\n/g, "\n  ")}`)].join("\n");
}

export type WatchChoice = { verdict: "cancel" } | { verdict: "set"; where: WatchWhere; once: boolean; checks: boolean };
export type SetChoice = Extract<WatchChoice, { verdict: "set" }>;

const WHERE_WORDS: Record<WatchWhere, string> = { chat: "this conversation", inbox: "inbox" };
const SCHEDULE_CHOICES: SetChoice[] = [
	{ verdict: "set", where: "inbox", once: true, checks: false },
	{ verdict: "set", where: "inbox", once: true, checks: true },
	{ verdict: "set", where: "chat", once: true, checks: false },
];
const RULE_CHOICES: SetChoice[] = [
	{ verdict: "set", where: "chat", once: true, checks: false },
	{ verdict: "set", where: "chat", once: false, checks: false },
	{ verdict: "set", where: "inbox", once: true, checks: false },
	{ verdict: "set", where: "inbox", once: false, checks: false },
];
function optionText(kind: WatchPlan["kind"], c: SetChoice): string {
	const extra = kind === "rule" ? (c.once ? " · once" : " · every time") : c.checks ? " · with checks" : "";
	return `Set it up · ${WHERE_WORDS[c.where]}${extra}`;
}
const VOCABULARY = new Map<string, SetChoice>([...SCHEDULE_CHOICES.map((c) => [optionText("schedule", c), c] as const), ...RULE_CHOICES.map((c) => [optionText("rule", c), c] as const)]);

export function watchOptions(plan: WatchPlan): string[] {
	const all = plan.kind === "rule" ? RULE_CHOICES : plan.job.gate ? SCHEDULE_CHOICES.filter((c) => c.where === "inbox") : SCHEDULE_CHOICES;
	const first = plan.kind === "rule" ? all.find((c) => c.where === plan.where && c.once === plan.once)! : all.find((c) => c.where === plan.where && c.checks === (plan.where === "inbox" && plan.job.verify === true))!;
	return [first, ...all.filter((c) => c !== first)].map((c) => optionText(plan.kind, c)).concat(WATCH_CANCEL);
}

export function watchChoice(answer: string | undefined): WatchChoice {
	return (answer !== undefined && VOCABULARY.get(answer)) || { verdict: "cancel" };
}

export type Proposal = { kind: "schedule"; job: LoopJob } | { kind: "rule"; rule: DynamicTriggerRule };

export function proposalLabel(p: Proposal): string {
	return p.kind === "schedule" ? (p.job.name ?? p.job.id) : p.rule.id;
}

export function planOf(p: Proposal): WatchPlan {
	if (p.kind === "rule") {
		const r = p.rule;
		const gate = r.gate?.kind === "command" ? { gate: { kind: "command" as const, command: r.gate.command } } : {};
		return { kind: "rule", rule: { condition: r.condition, action: r.action, cwd: r.cwd, sessionId: r.createdBy?.sessionId, model: r.model, thinking: r.thinking, ...gate }, where: r.promoteToChat ? "chat" : "inbox", once: r.fireOnce };
	}
	const j = p.job;
	return { kind: "schedule", job: { schedule: j.schedule, prompt: j.prompt, name: j.name, cwd: j.cwd, verify: j.verify, catchUp: j.catchUp, model: j.model, thinking: j.thinking, tools: j.tools, timeoutMs: j.timeoutMs, checkerModel: j.checkerModel, ...(j.gate ? { gate: j.gate } : {}) }, where: j.stateful ? "inbox" : "chat" };
}

export interface ProposalCard {
	kind: Proposal["kind"];
	id: string;
	session: string;
	at: string;
	label: string;
	rows: [string, string][];
	options: string[];
}

export function proposalCard(p: Proposal, ctx: { now: number; pollSecs: number; home?: string }): ProposalCard | undefined {
	const record = p.kind === "schedule" ? p.job : p.rule;
	if (!record.proposed) return undefined;
	const plan = planOf(p);
	const rows = cardRows(planCard(plan, ctx)).filter(([label]) => label !== "Command");
	return { kind: p.kind, id: record.id, session: record.proposed.session, at: record.proposed.at, label: gateShown(proposalLabel(p)), rows, options: watchOptions(plan) };
}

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

export function receiptRowId(id: string): `rcp-${string}` {
	return hashId("rcp", `proposal | ${id}`);
}

function receiptText(id: string, p: Proposal, choice: WatchChoice, now: number): string {
	const head = `[Trigger ${id}] The person answered "${WATCH_ASK_HEAD}": `;
	if (choice.verdict === "cancel") return `${head}${WATCH_CANCEL}.\nThe watch was removed and nothing runs. Do not do the action now.`;
	const answered = `${head}${optionText(p.kind, choice)}.`;
	if (p.kind === "rule") {
		const r = p.rule;
		return `${answered}\ndynamic trigger ${r.id} is set up: it waits for ${previewRedacted(r.condition, 200)}, ${r.fireOnce ? "once" : "every time"}. ${r.promoteToChat ? "Its result appears in this conversation." : "Results go to /inbox."}`;
	}
	const j = p.job;
	const next = computeNext({ schedule: j.schedule, createdAt: Date.parse(j.createdAt) }, now);
	const outlet = j.stateful ? `Findings go to /inbox${j.verify ? " after a checker reviews them" : ""}.` : "Its result appears in this conversation.";
	return `${answered}\ncron job ${j.id}${j.name ? ` "${j.name}"` : ""} is set up: ${scheduleWords(j.schedule)}, next run ${next === undefined ? "—" : formatLocal(next)}. ${outlet}`;
}

export function receiptRow(p: Proposal, session: string, choice: WatchChoice, now: number, by: Row["created_by"]): UnclaimedRow {
	const record = p.kind === "schedule" ? p.job : p.rule;
	const id = receiptRowId(record.id);
	return { v: 3, id, lane: session, kind: "input", source: "answer", mode: "none", wake: "append", payload: { text: receiptText(id, p, choice, now), cwd: record.cwd }, created_at: stamp(now), created_by: by, attempts: 0 };
}

export type WatchAnswered =
	| { outcome: "set"; proposal: Proposal; line: string }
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
	actor: "slash" | "page";
	auditJob(op: "enable" | "remove", before: LoopJob, after: LoopJob | undefined): void;
}

const ALREADY = (was: "set up" | "cancelled"): WatchAnswered => ({ outcome: "already", was, line: `already answered: ${was}` });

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
	const when = after.kind === "schedule" ? scheduleWords(after.job.schedule) : `waits for ${previewRedacted(after.rule.condition, 60)}`;
	return { outcome: "set", proposal: after, line: `set up: ${label} · ${when} · ${optionText(after.kind, choice).slice("Set it up · ".length)}` };
}

export async function askProposal(p: Proposal, select: (title: string, options: string[]) => Promise<string | undefined>, stores: ProposalStores, ctx: AnswerContext & { pollSecs: number; home?: string }): Promise<WatchAnswered | { outcome: "still"; line: string }> {
	const plan = planOf(p);
	const options = watchOptions(plan);
	const answer = await select(askTitle(planCard(plan, { now: ctx.now(), pollSecs: ctx.pollSecs, home: ctx.home })), options);
	if (answer === undefined || !options.includes(answer)) return { outcome: "still", line: `${proposalLabel(p)} is still proposed` };
	const ref = { kind: p.kind, id: p.kind === "schedule" ? p.job.id : p.rule.id };
	return answerProposal(stores, ref, watchChoice(answer), ctx);
}
