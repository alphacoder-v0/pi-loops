/**
 * What `/triggers` prints, out of the unimportable extension so a test can read the lines a person
 * reads: the rule rows and the status block. Everything it reads is a parameter.
 */
import { projectLabel } from "./conversation-rows.ts";
import { ruleFailureMark } from "./job-health.ts";
import { plainLine, previewRedacted, capRedacted } from "./redact.ts";
import { formatLocal } from "./schedule.ts";
import { shortSessionId } from "./session-head.ts";
import { type AuditRecord, type DynamicTriggerRule, EMPTY_REPLY_OUTCOME } from "./triggers.ts";
import { timeWords } from "./job-lines.ts";
import { plural } from "./plural.ts";
import type { TriggerOutcome } from "./push.ts";

export interface RuleLinesOptions {
	/** `/triggers rules` numbers this project's rules; `--all` lists every project's with a dash. */
	numbered: boolean;
	/** The conversation listing them: a rule another conversation created says which. */
	sessionId?: string;
	cwd: string;
	home: string;
	sameProject: (a: string, b: string) => boolean;
	/** The run log folded by lane (`runHistory`): a rule whose project's checks keep failing is marked. Omitted, no rule is. */
	history?: ReadonlyMap<string, { readonly streak: number }>;
}

/**
 * One row a rule. The marks say only where the rule differs from the Watch card's first answers
 * (shown here, once): `disabled`, `every time`, `to inbox`, and when it fired. A proposal says it
 * waits for a yes, and a second line names the two commands that answer it (design 6.3). Each line
 * goes through `plainLine` as its last step, so a field added later is cleaned too.
 */
export function ruleLines(rules: readonly DynamicTriggerRule[], opts: RuleLinesOptions): string[] {
	return rules.flatMap((r, i): string[] => {
		const marks = [r.proposed ? "proposed: waits for your yes" : r.enabled ? "" : "disabled", r.fireOnce ? "" : "every time", r.promoteToChat ? "" : "to inbox", r.firedAt ? `fired ${formatLocal(Date.parse(r.firedAt))}` : ""].filter(Boolean).join(", ");
		const head = opts.numbered ? `${String(i + 1).padStart(2)}. ` : "  - ";
		const failing = opts.history ? ruleFailureMark(r, opts.history) : undefined;
		const elsewhere = opts.sameProject(r.cwd, opts.cwd) ? "" : `  (${projectLabel(r.cwd, opts.home)})`;
		const other = r.createdBy?.sessionId && r.createdBy.sessionId !== opts.sessionId ? `  (session ${shortSessionId(r.createdBy.sessionId)})` : "";
		const line = `${head}${r.id}${marks ? ` [${marks}]` : ""}${failing ? ` ${failing}` : ""} when ${previewRedacted(r.condition, 80)} -> ${previewRedacted(r.action, 80)}${elsewhere}${other}`;
		const ref = opts.numbered ? String(i + 1) : r.id;
		return r.proposed ? [line, `    /triggers enable ${ref} asks again · /triggers remove ${ref} cancels it`] : [line];
	}).map(plainLine);
}

/** `/triggers running`: its title and lines, for the runs going on this machine against the sub-agent limit. */
export function runningLines(runs: readonly { traceId: string; sourceLabel: string; eventLabel: string; startedAt: string; promptPreview: string; sessionFile?: string }[], o: { now: number; slotLimit: number }): { title: string; lines: string[] } {
	// The machine's runs, here and in the background, against the limit both use: a run
	// started by another project's job holds a slot too, and is in this list.
	return {
		title: `${runs.length ? `Running triggers (${runs.length}):` : "(no running triggers)"}  ${runs.length} of ${plural(o.slotLimit, "sub-agent slot")} in use`,
		lines: runs.flatMap((r) => {
			const secs = Math.max(0, Math.round((o.now - Date.parse(r.startedAt)) / 1000));
			const elapsed = secs < 90 ? `${secs}s` : `${Math.round(secs / 60)}m`;
			return [
				`  - ${r.traceId}  ${r.sourceLabel} / ${r.eventLabel}  running ${elapsed} (since ${formatLocal(Date.parse(r.startedAt))})`,
				`      prompt: ${previewRedacted(r.promptPreview, 120)}`,
				// The transcript is already on disk: "is it stuck or is it working" is answerable now rather than only after the run ends.
				...(r.sessionFile ? [`      watch: pi --session ${r.sessionFile}`] : []),
			];
		}),
	};
}

/** `/triggers audit`: its title and lines, for the audit rows it shows. */
export function auditLines(rows: readonly AuditRecord[]): { title: string; lines: string[] } {
	return {
		title: rows.length ? `Recent trigger audit (${rows.length}):` : "(no trigger audit entries)",
		lines: rows.flatMap((r) => {
			const lines = [`  - ${r.ts}  ${r.type}/${r.state}  trace=${r.traceId.slice(0, 8)}  ${r.sourceLabel ?? "-"} / ${r.eventLabel ?? "-"}`];
			if (r.summary) lines.push(`      ${previewRedacted(r.summary, 160)}`);
			const details = r.details as any;
			if (details?.evaluator_decision?.outcome) lines.push(`      decision: ${details.evaluator_decision.outcome}${details.evaluator_decision.permission ? `, permission: ${details.evaluator_decision.permission}` : ""}`);
			if (details?.previous_trace_id) lines.push(`      previous_trace_id: ${String(details.previous_trace_id).slice(0, 8)}`);
			if (Array.isArray(details?.matched_rule_ids) && details.matched_rule_ids.length) lines.push(`      matched: ${details.matched_rule_ids.join(", ")}`);
			if (details?.session_file) lines.push(`      transcript: pi --session ${details.session_file}`);
			return lines;
		}),
	};
}

