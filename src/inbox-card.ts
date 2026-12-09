import * as path from "node:path";
import { deadLetterParts } from "./engine.ts";
import { loopLabel } from "./job-lines.ts";
import { type StepRefusal, answerRowId, answerStatus, fromScheduledPrompt, scheduledPromptWords } from "./ask.ts";
import type { InboxEntry, InboxStatus } from "./inbox.ts";
import { type LaneId, parseLane } from "./lane.ts";
import { INBOX_TEXT_MAX_CHARS, capChars } from "./protocol.ts";
import { cardText, redact, screenText } from "./redact.ts";
import type { Row } from "./requests.ts";
import type { RunRecord } from "./store.ts";
import { type SessionLease, windowRuns } from "./lease.ts";
import { formatLocal } from "./schedule.ts";

export interface InboxCard {
	id: string;
	kind: "decision" | "news";
	status: InboxStatus;
	headline: string;
	body?: string;
	waits?: string;
	ifNot?: string;
	question?: { tool: string; command?: string; reason: string };
	verified: boolean;
	verifiedReason?: string;
	origin: "loop" | "rule" | "undelivered";
	loop?: { id: string; name?: string; label: string };
	rule?: { id: string; condition?: string };
	source: string;
	cwd: string;
	createdAt: string;
	runId: string;
	sessionId?: string;
	hasTranscript: boolean;
	fromThisConversation: boolean;
	re?: string;
}

export interface CardContext {
	here?: string;
	loopName(jobId: string): string | undefined;
	ruleCondition?(ruleId: string): string | undefined;
	transcript?(entry: InboxEntry): string | undefined;
}

export function findingTranscript(entry: Pick<InboxEntry, "source" | "transcript" | "run_id">, runs: readonly Pick<RunRecord, "runId" | "sessionFile">[]): string | undefined {
	if (entry.source.startsWith("trigger:")) return undefined;
	return entry.transcript ?? (entry.run_id === undefined ? undefined : runs.find((r) => r.runId === entry.run_id)?.sessionFile);
}

const RULE_CONDITION_CHARS = 80;

const WAITS = /(^|\s)·\s*waits:/i;
const IF_NOT = /\s·\s*if not:/i;
const HEADLINE_MAX_CHARS = 200;

export function splitFinding(text: string, kind: InboxEntry["kind"]): Pick<InboxCard, "headline" | "body" | "waits" | "ifNot"> {
	if (kind === "checkpoint") {
		const at = WAITS.exec(text);
		if (!at) return { headline: text };
		const headline = text.slice(0, at.index).trim();
		if (!headline) return { headline: text };
		const rest = text.slice(at.index + at[0].length);
		const cut = IF_NOT.exec(rest);
		const waits = (cut ? rest.slice(0, cut.index) : rest).trim();
		const ifNot = cut ? rest.slice(cut.index + cut[0].length).trim() : "";
		return { headline, ...(waits ? { waits } : {}), ...(ifNot ? { ifNot } : {}) };
	}
	const end = /[.!?](?=\s)|[。！？]/.exec(text);
	if (!end || end.index >= HEADLINE_MAX_CHARS) return { headline: text };
	const headline = text.slice(0, end.index + 1).trim();
	const body = text.slice(end.index + 1).trim();
	return body ? { headline, body } : { headline };
}

const MATCHED_TOKEN = /^\s*`?matched`?\s+`?dyn-[0-9a-f]{32}`?(?:\s*(?:,|and)\s*`?dyn-[0-9a-f]{32}`?)*\s*[.:;,!—–-]*\s*/i;

export function ruleResultText(text: string): string {
	const rest = text.replace(MATCHED_TOKEN, "");
	return rest || text;
}

export function questionHeadline(ask: NonNullable<InboxEntry["ask"]>): string {
	return cardText(ask.title) || "a run asks";
}

