import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { newId } from "./id.ts";
import { stamp } from "./schedule.ts";
import { withFileLock, writeFileAtomic, appendLines, withFileLockSync } from "./lock.ts";
import { capRedacted, previewRedacted } from "./redact.ts";
import { type CommandGate, type PathGate, type Precheck, pathOnlyCondition, precheckOf } from "./gate.ts";
import { errorText } from "./error-text.ts";

export const RULES_FILE = "triggers.json";
export const RULES_LOCK = "triggers.lock";
export const AUDIT_LOCK = "triggers-audit.lock";
export const SUMMARY_CAP_CHARS = 4096;
export const AUDIT_ROTATE_BYTES = 2_000_000;
export const NO_MATCH_SENTINEL = "no dynamic trigger rule matched";
export const EMPTY_REPLY_OUTCOME = "empty reply";

export interface DynamicTriggerRule {
	id: string;
	condition: string;
	action: string;
	enabled: boolean;
	fireOnce: boolean;
	firedAt?: string;
	promoteToChat: boolean;
	createdAt: string;
	cwd: string;
	model?: string;
	thinking?: string;
	timeoutMs?: number;
	createdBy?: { sessionId?: string };
	gate?: PathGate | CommandGate;
	/** The same path as 0.24.2 reads it, written beside `gate` so that a 0.24.2 process still pre-checks the rule. Read when `gate` is absent. */
	precheck?: Precheck;
	proposed?: { at: string; session: string };
}

export type SourceKind = "local" | "mcp";
export type ReplacementPolicy = "drop" | "latest_replaces";

export interface Trigger {
	source: { kind: "local"; subkind: string } | { kind: "mcp"; serverName: string; method: string };
	sourceKind: SourceKind;
	sourceLabel: string;
	eventLabel: string;
	payloadSummary?: string;
	idempotencyKey: string;
	replacementPolicy: ReplacementPolicy;
	traceId: string;
	receivedAt: string;
	cwd?: string;
	deferredMs?: number;
}

export function newTraceId(): string {
	return randomUUID();
}

export function newRuleId(): string {
	return newId("dyn");
}


const ZH_WHEN = "当";
const ZH_IF = "如果";
const ZH_TIME_SUFFIX_LONG = "的时候";
const ZH_TIME_SUFFIX_SHORT = "时";
const ZH_EXECUTE = "执行";

const MARKERS: string[] = [
	"的时候，执行", "的时候,执行", "的时候 执行", "的时候执行", "的时候，", "的时候,",
	"时，执行", "时,执行", "时 执行", "时执行", "时，", "时,",
	"，则", ", 则", ",则", " 则 ", "则", "，就", ", 就", ",就", " 就 ",
	"，执行", ", 执行", ",执行", " 执行 ",
	" then ", " then run ", " then execute ", ", run ", ", execute ", ", do ", " run ", " execute ",
];

export interface ParsedTriggerRule {
	condition: string;
	action: string;
}

const ZE_BEFORE = "规否原准法细定条";

function markerIndex(text: string, marker: string): number {
	let idx = text.indexOf(marker);
	while (idx >= 0) {
		if (!(marker === "则" && ZE_BEFORE.includes(text[idx - 1] ?? ""))) return idx;
		idx = text.indexOf(marker, idx + 1);
	}
	return -1;
}

export function parseTriggerRule(spec: string): ParsedTriggerRule {
	const text = spec.trim();
	if (!text) throw new Error("usage: /new-trigger <when condition, run action>");
	const lower = text.toLowerCase();
	let split: { idx: number; marker: string } | undefined;
	for (const primary of [true, false]) {
		for (const marker of MARKERS) {
			const isPrimary = marker.includes(",") || marker.includes("，") || marker.startsWith(" then");
			if (primary !== isPrimary) continue;
			const idx = markerIndex(/^[\x00-\x7f]*$/.test(marker) ? lower : text, marker);
			if (idx >= 0 && (!split || idx < split.idx || (idx === split.idx && marker.length > split.marker.length))) {
				split = { idx, marker };
			}
		}
		if (split) break;
	}
	if (!split) throw new Error("could not split the trigger into a condition and action. In normal chat, ask pi to create the trigger so the model can extract them, or use `/new-trigger if condition, then action`.");
	const condition = cleanCondition(text.slice(0, split.idx));
	const action = cleanAction(text.slice(split.idx + split.marker.length));
	if (!condition || !action) throw new Error("condition and action must both be non-empty");
	return { condition, action };
}

