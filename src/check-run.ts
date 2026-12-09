import * as path from "node:path";
import { createHash } from "node:crypto";
import { realpathish } from "./paths.ts";
import { capRedacted, previewRedacted, redact } from "./redact.ts";
import { type RunnerResult, type SubagentRunner, failedRun } from "./runner.ts";
import { type ResolvedCap, resolveCap } from "./ask.ts";
import type { JobStore, RunRecord } from "./store.ts";
import type { Inbox } from "./inbox.ts";
import { checkLane, parseLane } from "./lane.ts";
import { stamp } from "./schedule.ts";
import type { GateClocks } from "./clock.ts";
import {
	EMPTY_REPLY_OUTCOME,
	SUMMARY_CAP_CHARS,
	type DynamicTriggerRule,
	type Trigger,
	type TriggerStore,
	checkDecidedFinding,
	extractDynamicRuleIds,
	renderDynamicTriggerPrompt,
} from "./triggers.ts";
import { errorText } from "./error-text.ts";

export const EMPTY_CHECK_REPLY = "(the check's reply was empty)";

export type PromoteTarget = "chat" | "queued" | "inbox" | "collapsed";

export interface GateLet {
	prechecked?: string[];
	events?: string[];
	seen?: { rule: string; digest: string; at: string }[];
}

export function triggerSessionKey(cwd: string): string {
	const real = realpathish(cwd || "unknown");
	const base = path.basename(real).replace(/[^A-Za-z0-9._-]/g, "_") || "unknown";
	const digest = createHash("sha256").update(real).digest("hex").slice(0, 8);
	return `triggers-${base}-${digest}`;
}

export function checkSessionDir(jobs: Pick<JobStore, "sessionDirFor">, cwd: string): string {
	return jobs.sessionDirFor(triggerSessionKey(cwd));
}

export function checkCap(cwd: string, rules: readonly Pick<DynamicTriggerRule, "timeoutMs" | "model" | "thinking">[], runTimeoutMs?: number): ResolvedCap {
	const withModel = rules.find((r) => r.model);
	const timeoutMs = rules.reduce((max, r) => Math.max(max, r.timeoutMs ?? 0), 0) || runTimeoutMs;
	return resolveCap({ cwd, ...(withModel?.model ? { model: withModel.model } : {}), ...(withModel?.thinking ? { thinking: withModel.thinking } : {}), timeoutMs }, runTimeoutMs);
}

export const TRIGGER_SESSIONS_KEPT = 40;

export function promotionBody(trigger: Trigger, summary: string): string {
	return `[Trigger ${trigger.traceId}] ${capRedacted(summary, SUMMARY_CAP_CHARS)}`;
}

export function promotionSummaryBody(trigger: Trigger, summary: string): string {
	return capRedacted(`[Trigger ${trigger.traceId}] ${trigger.sourceLabel} fired ${trigger.eventLabel}.\nResult: ${summary}`, SUMMARY_CAP_CHARS);
}

export async function promotionToInbox(inbox: Pick<Inbox, "appendOnce">, audit: Pick<TriggerStore, "listAudit">, content: string, trigger: { sourceLabel: string; traceId: string }, where: { cwd: string; sessionId?: string }): Promise<void> {
	if (checkDecidedFinding(audit, trigger.traceId)) return;
	const source = `trigger:${trigger.sourceLabel}`;
	await inbox.appendOnce({ source, text: content.replace(/^\[Trigger [^\]]+\]\s*/, ""), run_id: trigger.traceId, job_id: trigger.sourceLabel, cwd: where.cwd, session_id: where.sessionId, lane: checkLane(where.cwd) }, { run_id: trigger.traceId, source });
}

export function byCreator(rules: readonly DynamicTriggerRule[]): Map<string | undefined, DynamicTriggerRule[]> {
	const out = new Map<string | undefined, DynamicTriggerRule[]>();
	for (const r of rules) out.set(r.createdBy?.sessionId, [...(out.get(r.createdBy?.sessionId) ?? []), r]);
	return out;
}

export function envelopeOf(trigger: Trigger): Record<string, unknown> {
	return { idempotency_key: capRedacted(trigger.idempotencyKey, 256), replacement_policy: trigger.replacementPolicy, received_at: trigger.receivedAt };
}

export interface CheckDeps {
	readonly runner: SubagentRunner;
	readonly rules: Pick<TriggerStore, "markFired" | "appendAudit">;
	readonly jobs: Pick<JobStore, "sessionDirFor" | "pruneSessions" | "appendRunOnce">;
	readonly inbox?: Pick<Inbox, "appendOnce" | "pinnedTranscripts">;
	readonly clock: GateClocks;
	readonly promote: (content: string, trigger: Trigger, forSession?: string) => PromoteTarget | Promise<PromoteTarget>;
	readonly session: { readonly sessionId?: string; readonly cwd: string; readonly model?: string; readonly thinking?: string };
	readonly hop: number;
	readonly runTimeoutMs?: number;
	readonly log: (message: string) => void;
	readonly now: () => number;
}