function questionParts(entry: InboxEntry, ask: NonNullable<InboxEntry["ask"]>, ctx: CardContext): Pick<InboxCard, "headline" | "waits" | "ifNot" | "question"> {
	const { tool, command, reason } = ask.call;
	const who = answerWho(entry, ask.lane, ctx.loopName);
	return {
		headline: questionHeadline(ask),
		question: { tool: cardText(tool), ...(command !== undefined ? { command: cardText(command) } : {}), reason: cardText(reason) },
		waits: `${fromScheduledPrompt(ask.lane, entry.job_id) ? scheduledPromptWords(who) : who} went on without it`,
		ifNot: "it stays undone",
	};
}

export function inboxCard(entry: InboxEntry, ctx: CardContext): InboxCard | undefined {
	if (!entry.id || !entry.text) return undefined;
	const text = capChars(cardText(entry.text), INBOX_TEXT_MAX_CHARS);
	const origin = entry.source.startsWith("trigger:") ? "rule" : deadLetterParts(entry) ? "undelivered" : "loop";
	const loopId = origin === "loop" ? entry.job_id : undefined;
	const loopName = loopId ? ctx.loopName(loopId) : undefined;
	const ruleId = origin === "rule" && entry.job_id?.startsWith("dyn-") ? entry.job_id : undefined;
	const condition = ruleId ? ctx.ruleCondition?.(ruleId) : undefined;
	return {
		id: entry.id,
		kind: entry.ask || entry.kind === "checkpoint" ? "decision" : "news",
		status: entry.status,
		...(entry.ask ? questionParts(entry, entry.ask, ctx) : splitFinding(origin === "rule" ? ruleResultText(text) : text, entry.kind)),
		verified: entry.verified === true,
		...(entry.verified_reason ? { verifiedReason: redact(screenText(entry.verified_reason)) } : {}),
		origin,
		...(loopId ? { loop: { ...(loopName === undefined ? { id: loopId, label: loopLabel({ id: loopId }) } : { id: loopId, name: loopName, label: loopLabel({ id: loopId, name: loopName }) }) } } : {}),
		...(ruleId ? { rule: condition ? { id: ruleId, condition: capChars(redact(screenText(condition)).replace(/\s+/g, " "), RULE_CONDITION_CHARS - 1) } : { id: ruleId } } : {}),
		source: entry.source,
		cwd: entry.cwd,
		createdAt: entry.created_at,
		runId: entry.run_id,
		...(entry.session_id ? { sessionId: entry.session_id } : {}),
		hasTranscript: !!(ctx.transcript ? ctx.transcript(entry) : findingTranscript(entry, [])),
		fromThisConversation: !!entry.session_id && entry.session_id === ctx.here,
		...(entry.re === undefined ? {} : { re: entry.re }),
	};
}

export function cardsOf(entries: readonly InboxEntry[], ctx: CardContext): InboxCard[] {
	const cards = entries.flatMap((e) => inboxCard(e, ctx) ?? []);
	return [...cards.filter((c) => c.kind === "decision"), ...cards.filter((c) => c.kind === "news")];
}

export function newestCards<C extends { kind: string }>(cards: readonly C[], max: number): C[] {
	const decisions = cards.filter((c) => c.kind === "decision");
	const news = cards.filter((c) => c.kind !== "decision");
	const keptDecisions = decisions.slice(Math.max(0, decisions.length - max));
	const room = max - keptDecisions.length;
	return [...keptDecisions, ...news.slice(Math.max(0, news.length - room))];
}

const CLAUSE_INDENT = "       ";

export function cardOrigin(card: Pick<InboxCard, "loop" | "source">): string {
	return card.loop ? card.loop.label : card.source;
}

