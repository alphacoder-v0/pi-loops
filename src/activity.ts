import type { InboxEntry } from "./inbox.ts";
import { questionHeadline, ruleResultText, splitFinding } from "./inbox-card.ts";
import { failingJobs } from "./job-health.ts";
import { fitChars, redact } from "./redact.ts";
import { runCardFor, runCardsHere } from "./run-card.ts";
import type { ListedJob } from "./job-status.ts";
import type { RunRecord } from "./store.ts";
import type { AuditRecord } from "./triggers.ts";
import { isListed } from "./inbox.ts";

export const ACTIVITY_LIMIT = 100;
export const ACTIVITY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const NEW_DECISIONS_LIMIT = 20;
const ACTIVITY_TEXT_CHARS = 160;

export interface ActivityItem {
	id: string;
	kind: "run" | "rule";
	source: { id: string; name?: string; gone: boolean };
	finishedAt: string;
	ok: boolean;
	stopped: boolean;
	stoppedBy?: "person";
	findings: number;
	seconds: number;
	costUsd?: number;
	error?: string;
	warning?: string;
	text?: string;
	carded: boolean;
	inboxIds: string[];
	inChat: boolean;
	fromThisConversation: boolean;
}

export interface Attention {
	decisions: number;
	news: number;
	newDecisions: Array<{ id: string; cwd: string; headline: string }>;
	failing: Array<{ jobId: string; name?: string; streak: number; key: string }>;
	budget?: { day: string; spent: number; cap: number };
}

export interface ActivityInput {
	runs: readonly RunRecord[];
	audit: readonly AuditRecord[];
	findings: readonly InboxEntry[];
	jobs: ReadonlyMap<string, { name?: string; createdBy?: { sessionId?: string } }>;
	rules: ReadonlyMap<string, { condition: string; createdBy?: { sessionId?: string } }>;
	cwd?: string;
	inProject: (entryCwd: string, cwd: string) => boolean;
	sessionId?: string;
	sinceMs: number;
	limit?: number;
}

const clip = (text: unknown, n = ACTIVITY_TEXT_CHARS) => {
	const one = redact(typeof text === "string" ? text : "").replace(/\s+/g, " ").trim();
	return fitChars(one, n);
};
const secondsBetween = (from: string | undefined, to: string) => {
	const s = from ? Math.round((Date.parse(to) - Date.parse(from)) / 1000) : 0;
	return Number.isFinite(s) && s > 0 ? s : 0;
};

function projectMatch(cwd: string | undefined, inProject: (entryCwd: string, cwd: string) => boolean): (entryCwd: unknown) => boolean {
	const known = new Map<string, boolean>();
	return (entryCwd) => {
		if (cwd === undefined) return true;
		if (typeof entryCwd !== "string") return false;
		let yes = known.get(entryCwd);
		if (yes === undefined) known.set(entryCwd, (yes = inProject(entryCwd, cwd)));
		return yes;
	};
}

