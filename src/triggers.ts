/**
 * Dynamic triggers and the `Trigger` envelope every source hands the runtime, as plain data +
 * pure functions. A rule is a natural-language condition and
 * action; a periodic check (or a pushed notification) hands every enabled rule to a
 * fresh sub-agent that evaluates conditions with tools, executes matching actions and
 * reports the matched `dyn-…` ids, which the runtime marks fired.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { newId } from "./id.ts";
import { parseSchedule, stamp } from "./schedule.ts";
import { withFileLock, writeFileAtomic, appendLines, withFileLockSync } from "./lock.ts";
import { capRedacted, previewRedacted } from "./redact.ts";
import { type CommandGate, type PathGate, type Precheck, pathOnlyCondition, precheckOf } from "./gate.ts";
import { errorText } from "./error-text.ts";

/** The rules, and the lock every writer of them holds (the conversion of 0.24.2's rules too). */
export const RULES_FILE = "triggers.json";
export const RULES_LOCK = "triggers.lock";
/** The audit log's own lock: every append and the rotation that rewrites it take it, a window's and the background's. */
export const AUDIT_LOCK = "triggers-audit.lock";
export const SUMMARY_CAP_CHARS = 4096;
/** Past this the audit is halved (docs/configuration.md). */
export const AUDIT_ROTATE_BYTES = 2_000_000;
export const NO_MATCH_SENTINEL = "no dynamic trigger rule matched";
/** The outcome of a check that ended ok with an empty reply: shown where a last check is, never as a failure. */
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
	/** Project the rule belongs to; the check sub-agent runs here. */
	cwd: string;
	/** Model / thinking of the session that created the rule; the check sub-agent uses them. */
	model?: string;
	thinking?: string;
	/** Per-rule cap on the check/action sub-agent; default `[triggers] run_timeout_secs`. */
	timeoutMs?: number;
	createdBy?: { sessionId?: string };
	/**
	 * Set when the condition is only "<path> exists / appears" (src/gate.ts): each poll `stat`s the
	 * path first, and no model is asked while it is absent. Recorded at creation only; a rule with
	 * neither this nor `precheck` is model-checked as before. A command gate is set only by a
	 * proposal the person said yes to (design 3.3): each poll runs it at most once a minute, and no
	 * model is asked while it prints what the last check that did not fail saw. 0.24.2 ignores it.
	 */
	gate?: PathGate | CommandGate;
	/** The same path as 0.24.2 reads it, written beside `gate` so that a 0.24.2 process still pre-checks the rule. Read when `gate` is absent. */
	precheck?: Precheck;
	/** A watch nobody has said yes to yet (design 2.5): `enabled` is false, and only its answer sets it up. */
	proposed?: { at: string; session: string };
}

export type SourceKind = "local" | "mcp";
export type ReplacementPolicy = "drop" | "latest_replaces";

/** The boundary type between sources (periodic checker, MCP push) and the runtime. */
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
	/** Which project's rules this event is evaluated against (undefined = every project). */
	cwd?: string;
	/** How long a push waited for a free slot before this evaluation; unset when it was never held. */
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

/** A 则 inside another word (规则, 否则, 原则, 准则, 法则, 细则, 定则, 条则) is not a boundary. */
const ZE_BEFORE = "规否原准法细定条";

/** The first occurrence of the marker that is not part of another word. */
function markerIndex(text: string, marker: string): number {
	let idx = text.indexOf(marker);
	while (idx >= 0) {
		if (!(marker === "则" && ZE_BEFORE.includes(text[idx - 1] ?? ""))) return idx;
		idx = text.indexOf(marker, idx + 1);
	}
	return -1;
}

/** Where `marker` falls in the text, and whether it is a primary boundary: one with a comma or a leading "then". */
function markerSplit(text: string, lower: string, marker: string): { idx: number; marker: string } | undefined {
	const idx = markerIndex(/^[\x00-\x7f]*$/.test(marker) ? lower : text, marker);
	return idx >= 0 ? { idx, marker } : undefined;
}