export function cardLines(card: InboxCard, head: string, meta: string): string[] {
	const mark = `${card.kind === "decision" ? "⚑ " : ""}${card.verified ? "✓ " : ""}`;
	const title = card.body === undefined ? card.headline : `${card.headline}${/[。！？]$/.test(card.headline) ? "" : " "}${card.body}`;
	const lines = [`${head}${mark}${title}${meta}`];
	if (card.question?.command !== undefined) lines.push(`${CLAUSE_INDENT}command: ${card.question.command}`);
	if (card.question) lines.push(`${CLAUSE_INDENT}why it asks: ${card.question.reason}`);
	if (card.waits !== undefined) lines.push(`${CLAUSE_INDENT}waiting on: ${card.waits}`);
	if (card.ifNot !== undefined) lines.push(`${CLAUSE_INDENT}if you don't: ${card.ifNot}`);
	return lines;
}

export function questionActions(n: number): string {
	return `${CLAUSE_INDENT}/inbox claim ${n} runs it once · /inbox dismiss ${n} [reason] says no`;
}

export interface ThreadRow<T> {
	entry: T;
	reply: boolean;
	listed: boolean;
}

export function threads<T extends { id: string; re?: string }>(listed: readonly T[], all: readonly T[] = []): ThreadRow<T>[] {
	const ids = new Set(listed.map((e) => e.id));
	const known = new Map([...all, ...listed].map((e) => [e.id, e]));
	const rootOf = (e: T): string | undefined => {
		const root = e.re === undefined || e.re === e.id ? undefined : known.get(e.re);
		return root && root.re === undefined ? root.id : undefined;
	};
	const replies = new Map<string, T[]>();
	for (const e of listed) {
		const root = rootOf(e);
		if (root) replies.set(root, [...(replies.get(root) ?? []), e]);
	}
	const rows: ThreadRow<T>[] = [];
	const shown = new Set<string>();
	const thread = (root: T, listedRoot: boolean): void => {
		shown.add(root.id);
		rows.push({ entry: root, reply: false, listed: listedRoot });
		for (const reply of replies.get(root.id) ?? []) rows.push({ entry: reply, reply: true, listed: true });
	};
	for (const e of listed) {
		const root = rootOf(e);
		if (root === undefined) thread(e, true);
		else if (!ids.has(root) && !shown.has(root)) thread(known.get(root)!, false);
	}
	return rows;
}

export function threadOrder<T extends { id: string; re?: string }>(listed: readonly T[], all: readonly T[] = []): T[] {
	return threads(listed, all).flatMap((row) => (row.listed ? [row.entry] : []));
}

const REPLY_INDENT = "    ";

export function threadedLines<T>(rows: readonly ThreadRow<T>[], line: (entry: T, n: number | undefined) => string[]): string[] {
	let n = 0;
	return rows.flatMap((row) => {
		const lines = line(row.entry, row.listed ? ++n : undefined);
		return row.reply ? lines.map((l) => `${REPLY_INDENT}${l}`) : lines;
	});
}

export function inboxListLines(
	entries: readonly InboxEntry[],
	o: {
		numbered: boolean;
		thread?: { all: readonly InboxEntry[] };
		here?: string;
		loopName: (jobId: string) => string | undefined;
		projectOf: (cwd: string) => string;
		answerLine?: (e: InboxEntry) => string | undefined;
	},
): string[] {
	const ctx = { here: o.here, loopName: o.loopName };
	const rows = o.thread ? threads(entries, o.thread.all) : entries.map((entry) => ({ entry, reply: false, listed: true }));
	return threadedLines(rows, (e, n) => {
		if (n === undefined) return contextLine(e);
		const lines = entryLines(e, n - 1);
		const said = o.answerLine?.(e);
		return said && lines.length ? [...lines, `       ${said}`] : lines;
	});
	function contextLine(e: InboxEntry): string[] {
		const card = inboxCard(e, ctx);
		return card ? cardLines(card, `  [${e.status}] `, `  (${screenText(o.projectOf(e.cwd))}, ${screenText(cardOrigin(card))})`).slice(0, 1) : [];
	}
	function entryLines(e: InboxEntry, i: number): string[] {
		const card = inboxCard(e, ctx);
		if (!card) return [];
		const when = formatLocal(Date.parse(e.created_at));
		const why = e.dismiss_reason ? ` — dismissed: ${e.dismiss_reason}` : "";
		const where = `${screenText(o.projectOf(e.cwd))}, ${screenText(cardOrigin(card))}`;
		if (!o.numbered) return cardLines(card, `  [${e.status}] `, `${why}  (${where})`);
		const lines = cardLines(card, `  ${i + 1}. [${e.id.slice(0, 12)}] `, `  (${where}, ${when})`);
		return card.question && e.status === "new" ? [...lines, questionActions(i + 1)] : lines;
	}
}

