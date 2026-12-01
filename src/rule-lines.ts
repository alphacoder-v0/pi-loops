/**
 * What `/triggers` prints, out of the unimportable extension so a test can read the lines a person
 * reads: the rule rows and the status block. Everything it reads is a parameter.
 */
import { projectLabel } from "./conversation-rows.ts";
import { ruleFailureMark } from "./job-health.ts";
import { plainLine, previewRedacted } from "./redact.ts";
import { formatLocal } from "./schedule.ts";
import { shortSessionId } from "./session-head.ts";
import type { DynamicTriggerRule } from "./triggers.ts";
import { timeWords } from "./job-lines.ts";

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