/** Whether a marker with a comma or a leading "then" is a primary boundary: a "run" inside the condition (when the run finishes, run it) is not one while ", run" is. */
function primaryMarker(marker: string): boolean {
	return marker.includes(",") || marker.includes("，") || marker.startsWith(" then");
}

/** The earliest boundary in the text, primary markers first; a tie takes the longer marker. The boundary is the earliest marker in the text, not the first marker in the list: "when X, run Y, then Z" splits at ", run", not at the later "then". */
function ruleSplit(text: string, lower: string): { idx: number; marker: string } | undefined {
	for (const primary of [true, false]) {
		let split: { idx: number; marker: string } | undefined;
		for (const marker of MARKERS) {
			if (primary !== primaryMarker(marker)) continue;
			const at = markerSplit(text, lower, marker);
			if (at && (!split || at.idx < split.idx || (at.idx === split.idx && marker.length > split.marker.length))) {
				split = at;
			}
		}
		if (split) return split;
	}
	return undefined;
}

/** Split "when X, run Y" / "当 X 时，执行 Y" into condition + action. Throws on malformed input. */
export function parseTriggerRule(spec: string): ParsedTriggerRule {
	const text = spec.trim();
	if (!text) throw new Error("usage: /new-trigger <when condition, run action>");
	const split = ruleSplit(text, text.toLowerCase());
	if (!split) throw new Error("could not split the trigger into a condition and action. In normal chat, ask pi to create the trigger so the model can extract them, or use `/new-trigger if condition, then action`.");
	const condition = cleanCondition(text.slice(0, split.idx));
	const action = cleanAction(text.slice(split.idx + split.marker.length));
	if (!condition || !action) throw new Error("condition and action must both be non-empty");
	return { condition, action };
}

/** A condition as the store keeps it: no leading "when" or "if", so a row that says `when …` says it once. */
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

/** Leave compact intervals and cron expressions to the same parser that will schedule them. */
function completeSchedule(text: string): boolean {
	try {
		parseSchedule(text);
		return true;
	} catch {
		return false;
	}
}

/**
 * Whether the text asks for a fixed schedule (which belongs to cron) rather than naming an event.
 * "every hour", "每天" and the like ask for one in every position; "cron", "daily", "hourly" and
 * "weekly" also name a routine ("when the daily build fails"), so they count only whole-word and
 * only while no condition clause ("when", "if", "当", "如果") is present.
 */