export function cardLine(card: InboxCard, head: string, meta: string): string {
	const [first, ...clauses] = cardLines(card, "", "");
	return `${head}${first}${clauses.map((c) => ` · ${c.trim()}`).join("")}${meta}`;
}

export const DISMISS_CHIPS = ["Not a bug", "Already fixed", "Duplicate", "Too noisy", "Not now"] as const;

export const DECISION_CHIPS = ["Wrong call", "Not now", "I'll do it myself", "Not needed"] as const;

export type DismissOutcome = { told: "loop"; loop: string } | { told: "nobody"; why: "loop-gone" | "rule" } | { told: "silent" };

export function dismissOutcome(entry: Pick<InboxEntry, "job_id">, loop: { id: string; name?: string } | undefined, reason?: string): DismissOutcome {
	if (!reason?.trim()) return { told: "silent" };
	if (loop) return { told: "loop", loop: loopLabel(loop) };
	return { told: "nobody", why: entry.job_id?.startsWith("cron-") ? "loop-gone" : "rule" };
}

export function dismissTail(outcome: DismissOutcome): string {
	if (outcome.told === "loop") return ` — ${outcome.loop} is told why on its next run`;
	if (outcome.told === "nobody") return outcome.why === "loop-gone" ? " — the loop that reported it is gone, so nobody is told" : " — a trigger reported it, and a trigger keeps no notes, so nobody is told";
	return "";
}

export function dismissLine(outcome: DismissOutcome): string {
	if (outcome.told === "loop") return `Dismissed. Your reason goes to ${outcome.loop}'s next run.`;
	if (outcome.told === "nobody") return outcome.why === "loop-gone" ? "Dismissed. The loop that reported it is gone, so nobody is told." : "Dismissed. A rule reported it and keeps no notes, so nobody is told.";
	return "Dismissed.";
}

export function answerWho(finding: Pick<InboxEntry, "cwd" | "job_id">, lane: LaneId | undefined, loopName: (jobId: string) => string | undefined): string {
	const parsed = lane === undefined ? undefined : parseLane(lane);
	const jobId = parsed?.kind === "loop" ? parsed.id.slice(1) : parsed?.kind === "check" ? undefined : finding.job_id;
	if (parsed?.kind === "check") return `the check of ${screenText(path.basename(finding.cwd) || finding.cwd)}`;
	if (jobId) return screenText(loopName(jobId) ?? jobId);
	return "its conversation";
}

const CONVERSATION_YES = "Approved. It runs in this conversation after the current turn.";

const MAY_HAVE_RUN = "The command may or may not have run.";

export interface AnswerReads {
	rows(lane: LaneId): readonly Row[];
	runSummary(runId: string): string | undefined;
	lease(lane: string): SessionLease | undefined;
}

export function questionWindowOpen(finding: InboxEntry, lease: AnswerReads["lease"]): boolean {
	const lane = finding.ask?.lane;
	if (lane === undefined || parseLane(lane)?.kind !== "conversation") return false;
	let holder;
	try {
		holder = lease(lane)?.holder;
	} catch {
		return false;
	}
	return windowRuns(holder);
}