export interface CheckInput {
	readonly trigger: Trigger;
	readonly rules: readonly DynamicTriggerRule[];
	readonly gates?: GateLet;
	readonly signal: AbortSignal;
	readonly run: { readonly id: string; readonly row?: string; readonly cause: "check" | "push"; readonly since?: string };
}

export interface CheckOutcome {
	readonly state: "no_rules" | "completed" | "failed" | "aborted";
	readonly ok: boolean;
	readonly matchedRules: readonly DynamicTriggerRule[];
	readonly summary: string;
	readonly error?: string;
	readonly cost: number;
	readonly promoted: boolean;
	readonly sessionFile?: string;
	readonly record?: RunRecord;
}

const RECORD_SUMMARY_CHARS = 200;

export async function runCheck(deps: CheckDeps, input: CheckInput): Promise<CheckOutcome> {
	const { trigger, rules, gates, signal } = input;
	const cwd = trigger.cwd ?? deps.session.cwd;
	if (!rules.length) {
		deps.rules.appendAudit({ cwd, type: "trigger_result", traceId: trigger.traceId, state: "no_rules", sourceLabel: trigger.sourceLabel, eventLabel: trigger.eventLabel, summary: trigger.payloadSummary, details: { delivery: "sub_agent", ...envelopeOf(trigger) } });
		return { state: "no_rules", ok: true, matchedRules: [], summary: "no enabled dynamic trigger rules", cost: 0, promoted: false };
	}
	const startedAt = stamp(deps.now());
	const prompt = renderDynamicTriggerPrompt(trigger, [...rules]);
	deps.rules.appendAudit({ cwd, type: "trigger_result", traceId: trigger.traceId, state: "running", sourceLabel: trigger.sourceLabel, eventLabel: trigger.eventLabel, details: { rule_count: rules.length, cwd, ...(gates?.prechecked?.length ? { prechecked: gates.prechecked } : {}), ...(gates?.events?.length ? { events: gates.events } : {}), ...envelopeOf(trigger) } });

	const cap = checkCap(cwd, rules, deps.runTimeoutMs);
	const model = cap.model ?? deps.session.model;
	const thinking = cap.thinking ?? deps.session.thinking;
	const lane = checkLane(cwd);
	let result: RunnerResult;
	try {
		const guard = lane === undefined ? undefined : { lane, origin: { source: `trigger:${trigger.sourceLabel}`, run_id: trigger.traceId, cwd, who: `the check of ${path.basename(cwd) || cwd}` }, cap };
		result = await deps.runner({ cwd, prompt, model, thinking, timeoutMs: cap.timeoutMs, signal, sessionDir: checkSessionDir(deps.jobs, cwd), hop: deps.hop + 1, parentSessionId: deps.session.sessionId, parentCwd: deps.session.cwd, kind: "trigger", traceId: trigger.traceId, ...(guard ? { guard } : {}) });
	} catch (err: any) {
		result = failedRun(errorText(err));
	}
	deps.jobs.pruneSessions(triggerSessionKey(cwd), TRIGGER_SESSIONS_KEPT, lane === undefined ? undefined : deps.inbox?.pinnedTranscripts({ lane }, checkSessionDir(deps.jobs, cwd)));

	const summary = result.text.trim();
	const matchedIds = extractDynamicRuleIds(summary);
	const matchedRules = rules.filter((r) => matchedIds.includes(r.id));
	if (matchedRules.length) await deps.rules.markFired(matchedRules.map((r) => r.id));
	const quiet = result.ok && matchedRules.length === 0;
	const aborted = signal.aborted;
	const state = aborted ? "aborted" : result.ok ? "completed" : "failed";
	let inboxDecision: "filed" | "repeat" | undefined;
	let filed = 0;
	if (result.ok && matchedRules.length && deps.inbox) {
		const source = `trigger:${trigger.sourceLabel}`;
		for (const [forSession, group] of byCreator(matchedRules)) {
			try {
				const there = await deps.inbox.appendOnce({ source, text: summary, run_id: trigger.traceId, job_id: group[0].id, cwd, session_id: forSession, lane, transcript: result.sessionFile, transcript_id: result.sessionId }, { run_id: trigger.traceId, source, session_id: forSession }, { unlessRepeat: true });
				if (there.run_id === trigger.traceId) filed++;
				inboxDecision = there.run_id === trigger.traceId ? "filed" : (inboxDecision ?? "repeat");
			} catch (err: any) {
				deps.log(`trigger ${trigger.traceId.slice(0, 8)}: inbox append failed: ${errorText(err)}`);
			}
		}
	}
	deps.rules.appendAudit({
		cwd,
		type: "trigger_result",
		traceId: trigger.traceId,
		state,
		sourceLabel: trigger.sourceLabel,
		eventLabel: trigger.eventLabel,
		summary: result.ok ? summary || EMPTY_CHECK_REPLY : result.errorMessage,
		details: { delivery: "sub_agent", matched_rule_ids: matchedRules.map((r) => r.id), named_rule_ids: matchedIds, quiet, cost_usd: result.usage.cost, exit_code: result.exitCode, session_file: result.sessionFile, ...(inboxDecision ? { inbox: inboxDecision } : {}), ...envelopeOf(trigger) },
	});
	const record = lane === undefined ? undefined : writeRecord(deps, input, { lane, cwd, startedAt, result, model, aborted, filed, said: summary });
	if (result.ok && !aborted)
		for (const seen of gates?.seen ?? []) {
			try {
				deps.clock.seeGate(seen.rule, { digest: seen.digest, at: seen.at });
			} catch (err: any) {
				deps.log(`rule ${seen.rule}: its gate's seen reading was not written: ${errorText(err)}`);
			}
		}

	let promoted = false;
	const promoteRules = matchedRules.filter((r) => r.promoteToChat);
	if (result.ok && promoteRules.length) {
		for (const [forSession, group] of byCreator(promoteRules)) {
			const target = await deps.promote(promotionSummaryBody(trigger, summary), trigger, forSession);
			promoted ||= target !== "inbox";
			deps.rules.appendAudit({ cwd, type: "trigger_promotion", traceId: trigger.traceId, state: target === "inbox" ? "redirected" : "promoted", sourceLabel: trigger.sourceLabel, eventLabel: trigger.eventLabel, summary, details: { prefix_injected: true, rule_ids: group.map((r) => r.id), to: target, template_name: "default", ...envelopeOf(trigger) } });
		}
	} else if (result.ok && matchedRules.length) {
		deps.rules.appendAudit({ cwd, type: "trigger_promotion", traceId: trigger.traceId, state: "skipped", sourceLabel: trigger.sourceLabel, eventLabel: trigger.eventLabel, details: { reason: "no matched rule has promote_to_chat", ...envelopeOf(trigger) } });
	}
	return { state, ok: result.ok, matchedRules, summary, ...(result.ok ? {} : { error: result.errorMessage }), cost: result.usage.cost, promoted, sessionFile: result.sessionFile, ...(record ? { record } : {}) };
}