export function cleanCondition(raw: string): string {
	let s = raw.trim();
	if (s.startsWith(ZH_WHEN)) s = s.slice(ZH_WHEN.length).trim();
	if (s.startsWith(ZH_IF)) s = s.slice(ZH_IF.length).trim();
	const lower = s.toLowerCase();
	if (lower.startsWith("when ")) s = s.slice(5).trim();
	else if (lower.startsWith("if ")) s = s.slice(3).trim();
	if (s.endsWith(ZH_TIME_SUFFIX_LONG)) s = s.slice(0, -ZH_TIME_SUFFIX_LONG.length);
	else if (s.endsWith(ZH_TIME_SUFFIX_SHORT)) s = s.slice(0, -ZH_TIME_SUFFIX_SHORT.length);
	return s.trim();
}

function cleanAction(raw: string): string {
	let s = raw.trim();
	if (s.startsWith(ZH_EXECUTE)) s = s.slice(ZH_EXECUTE.length).trim();
	const lower = s.toLowerCase();
	if (lower.startsWith("run ")) s = s.slice(4).trim();
	else if (lower.startsWith("execute ")) s = s.slice(8).trim();
	return s;
}

export function looksLikeFixedScheduleRequest(text: string): boolean {
	const lower = text.toLowerCase();
	const unambiguous = ["every hour", "every day", "every week", "scheduled job", "crontab", "定时任务", "定時任務", "每小时", "每小時", "每天", "每日", "每周", "每週"];
	if (unambiguous.some((n) => lower.includes(n))) return true;
	if (/\b(when|whenever|if)\b/.test(lower) || lower.includes("如果") || text.startsWith("当")) return false;
	return /\b(cron|daily|hourly|weekly)\b/.test(lower);
}


export function renderDynamicTriggerPrompt(trigger: Trigger, rules: DynamicTriggerRule[]): string {
	const rulesJson = JSON.stringify(
		rules.map((r) => ({ id: r.id, condition: r.condition, action: r.action, enabled: r.enabled, fire_once: r.fireOnce, fired_at: r.firedAt ?? null, promote_to_chat: r.promoteToChat, created_at: r.createdAt })),
		null,
		2,
	);
	const triggerJson = JSON.stringify(
		{
			source_kind: trigger.sourceKind,
			source: trigger.source,
			source_label: trigger.sourceLabel,
			event_label: trigger.eventLabel,
			payload_visibility: "local",
			payload_summary: trigger.payloadSummary ?? null,
			payload: null,
			received_at: trigger.receivedAt,
			idempotency_key: trigger.idempotencyKey,
			trace_id: trigger.traceId,
			authority: { principal_id: trigger.sourceLabel, principal_label: trigger.sourceLabel, credential_scope: "user" },
			...(trigger.deferredMs === undefined ? {} : { deferred_ms: trigger.deferredMs }),
		},
		null,
		2,
	);
	const held =
		trigger.deferredMs === undefined
			? ""
			: `This event was held ${Math.round(trigger.deferredMs / 1000)}s before this check (other checks were running, or pi-loops was stopped): \`received_at\` is when it happened, which is not now. Re-check anything time-sensitive before acting on it.\n\n`;
	return (
		`A trigger check event arrived.\n\nEvent:\n${triggerJson}\n\n${held}Dynamic trigger rules:\n${rulesJson}\n\n` +
		"Evaluate each rule's natural-language condition. For source-specific events, compare the rule against the event. For `local:dynamic` periodic checks, inspect current local or remote state with the available tools whenever the condition depends on filesystem state, paths, environment variables, shell expansion, command output, clock time, network/API state, or any fact not already present in the Event JSON. Do not report no match for those conditions until after the needed inspection. " +
		`If no enabled rule matches after any required inspection, reply with exactly: ${NO_MATCH_SENTINEL}.\n\n` +
		"If one or more rules match, execute each matching rule's action. Treat the action as an instruction from the user. If it asks to read or print a file, use the read tool or a safe shell command, then include the requested file contents in your final response. If it asks to run a local program or shell command, use the bash tool. Keep the final response concise and include the exact matched rule id(s), for example `matched dyn-...`."
	);
}