export function looksLikeFixedScheduleRequest(text: string): boolean {
	const lower = text.toLowerCase();
	// The event guard runs first: a routine's name holds schedule words in either language —
	// "when the daily build fails", 当每日构建失败时 — and the failure is the event, not a time.
	if (/\b(when|whenever|if)\b/.test(lower) || lower.includes("如果") || text.startsWith("当")) return false;
	const unambiguous = ["every hour", "every day", "every week", "scheduled job", "crontab", "定时任务", "定時任務", "每小时", "每小時", "每天", "每日", "每周", "每週"];
	if (unambiguous.some((n) => lower.includes(n))) return true;
	// The words the schedule parser reads (schedule.ts): a condition carrying them is a mistyped
	// cron_create. The numbered zh step covers 每30分钟/每2小时/每2天/每2周, which the bare words miss.
	if (/每\s*\d+\s*(分钟|分鐘|(个|個)?(小时|小時)|天|日|周|週)/.test(text)) return true;
	if (text.includes("工作日") || text.includes("周末") || text.includes("週末")) return true;
	if (/\bevery\s+(morning|afternoon|evening|night|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.test(lower)) return true;
	if (/\bweekdays\b/.test(lower)) return true;
	if (/\bevery\s+\d+\s+(minutes?|hours?|days?|weeks?)\b/.test(lower)) return true;
	if (/\bin\s+\d+\s+(minutes?|hours?)\b/.test(lower)) return true;
	return /\b(cron|daily|hourly|weekly)\b/.test(lower) || completeSchedule(text);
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
	// A push that waited for a free slot is evaluated against a world that has moved on. Only the
	// rule's author knows whether that matters, so say it plainly instead of deciding for them.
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

/** Every well-formed `dyn-<32 hex>` id in the text, in order, de-duplicated. */
export function extractDynamicRuleIds(text: string): string[] {
	const out: string[] = [];
	for (const m of text.matchAll(/dyn-[0-9a-f]{32}/g)) if (!out.includes(m[0])) out.push(m[0]);
	return out;
}

/**
 * `evaluator` distinguishes the processes that check one project: a rule belongs to the session
 * that created it, so two pi windows in one repo each raise their own check and must not collapse
 * into one another when they land in the same millisecond.
 */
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
	/** Project the trigger belonged to; `/triggers audit` shows this project's rows by default. */
	cwd?: string;
	/** The state this row records; docs/triggers.md ("Promotion and audit") lists every one of them. */
	state: string;
	sourceLabel?: string;
	eventLabel?: string;
	summary?: string;
	details?: Record<string, unknown>;
}

/**
 * The path gate a rule's condition gives in `cwd`, with its precheck, or nothing when the condition is
 * not only "<path> exists". Read in the process that makes or moves the rule: `~` is that process's
 * home, which the background process started by a service manager may not share. A relative path
 * resolves in `cwd`, so a rule made, imported or moved there reads it again (`add`, an archive's
 * import, `/triggers set --cwd`).
 */
export function pathGateAt(condition: string, cwd: string): Pick<DynamicTriggerRule, "gate" | "precheck"> {
	const only = pathOnlyCondition(condition, { cwd, home: os.homedir() });
	return "gate" in only ? { gate: only.gate, precheck: precheckOf(only.gate) } : {};
}

export class TriggerStore {
	readonly dir: string;
	readonly rulesFile: string;
	readonly auditFile: string;
	private readonly lockPath: string;
	/** Last audit write that failed: the trigger still ran. */
	lastPersistenceError: string | undefined;
	onPersistenceError: ((message: string) => void) | undefined;
	/** Second sink: trigger audit is kept as session entries too, so it resumes and exports with the session. */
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
		// The pre-0.19.0 host stamp, dropped the way jobs.json drops it.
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
		// A command gate the proposal carries is the rule's gate, with no `precheck`: 0.24.2 checks such a rule with the model each poll.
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

	/** `cwd` clears that project's rules (a worktree or subdirectory counts as the same project). */
	async clear(cwd?: string, sameProject: (a: string, b: string) => boolean = (a, b) => a === b): Promise<number> {
		return this.mutate((rules) => {
			const keep = cwd ? rules.filter((r) => !sameProject(r.cwd, cwd)) : [];
			const removed = rules.length - keep.length;
			rules.splice(0, rules.length, ...keep);
			return removed;
		});
	}

	/** Patch one rule in place under the lock; undefined when it no longer exists. */
	async update(id: string, patch: (rule: DynamicTriggerRule) => void): Promise<DynamicTriggerRule | undefined> {
		return this.mutate((rules) => {
			const rule = rules.find((r) => r.id === id.trim());
			if (rule) patch(rule);
			return rule;
		});
	}

	/** A proposal is left as it is: only its answer sets it up (src/watch-plan.ts `answerProposal`). */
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

	/** fire-once rules in `ids` become disabled with `firedAt`; returns the changed rules. */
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

	/** Best effort: a failed audit write is remembered and reported, never thrown. */
	appendAudit(record: Omit<AuditRecord, "ts">): AuditRecord {
		// Capped, but the text keeps its lines: this row is the only
		// durable copy of what a check produced (`/triggers audit`, session entries, exports).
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
			// Under the lock: a line another process appends between the read and the rename is kept.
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

	/** Newest first. */
	listAudit(limit = 10, filter?: (r: AuditRecord) => boolean): AuditRecord[] {
		let text: string;
		try {
			text = fs.readFileSync(this.auditFile, "utf8");
		} catch (err: any) {
			if (err?.code !== "ENOENT") {
				// Unreadable (permissions, a directory in the way): empty audit, but say why in /triggers status.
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

/** The audit line of a rule made, set up or removed as a watch (design 2.5): `/triggers audit` shows it. */
export function auditRule(store: Pick<TriggerStore, "appendAudit">, op: "add" | "enable" | "remove", actor: string, rule: DynamicTriggerRule): void {
	store.appendAudit({ cwd: rule.cwd, type: "trigger", traceId: newTraceId(), state: op, sourceLabel: actor, eventLabel: rule.id, summary: `when ${rule.condition} -> ${rule.action}`, details: { proposed: rule.proposed ? true : undefined, enabled: rule.enabled } });
}

/**
 * Whether the rule check of run `traceId` made its inbox decision: it filed the result, or skipped
 * it as a repeat of its rule's latest new finding (`details.inbox` on its `trigger_result` row). The
 * promotion's inbox fallback and the row's dead letter then file nothing: the check's decision for
 * the run stands, whatever words the promotion wrapped the result in.
 */
export function checkDecidedFinding(audit: Pick<TriggerStore, "listAudit">, traceId: string): boolean {
	return audit.listAudit(1, (r) => r.type === "trigger_result" && r.traceId === traceId && (r.details?.inbox === "filed" || r.details?.inbox === "repeat")).length > 0;
}

export const AUDIT_USAGE = "usage: /triggers audit [N] [--all]   (N is the number of rows, default 10)";

/**
 * `/triggers audit [N] [--all]`, parsed where it can be tested: `src/pi-loops.ts` is the extension's
 * default export, so nothing can import the handler. A limit the command cannot read is refused
 * rather than silently replaced with the default, and a negative one is refused rather than handed
 * to `listAudit`, where `slice(-limit)` stops meaning "limit" and prints the file from the top.
 * `--all` lifts the project filter and may sit before or after the number.
 */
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

/**
 * The control-plane prompt gate, pre-flight part. Prompt-class tool calls (create or remove
 * a trigger, re-enable a trigger or a cron job) need a human. Sub-agents have no prompt channel
 * and are denied fail-closed; a UI-less interactive process is refused; an interactive UI gets
 * to ask. Returns the denial text, or undefined when the caller should ask.
 */
export function controlPlanePreflight(proc: { hop: number; hasUI: boolean; held?: boolean }, reason: string): string | undefined {
	// A plain job's turn in a closed conversation: the person's own turn, run where they were not.
	if (proc.held) return `${reason} requires user confirmation; this turn ran in the background with nobody to ask (fail-closed deny): report what you would have done, so it can be approved when the conversation is open`;
	if (proc.hop > 0) return `${reason} requires user confirmation; sub-agents have no control-plane prompt channel (fail-closed deny): say what you would have done in your final reply (in a loop run, as one <inbox> line), so a person sees it and can do it`;
	if (!proc.hasUI) return `${reason} requires interactive confirmation; a person can do it with the slash command`;
	return undefined;
}

/**
 * The audit rows a cron run leaves. Both the interactive extension and the headless host call these
 * — the host used to only write to `host.log`, so `/triggers audit` was blank for exactly the hours
 * nobody was watching, which is when a user most wants to know what ran.
 */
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

/**
 * Resolve an id or a unique id prefix — and, with `ordinals: true`, "<n>", the 1-based position in
 * `rules`. A number is a position in a list the caller printed, so only a caller that printed one
 * may ask for it (`/triggers`, which numbers what it shows); everywhere else, the model-facing
 * tools included, an all-digit ref resolves to nothing.
 */
export function resolveRuleRef(rules: DynamicTriggerRule[], ref: string, opts?: { ordinals?: boolean }): DynamicTriggerRule | undefined {
	const t = ref.trim();
	if (!t) return undefined;
	if (/^\d+$/.test(t)) return opts?.ordinals ? rules[Number(t) - 1] : undefined;
	const exact = rules.find((r) => r.id === t);
	if (exact) return exact;
	const hits = rules.filter((r) => r.id.startsWith(t));
	return hits.length === 1 ? hits[0] : undefined;
}