function writeRecord(deps: CheckDeps, input: CheckInput, done: { lane: string; cwd: string; startedAt: string; result: RunnerResult; model: string | undefined; aborted: boolean; filed: number; said: string }): RunRecord | undefined {
	const { result, aborted } = done;
	const ok = result.ok && !aborted;
	const fresh: RunRecord = {
		runId: input.run.id,
		jobId: done.lane,
		stateful: false,
		cwd: done.cwd,
		pid: process.pid,
		startedAt: done.startedAt,
		finishedAt: stamp(deps.now()),
		ok,
		...(ok || aborted ? {} : { error: redact(result.errorMessage ?? "unknown error") }),
		findings: done.filed,
		droppedFindings: 0,
		stateUpdated: false,
		model: result.model ?? done.model,
		usage: result.usage,
		...(done.said ? { summary: Array.from(redact(done.said)).slice(0, RECORD_SUMMARY_CHARS).join("") } : {}),
		sessionId: result.sessionId,
		sessionFile: result.sessionFile,
		cause: input.run.cause,
		...(input.run.row ? { row: input.run.row } : {}),
		...(aborted ? { aborted: true as const } : {}),
	};
	let found: RunRecord | undefined;
	try {
		const written = deps.jobs.appendRunOnce((records) => {
			const since = input.run.since === undefined ? -Infinity : Date.parse(input.run.since);
			found = records.find((r) => r.runId === fresh.runId && Date.parse(r.startedAt) >= since);
			return found ? undefined : fresh;
		});
		return written ?? found;
	} catch (err: any) {
		deps.log(`trigger ${input.trigger.traceId.slice(0, 8)}: its run record was not written: ${errorText(err)}`);
		return undefined;
	}
}

export interface LastPoll {
	at: string;
	cwd: string;
	outcome: string;
	traceId: string;
	sourceLabel: string;
	eventLabel: string;
	summary: string;
}

export function lastChecks(records: readonly RunRecord[]): LastPoll[] {
	const newest = new Map<string, RunRecord>();
	for (const record of records) {
		if (record.cause !== "check" || parseLane(record.jobId)?.kind !== "check") continue;
		const seen = newest.get(record.jobId);
		if (!seen || record.finishedAt >= seen.finishedAt) newest.set(record.jobId, record);
	}
	return [...newest.values()].map((record) => {
		const matched = extractDynamicRuleIds(record.summary ?? "").length;
		const outcome = record.aborted ? "aborted" : !record.ok ? "failed" : matched ? `matched ${matched}` : record.summary ? "no match" : EMPTY_REPLY_OUTCOME;
		return { at: record.finishedAt, cwd: record.cwd, outcome, traceId: record.runId, sourceLabel: "local:dynamic", eventLabel: "dynamic periodic check", summary: previewRedacted(record.ok ? record.summary || EMPTY_CHECK_REPLY : (record.error ?? ""), 160) };
	});
}