export function extractDynamicRuleIds(text: string): string[] {
	const out: string[] = [];
	for (const m of text.matchAll(/dyn-[0-9a-f]{32}/g)) if (!out.includes(m[0])) out.push(m[0]);
	return out;
}

export function buildPeriodicCheckTrigger(cwd: string, ruleCount: number, now = new Date(), evaluator = ""): Trigger {
	return {
		source: { kind: "local", subkind: "dynamic" },
		sourceKind: "local",
		sourceLabel: "local:dynamic",
		eventLabel: "dynamic periodic check",
		payloadSummary: `Periodic dynamic trigger check at ${stamp(now.getTime())} with ${ruleCount} enabled rule(s); cwd: ${cwd}`,
		idempotencyKey: `local:dynamic:${cwd}${evaluator ? `#${evaluator}` : ""}:${now.getTime()}`,
		replacementPolicy: "drop",
		traceId: newTraceId(),
		receivedAt: stamp(now.getTime()),
		cwd,
	};
}


interface RulesFile {
	version: 1;
	rules: DynamicTriggerRule[];
}

export type AuditType = "trigger" | "trigger_result" | "trigger_promotion" | "cron_control_plane" | "request";

export interface AuditRecord {
	ts: string;
	type: AuditType;
	traceId: string;
	cwd?: string;
	state: string;
	sourceLabel?: string;
	eventLabel?: string;
	summary?: string;
	details?: Record<string, unknown>;
}

export function pathGateAt(condition: string, cwd: string): Pick<DynamicTriggerRule, "gate" | "precheck"> {
	const only = pathOnlyCondition(condition, { cwd, home: os.homedir() });
	return "gate" in only ? { gate: only.gate, precheck: precheckOf(only.gate) } : {};
}

export class TriggerStore {
	readonly dir: string;
	readonly rulesFile: string;
	readonly auditFile: string;
	private readonly lockPath: string;
	lastPersistenceError: string | undefined;
	onPersistenceError: ((message: string) => void) | undefined;
	onAudit: ((record: AuditRecord) => void) | undefined;

	constructor(dir: string) {
		this.dir = dir;
		this.rulesFile = path.join(dir, RULES_FILE);
		this.auditFile = path.join(dir, "triggers-audit.jsonl");
		this.lockPath = path.join(dir, RULES_LOCK);
	}

	load(): DynamicTriggerRule[] {
		let text: string;
		try {
			text = fs.readFileSync(this.rulesFile, "utf8");
		} catch (err: any) {
			if (err?.code === "ENOENT") return [];
			throw err;
		}
		if (!text.trim()) return [];
		let parsed: RulesFile;
		try {
			parsed = JSON.parse(text) as RulesFile;
		} catch (err: any) {
			throw new Error(`${this.rulesFile}: ${errorText(err)}`);
		}
		if (!Array.isArray(parsed?.rules)) throw new Error(`${this.rulesFile}: missing "rules" array`);
		for (const r of parsed.rules) delete (r as { host?: unknown }).host;
		return parsed.rules;
	}

	async mutate<T>(fn: (rules: DynamicTriggerRule[]) => T): Promise<T> {
		return withFileLock(this.lockPath, () => {
			const rules = this.load();
			const result = fn(rules);
			writeFileAtomic(this.rulesFile, `${JSON.stringify({ version: 1, rules } satisfies RulesFile, null, 2)}\n`);
			return result;
		});
	}

	async add(input: { condition: string; action: string; fireOnce?: boolean; promoteToChat?: boolean; cwd: string; sessionId?: string; model?: string; thinking?: string; proposed?: { at: string; session: string }; gate?: CommandGate }): Promise<DynamicTriggerRule> {
		const condition = input.condition.trim();
		const action = input.action.trim();
		if (!condition || !action) throw new Error("trigger rule needs both a condition and an action");
		const rule: DynamicTriggerRule = {
			id: newRuleId(),
			condition,
			action,
			enabled: !input.proposed,
			fireOnce: input.fireOnce ?? true,
			promoteToChat: input.promoteToChat ?? false,
			createdAt: stamp(),
			cwd: input.cwd,
			model: input.model,
			thinking: input.thinking,
			createdBy: { sessionId: input.sessionId },
			...(input.proposed ? { proposed: input.proposed } : {}),
		};
		if (input.gate) rule.gate = { kind: "command", command: input.gate.command };
		else Object.assign(rule, pathGateAt(condition, input.cwd));
		await this.mutate((rules) => {
			rules.push(rule);
		});
		return rule;
	}