export function answerLineFrom(finding: InboxEntry, read: AnswerReads): string | undefined {
	let row: Row | undefined;
	if (finding.answer?.state === "pending" && finding.lane !== undefined) {
		try {
			row = read.rows(finding.lane).find((r) => r.id === answerRowId(finding.id));
		} catch {
			row = undefined;
		}
	}
	const summary = finding.answer?.state === "done" ? read.runSummary(finding.answer.run.id) : undefined;
	return answerLine(finding, row, summary, questionWindowOpen(finding, read.lease));
}

export function answerLine(finding: InboxEntry, row?: Row, summary?: string, conversationOpen = false): string | undefined {
	if (finding.status === "claimed" && finding.answer === undefined && finding.answered_by === undefined) return "Claimed before the upgrade.";
	const status = answerStatus(finding, row);
	if (!status) return undefined;
	const why = cardText(status.why ?? "");
	switch (status.status) {
		case "pending":
			if (why) return `Waiting to run: ${why}`;
			return conversationOpen && finding.ask && parseLane(finding.ask.lane)?.kind === "conversation" ? CONVERSATION_YES : "Waiting to run";
		case "started":
			return "Running";
		case "done": {
			const first = cardText(summary?.split("\n").find((line) => line.trim()) ?? "").trim();
			return first ? `Done · ${first}` : "Done";
		}
		case "unfinished":
			return `Started and did not finish (${why}).${finding.ask ? ` ${status.ending ?? MAY_HAVE_RUN}` : ""}`;
		case "not_run":
			return `Not run (${why})`;
		case "cli":
			return "Claimed from the command line. Nothing ran";
	}
}

export const CANCELLED_LINE = "Cancelled. The question is open again";

export function cancelRefusal(refusal: StepRefusal): string {
	if (refusal.refused === "missing") return "there is no such finding";
	if (refusal.refused === "state" && refusal.state === "started") return "it has already started: stop it instead";
	if (refusal.refused === "state" && (refusal.state === "done" || refusal.state === "unfinished" || refusal.state === "not_run")) return "it has already ended";
	return "it has no queued answer to cancel";
}

export type BackgroundOff = "stopped" | "env-off" | "auto-off";

export const BACKGROUND_OFF_WHY: Readonly<Record<BackgroundOff, string>> = {
	stopped: "it was stopped by hand",
	"env-off": "PI_LOOPS_HOST=off is set",
	"auto-off": "[host] auto = false in config.toml",
};

export function backgroundOff(facts: { stopped: boolean; envOff: boolean; auto: boolean }): BackgroundOff | undefined {
	if (facts.stopped) return "stopped";
	if (facts.envOff) return "env-off";
	if (!facts.auto) return "auto-off";
	return undefined;
}

export function yesWaitsForBackground(off?: BackgroundOff): string {
	const why = off === undefined ? "" : ` It does not run now: ${BACKGROUND_OFF_WHY[off]}.`;
	const start = off === "env-off" ? "Unset PI_LOOPS_HOST, then run pi-loops start (or /pi-loops start) to start it." : "Run pi-loops start (or /pi-loops start) to start it.";
	return `It runs once pi-loops runs in the background.${why} ${start}`;
}

export function yesTerminalLine(said: { said: "Y1"; finding: InboxEntry } | { said: "Y2"; finding: InboxEntry; why: string }, who: string, background: boolean, here?: string, off?: BackgroundOff): string {
	if (said.said === "Y2") return `${said.why}; nothing runs`;
	if (said.finding.ask && here !== undefined && said.finding.ask.lane === here && parseLane(here)?.kind === "conversation") return "approved: it runs in this conversation after the current turn, with this one command allowed.";
	const waits = background ? "" : ` ${yesWaitsForBackground(off)}`;
	if (said.finding.ask) return `approved: ${who} resumes the run that asked, with this one command allowed.${waits} A card comes here when it ends.`;
	return `claimed: ${who} picks this up in the run that reported it, in the background.${waits} A card comes here when it ends.`;
}