export function activityFrom(input: ActivityInput): { items: ActivityItem[]; more: number; failed: number } {
	const here = projectMatch(input.cwd, input.inProject);
	const recent = (at: string | undefined) => typeof at === "string" && Date.parse(at) >= input.sinceMs;
	const items: ActivityItem[] = [];
	for (const r of input.runs) {
		if (!r.stateful || typeof r.runId !== "string" || !recent(r.finishedAt) || !here(r.cwd)) continue;
		const job = input.jobs.get(r.jobId);
		items.push({
			id: r.runId,
			kind: "run",
			source: { id: String(r.jobId), name: job?.name ?? (typeof r.jobName === "string" ? r.jobName : undefined), gone: !job },
			finishedAt: r.finishedAt,
			ok: r.ok === true,
			stopped: !!r.aborted,
			...(r.stoppedBy === "person" ? { stoppedBy: "person" as const } : {}),
			findings: typeof r.findings === "number" ? r.findings : 0,
			seconds: secondsBetween(r.startedAt, r.finishedAt),
			...(typeof r.usage?.cost === "number" && r.usage.cost ? { costUsd: r.usage.cost } : {}),
			...(!r.ok && r.error ? { error: clip(r.error) } : {}),
			...(r.warning ? { warning: clip(r.warning) } : {}),
			carded: runCardFor(r) === "card",
			inboxIds: [],
			inChat: runCardFor(r) === "card" && runCardsHere([r], { sessionId: input.sessionId, inProject: here }).length > 0,
			fromThisConversation: !!input.sessionId && r.forSession === input.sessionId,
		});
	}
	const started = new Map<string, string>();
	const inChat = new Set<string>();
	for (const a of input.audit) {
		if (a.type === "trigger_result" && a.state === "running") started.set(a.traceId, a.ts);
		if (a.type === "trigger_promotion" && (a.state === "promoted" || a.state === "appended")) inChat.add(a.traceId);
	}
	const filed = new Map<string, InboxEntry[]>();
	for (const f of input.findings) if (typeof f.source === "string" && f.source.startsWith("trigger:")) filed.set(f.run_id, [...(filed.get(f.run_id) ?? []), f]);
	for (const a of input.audit) {
		if (a.type !== "trigger_result" || a.sourceLabel !== "local:dynamic" || typeof a.traceId !== "string" || !recent(a.ts) || !here(a.cwd)) continue;
		const matched = Array.isArray(a.details?.matched_rule_ids) ? (a.details.matched_rule_ids as unknown[]).filter((id): id is string => typeof id === "string") : [];
		if (!(a.state === "failed" || (a.state === "completed" && matched.length))) continue;
		const ruleId = matched[0] ?? "";
		const rule = ruleId ? input.rules.get(ruleId) : undefined;
		const findings = filed.get(a.traceId) ?? [];
		const cost = typeof a.details?.cost_usd === "number" ? a.details.cost_usd : 0;
		items.push({
			id: a.traceId,
			kind: "rule",
			source: { id: ruleId, ...(rule ? { name: clip(rule.condition, 80) } : {}), gone: !!ruleId && !rule },
			finishedAt: a.ts,
			ok: a.state === "completed",
			stopped: false,
			findings: findings.length,
			seconds: secondsBetween(started.get(a.traceId), a.ts),
			...(cost ? { costUsd: cost } : {}),
			...(a.state === "failed" ? { error: clip(a.summary) || "the check failed" } : { text: clip(ruleResultText(typeof a.summary === "string" ? a.summary : "")) }),
			carded: false,
			inboxIds: findings.map((f) => f.id),
			inChat: inChat.has(a.traceId),
			fromThisConversation: !!input.sessionId && rule?.createdBy?.sessionId === input.sessionId,
		});
	}
	items.sort((x, y) => y.finishedAt.localeCompare(x.finishedAt));
	const limit = input.limit ?? ACTIVITY_LIMIT;
	return { items: items.slice(0, limit), more: Math.max(0, items.length - limit), failed: items.filter((i) => !i.ok && !i.stopped).length };
}

export function attentionFrom(input: {
	findings: readonly InboxEntry[];
	jobs: readonly ListedJob[];
	cwd?: string;
	inProject: (entryCwd: string, cwd: string) => boolean;
	budget?: { spent: number; cap: number; over: boolean };
	day: string;
}): Attention {
	const fresh = input.findings.filter(isListed);
	const inHere = projectMatch(input.cwd, input.inProject);
	const here = fresh.filter((f) => !f.cwd || inHere(f.cwd));
	const decisions = fresh.filter((f) => f.kind === "checkpoint");
	return {
		decisions: here.filter((f) => f.kind === "checkpoint").length,
		news: here.filter((f) => f.kind !== "checkpoint").length,
		newDecisions: decisions
			.slice(-NEW_DECISIONS_LIMIT)
			.reverse()
			.map((f) => ({ id: f.id, cwd: f.cwd, headline: clip(f.ask ? questionHeadline(f.ask) : splitFinding(clip(f.text, 500), "checkpoint").headline, 120) })),
		failing: failingJobs([...input.jobs]).map((j) => ({ jobId: j.id, ...(j.name ? { name: j.name } : {}), streak: j.status.streak, key: `${j.id}:${j.status.runs - j.status.streak}` })),
		...(input.budget?.over ? { budget: { day: input.day, spent: input.budget.spent, cap: input.budget.cap } } : {}),
	};
}

export function machineWide(a: Attention): Pick<Attention, "newDecisions" | "failing" | "budget"> {
	return { newDecisions: a.newDecisions, failing: a.failing, ...(a.budget ? { budget: a.budget } : {}) };
}