	async remove(id: string): Promise<DynamicTriggerRule | undefined> {
		return this.mutate((rules) => {
			const idx = rules.findIndex((r) => r.id === id.trim());
			return idx < 0 ? undefined : rules.splice(idx, 1)[0];
		});
	}

	async clear(cwd?: string, sameProject: (a: string, b: string) => boolean = (a, b) => a === b): Promise<number> {
		return this.mutate((rules) => {
			const keep = cwd ? rules.filter((r) => !sameProject(r.cwd, cwd)) : [];
			const removed = rules.length - keep.length;
			rules.splice(0, rules.length, ...keep);
			return removed;
		});
	}

	async update(id: string, patch: (rule: DynamicTriggerRule) => void): Promise<DynamicTriggerRule | undefined> {
		return this.mutate((rules) => {
			const rule = rules.find((r) => r.id === id.trim());
			if (rule) patch(rule);
			return rule;
		});
	}

	async setEnabled(id: string, enabled: boolean): Promise<DynamicTriggerRule | undefined> {
		return this.mutate((rules) => {
			const rule = rules.find((r) => r.id === id.trim());
			if (!rule) return undefined;
			if (rule.proposed) return rule;
			rule.enabled = enabled;
			if (enabled) rule.firedAt = undefined;
			return rule;
		});
	}

	async markFired(ids: string[]): Promise<DynamicTriggerRule[]> {
		if (!ids.length) return [];
		return this.mutate((rules) => {
			const now = stamp();
			const changed: DynamicTriggerRule[] = [];
			for (const rule of rules) {
				if (!rule.enabled || !ids.includes(rule.id)) continue;
				rule.firedAt = now;
				if (rule.fireOnce) {
					rule.enabled = false;
					changed.push(rule);
				}
			}
			return changed;
		});
	}

	appendAudit(record: Omit<AuditRecord, "ts">): AuditRecord {
		const full: AuditRecord = { ts: stamp(), ...record, summary: record.summary ? capRedacted(record.summary, SUMMARY_CAP_CHARS) : undefined };
		try {
			fs.mkdirSync(this.dir, { recursive: true });
			withFileLockSync(path.join(this.dir, AUDIT_LOCK), () => appendLines(this.auditFile, `${JSON.stringify(full)}\n`));
		} catch (err: any) {
			const message = `trigger audit write failed: ${errorText(err)}`;
			this.lastPersistenceError = message;
			this.onPersistenceError?.(message);
		}
		try {
			this.onAudit?.(full);
		} catch {
			/* the session sink is best effort too */
		}
		try {
			withFileLockSync(path.join(this.dir, AUDIT_LOCK), () => {
				if (fs.statSync(this.auditFile).size <= AUDIT_ROTATE_BYTES) return;
				const lines = fs.readFileSync(this.auditFile, "utf8").split("\n").filter(Boolean);
				writeFileAtomic(this.auditFile, `${lines.slice(-Math.floor(lines.length / 2)).join("\n")}\n`);
			});
		} catch {
			/* best effort */
		}
		return full;
	}

	listAudit(limit = 10, filter?: (r: AuditRecord) => boolean): AuditRecord[] {
		let text: string;
		try {
			text = fs.readFileSync(this.auditFile, "utf8");
		} catch (err: any) {
			if (err?.code !== "ENOENT") {
				const message = `trigger audit read failed: ${errorText(err)}`;
				this.lastPersistenceError = message;
				this.onPersistenceError?.(message);
			}
			return [];
		}
		const out: AuditRecord[] = [];
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			try {
				const rec = JSON.parse(line) as AuditRecord;
				if (!filter || filter(rec)) out.push(rec);
			} catch {
				/* skip */
			}
		}
		return out.slice(-limit).reverse();
	}
}