export function clearPageLine(dismissed: number, left: number): string {
	const q = left === 1 ? "; 1 question still waits for its answer" : left > 1 ? `; ${left} questions still wait for their answers` : "";
	if (!dismissed) return left ? `Nothing to clear${q}.` : "Nothing new to clear.";
	return `Cleared ${dismissed}${q}.`;
}

export function clearLeftTail(questions: number): string {
	if (!questions) return "";
	return `; left ${questions} question${questions === 1 ? "" : "s"} for you to answer: /inbox claim <n> or /inbox dismiss <n>`;
}

export function yesPageLine(said: { said: "Y1"; finding: InboxEntry; queued?: boolean } | { said: "Y2"; finding: InboxEntry; why: string }, who: string, transcriptKept: boolean, conversationOpen = false): string {
	if (said.said === "Y2") return `Not run (${said.why})`;
	if (said.finding.ask) return answerLine(said.finding, undefined, undefined, conversationOpen) ?? "Waiting to run";
	if (said.queued === false) return "Your yes is saved, but its run could not be queued. pi-loops queues it again on its next tick.";
	return transcriptKept ? "Running in the background, in the run that reported it." : `Running in the background. The run's transcript is gone, so ${who} starts from the finding's text.`;
}

export function noQuestionLine(surface: "terminal" | "page", who: string, lane?: LaneId): string {
	if (lane !== undefined && parseLane(lane)?.kind === "conversation") return surface === "terminal" ? `said no: ${who} is told in this conversation; the same command is refused for 14 days` : `You said no. ${who} is told in this conversation, and the same command is refused for 14 days.`;
	return surface === "terminal" ? `said no: ${who} is told why on its next run; the same command is refused for 14 days` : `You said no. ${who} is told on its next run, and the same command is refused for 14 days.`;
}

export const SETTLE_NO = "No, do not run it";
export const SETTLE_YES = "Yes, run it once";

function settleAsker(entry: Pick<InboxEntry, "cwd" | "job_id">, lane: LaneId, loopName: (jobId: string) => string | undefined): string {
	const who = answerWho(entry, lane, loopName);
	return fromScheduledPrompt(lane, entry.job_id) ? `"${cardText(who)}"` : cardText(who);
}

export function settleQuestion(entry: InboxEntry & { ask: NonNullable<InboxEntry["ask"]> }, loopName: (jobId: string) => string | undefined): { title: string; options: [string, string] } {
	const { tool, command, reason } = entry.ask.call;
	const asker = settleAsker(entry, entry.ask.lane, loopName);
	const who = fromScheduledPrompt(entry.ask.lane, entry.job_id) ? `The scheduled prompt ${asker}` : asker.charAt(0).toUpperCase() + asker.slice(1);
	const lines = ["Allow this once?", `${who} asked to run ${cardText(tool)}: ${cardText(reason).replace(/\.$/, "")}.`];
	if (command !== undefined) lines.push(cardText(command));
	lines.push("It went on without it. Yes runs it once in a new turn. No refuses the same command for 14 days. Esc leaves the question open (/inbox).");
	return { title: lines.join("\n"), options: [SETTLE_NO, SETTLE_YES] };
}

export function settleYesLine(entry: Pick<InboxEntry, "cwd" | "job_id">, lane: LaneId, loopName: (jobId: string) => string | undefined): string {
	return `queued: your yes to ${settleAsker(entry, lane, loopName)} runs after the current turn`;
}

export function settleNoLine(entry: Pick<InboxEntry, "cwd" | "job_id">, lane: LaneId, loopName: (jobId: string) => string | undefined): string {
	return noQuestionLine("terminal", settleAsker(entry, lane, loopName), lane);
}

export function shellClaimOfQuestion(id: string, who: string): string {
	return `inbox entry ${id} is a question from ${who}, and a claim from a shell allows no command: answer it on the page or in pi with /inbox`;
}