export interface TriggerStatusInput {
	/** Now, for the last check's time (`timeWords`). */
	now: number;
	rules: readonly Pick<DynamicTriggerRule, "enabled">[];
	pollIntervalSecs: number;
	/** Whether pi-loops runs in the background: it is what checks the rules. */
	running: boolean;
	lastCheck?: { at: string; cwd: string; outcome: string };
	home: string;
	pushSources: number;
	configError?: string;
	sources: { total: number; connected: number; attention: number };
	runningCount: number;
	deduplicated: number;
	rulesFile: string;
	auditFile: string;
	persistenceError?: string;
}

/** `/triggers status`, in plain words. */
export function triggerStatusLines(i: TriggerStatusInput): string[] {
	const disabled = i.rules.filter((r) => !r.enabled).length;
	return [
		`Rules: ${i.rules.length}${disabled ? `, ${disabled} disabled` : ""}`,
		`Checks: every ${i.pollIntervalSecs}s while a rule is on, by pi-loops in the background${i.running ? "" : " — not running"}`,
		i.lastCheck ? `Last check: ${timeWords(Date.parse(i.lastCheck.at), i.now)} in ${projectLabel(i.lastCheck.cwd, i.home)} — ${i.lastCheck.outcome}` : "Last check: none yet",
		`MCP push sources: ${i.pushSources}${i.configError ? ` (config error: ${i.configError})` : ""}`,
		`Sources: ${i.sources.total}, ${i.sources.connected} connected${i.sources.attention ? `, ${i.sources.attention} need attention` : ""}`,
		`Running ${i.runningCount} · deduplicated ${i.deduplicated}`,
		`Files: ${projectLabel(i.rulesFile, i.home)}, ${projectLabel(i.auditFile, i.home)} (/triggers audit [N])`,
		...(i.persistenceError ? [`  ! ${i.persistenceError}`] : []),
	];
}

/**
 * A summary as a card in a window shows it: redacted, at most 600 characters and eight lines, each
 * line screened for what would repaint a terminal (`plainLine`). A pushed summary is a server's words
 * and a check's a model's; the last check's summary arrives as one line already (`lastChecks`).
 */
export function summaryLines(summary: string | undefined): string[] {
	return summary ? capRedacted(summary, 600).split("\n").slice(0, 8).map(plainLine) : [];
}

/**
 * The card a window shows for its project's last rule check, when that check is news: one that failed.
 * A check that found no match, matched, or ended ok with an empty reply is not; its title, its summary (`summaryLines`) and the trace
 * to look up otherwise.
 */
export function checkFailureCard(poll: { sourceLabel: string; outcome: string; summary?: string; traceId: string }): { title: string; lines: string[] } | undefined {
	if (poll.outcome === "no match" || poll.outcome === EMPTY_REPLY_OUTCOME || /^matched/.test(poll.outcome)) return undefined;
	return {
		title: `trigger ${poll.sourceLabel} FAILED (${poll.outcome})`,
		lines: [...summaryLines(poll.summary), `trace ${poll.traceId.slice(0, 8)} · /triggers audit`],
	};
}

/**
 * The card a window shows for a push it delivered into its conversation (`injectPush`): its source and
 * event, how long it took and what it cost, the rules it matched and whether it went to the chat, and
 * the summary. The event label is the MCP method a server sent, so every field is screened.
 */
export function pushCard(outcome: TriggerOutcome): { title: string; lines: string[]; level: "info" | "warning" } {
	const secs = Math.round(outcome.durationMs / 1000);
	const cost = outcome.cost ? ` · $${outcome.cost.toFixed(3)}` : "";
	const source = plainLine(outcome.trigger.sourceLabel);
	const title = outcome.ok
		? `trigger ${source} · ${plainLine(outcome.trigger.eventLabel)} · ${secs}s${cost}${outcome.matchedRules.length ? ` · matched ${outcome.matchedRules.length}` : ""}${outcome.promoted ? " · promoted to chat" : ""}`
		: `trigger ${source} FAILED · ${secs}s`;
	const lines: string[] = [];
	if (!outcome.ok) lines.push(`! ${outcome.error ? plainLine(capRedacted(outcome.error, 600)) : "unknown error"}`);
	// A rule may be a model's (new_trigger): its words are screened too.
	for (const r of outcome.matchedRules) lines.push(`• ${plainLine(r.id.slice(0, 12))} when ${plainLine(previewRedacted(r.condition, 60))} -> ${plainLine(previewRedacted(r.action, 60))}${r.fireOnce ? " (fired once, now disabled)" : ""}`);
	lines.push(...summaryLines(outcome.summary));
	lines.push(`trace ${outcome.trigger.traceId.slice(0, 8)} · /triggers audit`);
	return { title, lines, level: outcome.ok ? "info" : "warning" };
}

/** What a window says when a push it was delivering failed: the error, redacted and screened, since it can carry a server's words. */
export function pushFailedLine(error: string): string {
	return `[triggers] ${plainLine(capRedacted(error, 600))}`;
}