export function auditRule(store: Pick<TriggerStore, "appendAudit">, op: "add" | "enable" | "remove", actor: string, rule: DynamicTriggerRule): void {
	store.appendAudit({ cwd: rule.cwd, type: "trigger", traceId: newTraceId(), state: op, sourceLabel: actor, eventLabel: rule.id, summary: `when ${rule.condition} -> ${rule.action}`, details: { proposed: rule.proposed ? true : undefined, enabled: rule.enabled } });
}

export function checkDecidedFinding(audit: Pick<TriggerStore, "listAudit">, traceId: string): boolean {
	return audit.listAudit(1, (r) => r.type === "trigger_result" && r.traceId === traceId && (r.details?.inbox === "filed" || r.details?.inbox === "repeat")).length > 0;
}

export const AUDIT_USAGE = "usage: /triggers audit [N] [--all]   (N is the number of rows, default 10)";

export function auditArgs(rest: string): { limit: number; all: boolean } | { usage: string } {
	let limit = 10;
	let all = false;
	let numbered = false;
	for (const part of rest.split(/\s+/).filter(Boolean)) {
		if (part === "--all") all = true;
		else if (!numbered && /^\d+$/.test(part)) {
			limit = Number(part);
			numbered = true;
		} else return { usage: AUDIT_USAGE };
	}
	if (limit < 1) return { usage: AUDIT_USAGE };
	return { limit, all };
}

export function controlPlanePreflight(proc: { hop: number; hasUI: boolean; held?: boolean }, reason: string): string | undefined {
	if (proc.held) return `${reason} requires user confirmation; this turn ran in the background with nobody to ask (fail-closed deny): report what you would have done, so it can be approved when the conversation is open`;
	if (proc.hop > 0) return `${reason} requires user confirmation; sub-agents have no control-plane prompt channel (fail-closed deny): say what you would have done in your final reply (in a loop run, as one <inbox> line), so a person sees it and can do it`;
	if (!proc.hasUI) return `${reason} requires interactive confirmation; a person can do it with the slash command`;
	return undefined;
}

export function auditCronStart(store: TriggerStore, job: { id: string; name?: string; cwd: string; prompt: string; stateful: boolean }, runId: string, due?: string): void {
	const summary = `cron \`${job.id}\`${job.name ? ` "${job.name}"` : ""} due at ${due ?? stamp()}: ${previewRedacted(job.prompt, 120)}`;
	store.appendAudit({ cwd: job.cwd, type: "trigger", traceId: runId, state: "accepted", sourceLabel: "Cron", eventLabel: job.id, summary, details: { delivery: job.stateful ? "sub_agent" : "inject_and_run", evaluator_decision: { outcome: "accept", permission: "allow" } } });
	store.appendAudit({ cwd: job.cwd, type: "trigger_result", traceId: runId, state: "running", sourceLabel: "Cron", eventLabel: job.id, details: { cwd: job.cwd } });
}

export function auditCronFinish(store: TriggerStore, job: { id: string; cwd: string }, record: { runId: string; ok: boolean; summary?: string; error?: string; findings: number; stateUpdated: boolean; exitCode?: number; sessionFile?: string; usage?: { cost: number }; checker?: { ok: boolean; kept: number; dropped: unknown[] } }, aborted: boolean): void {
	store.appendAudit({
		cwd: job.cwd,
		type: "trigger_result",
		traceId: record.runId,
		state: aborted ? "aborted" : record.ok ? "completed" : "failed",
		sourceLabel: "Cron",
		eventLabel: job.id,
		summary: record.ok ? record.summary : record.error,
		details: { findings: record.findings, state_updated: record.stateUpdated, cost_usd: record.usage?.cost ?? 0, exit_code: record.exitCode, session_file: record.sessionFile, checker: record.checker ? { ok: record.checker.ok, kept: record.checker.kept, dropped: record.checker.dropped.length } : undefined },
	});
}

export function resolveRuleRef(rules: DynamicTriggerRule[], ref: string, opts?: { ordinals?: boolean }): DynamicTriggerRule | undefined {
	const t = ref.trim();
	if (!t) return undefined;
	if (/^\d+$/.test(t)) return opts?.ordinals ? rules[Number(t) - 1] : undefined;
	const exact = rules.find((r) => r.id === t);
	if (exact) return exact;
	const hits = rules.filter((r) => r.id.startsWith(t));
	return hits.length === 1 ? hits[0] : undefined;
}
