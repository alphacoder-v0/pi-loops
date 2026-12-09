import type { AddArgs } from "./args.ts";
import { QUIET_MARK_AFTER, SIGNAL_WINDOW_MS, loopSignal } from "./job-signal.ts";
import { formatWait, queuedPrompt, type QueuedPrompt, runningRun } from "./engine.ts";
import { type ListedJob, listedJob, listedJobs } from "./job-status.ts";
import { gateFields, statusField, statusWord, toolsWords, wakeFields } from "./job-lines.ts";
import { gateCommandWhy, gateShown } from "./gate.ts";
import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import * as path from "node:path";
import { Type, type TSchema } from "typebox";
import { plainLine, previewRedacted } from "./redact.ts";
import { computeNext, formatSchedule, nextRunAt, parseSchedule, stamp } from "./schedule.ts";
import type { SessionSnapshot } from "./job-owner.ts";
import { removeJob, switchJob } from "./stores.ts";
import type { Stores } from "./stores.ts";
import type { RunList } from "./run-list.ts";
import { MAX_PROMPT_BYTES, type JobStore, type LoopJob, type RunRecord, owningSessionId, resolveJobRef } from "./store.ts";
import { newId } from "./id.ts";
import type { RequestStore, Row } from "./requests.ts";
import type { Inbox } from "./inbox.ts";
import { jobNameFrom } from "./job-name.ts";
import { asleepNote, ownerSession, runsSomewhere, whereRuns, type OwnerView } from "./job-owner.ts";
import { inProject } from "./inbox.ts";
import { plural } from "./plural.ts";
import { sameProject, withinProject } from "./paths.ts";
import { type TriggerStore, auditRule, cleanCondition, controlPlanePreflight, looksLikeFixedScheduleRequest, parseTriggerRule, resolveRuleRef, type DynamicTriggerRule } from "./triggers.ts";
import { PI_BUILTIN_TOOL_NAMES } from "./mcp.ts";
import { capWords } from "./guard.ts";
import { WATCH_ASK_HEAD } from "./watch-plan.ts";
import { type ClockStore, WAKE_NOTE_MAX, WAKE_RUNS_PER_DAY, decideWake, wakeSetText } from "./clock.ts";
import { errorText } from "./error-text.ts";

export interface ControlPlaneRequest {
	label: string;
	tool: string;
	reason: string;
	preview: string;
	args?: unknown;
}

export interface ToolHost {
	stores: Stores;
	runs?: RunList;
	rules: TriggerStore;
	pollSecs(): number;
	session(): SessionSnapshot;
	owner(): OwnerView;
	createJob(input: CreateJobInput, scope?: JobScope): Promise<LoopJob>;
	cronControlAudit(op: "add" | "enable" | "disable" | "remove", actor: "slash" | "tool" | "sub-agent", before?: LoopJob, after?: LoopJob): string;
	confirmTool(ctx: ExtensionContext, req: ControlPlaneRequest, atHop: number): Promise<string | undefined>;
	refreshBadge(): void;
	ensureHost?(): void;
	scheduledTurn?(): boolean;
}

export type ConfirmTurn = { kind: "person" } | { kind: "scheduled"; seated: boolean };

export async function confirmControlPlane(ctx: Pick<ExtensionContext, "hasUI" | "ui">, req: ControlPlaneRequest, atHop: number, turn: ConfirmTurn): Promise<string | undefined> {
	const denied = controlPlanePreflight({ hop: atHop, hasUI: ctx.hasUI || turn.kind === "scheduled" }, req.label);
	if (denied) return denied;
	if (turn.kind === "scheduled") return turn.seated ? undefined : `nobody answered in time: ${req.label}`;
	const argsHash = createHash("sha256").update(JSON.stringify(req.args ?? null)).digest("hex").slice(0, 12);
	ctx.ui.notify(`approval required: ${req.label}`, "info");
	const card = [`Action: ${req.label}`, `Tool: ${req.tool}`, `Reason: ${req.reason}`, `Args hash: ${argsHash}`, `Preview: ${previewRedacted(req.preview, 200)}`].join("\n");
	const yes = await ctx.ui.confirm("Control-plane approval required", card);
	ctx.ui.notify(yes ? `approved control-plane action: ${req.label}` : `denied control-plane action: ${req.label} (denied by user)`, "info");
	return yes ? undefined : `user declined: ${req.label}`;
}

const TARGET_IDS_SHOWN = 5;

export function controlTarget(host: Pick<ToolHost, "stores" | "rules">, tool: string, input: unknown, cwd: string): string | undefined {
	const params = (input ?? {}) as { ref?: unknown; id?: unknown; all?: unknown };
	if (tool === "cron_remove" || tool === "set_cron_job_state") {
		const job = typeof params.ref === "string" ? resolveJobRefScoped(jobsOf(host).load(), params.ref, cwd) : undefined;
		if (!job) return "no job matches";
		const when = job.schedule.kind === "once" ? "once" : formatSchedule(job.schedule);
		return `job ${job.id} "${job.name ?? job.id}" ${when}`;
	}
	if (tool === "remove_trigger" && params.all === true) {
		const ids = host.rules.load().filter((r) => sameProject(r.cwd, cwd)).map((r) => r.id).sort();
		if (ids.length <= TARGET_IDS_SHOWN) return `${plural(ids.length, "rule")}${ids.length ? `: ${ids.join(", ")}` : ""}`;
		const digest = createHash("sha256").update(ids.join("\n")).digest("hex").slice(0, 12);
		return `${plural(ids.length, "rule")}: ${ids.slice(0, TARGET_IDS_SHOWN).join(", ")}, … (all ids sha256 ${digest})`;
	}
	if (tool === "remove_trigger" || tool === "set_trigger_state") {
		const rule = typeof params.id === "string" ? resolveRuleRefScoped(host.rules.load(), params.id, cwd) : undefined;
		return rule ? `rule ${rule.id}` : "no rule matches";
	}
	return undefined;
}

type ToolStoresHost = Pick<ToolHost, "stores">;
const jobsOf = (host: ToolStoresHost): JobStore => host.stores.jobs;
const requestsOf = (host: ToolStoresHost): RequestStore => host.stores.requests;
const inboxOf = (host: ToolStoresHost): Inbox => host.stores.inbox;
const ownerOf = (host: Pick<ToolHost, "owner">) => host.owner();

export interface CreateJobInput {
	schedule: LoopJob["schedule"];
	prompt: string;
	stateful: boolean;
	name?: string;
	cwd?: string;
	model?: string;
	thinking?: string;
	tools?: string[];
	timeoutMs?: number;
	catchUp?: boolean;
	verify?: boolean;
	checkerModel?: string;
	recipe?: string;
	proposed?: { at: string; session: string };
	gate?: { kind: "command"; command: string };
}

export function jobInputOf(parsed: AddArgs): CreateJobInput {
	return {
		schedule: parsed.schedule,
		prompt: parsed.prompt,
		stateful: parsed.stateful,
		name: parsed.name,
		cwd: parsed.cwd,
		model: parsed.model,
		thinking: parsed.thinking,
		tools: parsed.tools,
		timeoutMs: parsed.timeoutMs,
		catchUp: parsed.catchUp,
		verify: parsed.verify,
		checkerModel: parsed.checkerModel,
		...(parsed.gate !== undefined ? { gate: { kind: "command" as const, command: parsed.gate } } : {}),
	};
}

export interface JobScope {
	parentSessionId?: string;
	parentCwd?: string;
	projectOwned?: true;
}

function resolveJobCwd(sessionCwd: string, cwd: string | undefined): string {
	if (!sessionCwd && !cwd) throw new Error("no project directory for this job: pass cwd");
	if (!sessionCwd && !path.isAbsolute(cwd!)) throw new Error(`this job needs an absolute directory: there is no project to resolve "${cwd}" against`);
	return cwd ? path.resolve(sessionCwd || process.cwd(), cwd) : path.resolve(sessionCwd);
}

export function resolveRuleRefScoped(rules: DynamicTriggerRule[], ref: string, cwd: string): DynamicTriggerRule | undefined {
	const mine = resolveRuleRef(
		rules.filter((r) => withinProject(cwd, r.cwd) || withinProject(r.cwd, cwd)),
		ref,
	);
	if (mine) return mine;
	const trimmed = ref.trim();
	return rules.find((r) => r.id === trimmed);
}

export function resolveJobRefScoped(jobs: LoopJob[], ref: string, cwd: string): LoopJob | undefined {
	const mine = resolveJobRef(
		jobs.filter((j) => sameProject(j.cwd, cwd)),
		ref,
	);
	if (mine) return mine;
	const trimmed = ref.trim();
	return jobs.find((j) => j.id === trimmed);
}

export function resolveCronRef(jobs: LoopJob[], ref: string, cwd: string, mode: "any" | "remove"): LoopJob | undefined {
	if (/^\d+$/.test(ref.trim())) return resolveJobRef(jobs.filter((j) => sameProject(j.cwd, cwd)), ref, { ordinals: true });
	return mode === "remove" ? resolveJobRefScoped(jobs, ref, cwd) : resolveJobRef(jobs, ref);
}

export function removedLine(job: Pick<LoopJob, "id" | "name" | "stateful">, o: { purge: boolean; aborted: number; statePath: string; elsewhere?: string }): string {
	const kept = job.stateful && !o.purge ? `; its loop state is kept (${o.statePath}) — /cron gc --purge clears orphaned state` : o.purge && job.stateful ? " and its loop state" : "";
	return `removed cron job ${job.name ? `"${job.name}"` : job.id}${o.elsewhere ? ` in ${o.elsewhere}` : ""}${kept}${o.aborted > 0 ? "; aborted its running run" : ""}`;
}

export function checkJobName(name: string | undefined, existing: LoopJob[]): void {
	if (!name) return;
	if (!/^[\p{L}\p{N}._-]{1,40}$/u.test(name)) throw new Error("name must be 1-40 chars of letters, digits, . _ -");
	if (existing.some((j) => j.name === name)) throw new Error(`a cron job named "${name}" already exists`);
}

export function toolsDropped(asked: readonly string[] | undefined, kept: readonly string[] | undefined): string[] {
	return (asked ?? []).filter((t) => !(kept ?? []).includes(t));
}

export function checkJobInput(input: Pick<CreateJobInput, "schedule" | "prompt" | "stateful" | "name" | "cwd">, existing: LoopJob[], session: Pick<SessionSnapshot, "sessionId" | "cwd">): string {
	if (!input.prompt.trim()) throw new Error("cron action cannot be empty");
	if (Buffer.byteLength(input.prompt, "utf8") > MAX_PROMPT_BYTES) throw new Error(`cron action exceeds ${MAX_PROMPT_BYTES} bytes`);
	if (input.schedule.kind === "cron" && computeNext({ schedule: input.schedule, createdAt: Date.now() }, Date.now()) === undefined) {
		throw new Error(`${formatSchedule(input.schedule)} has no next run`);
	}
	checkJobName(input.name, existing);
	if (!input.stateful && !session.sessionId) throw new Error("a non-stateful cron job needs a persistent chat session to inject into (not --no-session, not a background process); use stateful=true");
	return resolveJobCwd(session.cwd, input.cwd);
}

export async function createLoopJob(host: ToolStoresHost & Pick<ToolHost, "session" | "ensureHost">, input: CreateJobInput, scope?: JobScope): Promise<LoopJob> {
	const existing = jobsOf(host as ToolHost).load();
	const cwd = checkJobInput(input, existing, host.session());
	const gateWhy = input.gate ? (input.stateful ? gateCommandWhy(input.gate.command, { loopsDir: host.stores.dir }) : "a gate is for a loop: a plain job's turn is not gated") : undefined;
	if (gateWhy) throw new Error(gateWhy);
	const job: LoopJob = {
		id: newId("cron"),
		name: input.name ?? jobNameFrom(input.prompt, existing),
		schedule: input.schedule,
		stateful: input.stateful,
		prompt: input.prompt,
		cwd,
		model: input.model ?? (input.stateful ? host.session().model : undefined),
		thinking: input.thinking ?? (input.stateful ? host.session().thinking : undefined),
		tools: input.tools && host.session().builtinTools ? input.tools.filter((t) => !PI_BUILTIN_TOOL_NAMES.includes(t) || host.session().builtinTools!.includes(t)) : input.tools,
		builtinTools: input.tools ? undefined : host.session().builtinTools,
		enabled: !input.proposed,
		verify: input.stateful && input.verify ? true : undefined,
		checkerModel: input.stateful && input.verify ? input.checkerModel : undefined,
		catchUp: input.catchUp ?? input.stateful,
		timeoutMs: input.timeoutMs,
		recipe: input.recipe,
		createdAt: stamp(),
		...(scope?.projectOwned ? { owner: "project" as const } : { createdBy: { sessionId: scope?.parentSessionId ?? host.session().sessionId, cwd: scope?.parentCwd ?? host.session().cwd } }),
		sessionId: owningSessionId(input.stateful, host.session().sessionId, scope?.parentSessionId),
		...(input.proposed ? { proposed: input.proposed } : {}),
		...(input.stateful && input.gate ? { gate: { kind: "command" as const, command: input.gate.command } } : {}),
	};
	await jobsOf(host).add(job);
	if (job.stateful) host.ensureHost?.();
	return job;
}


const deny = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true, details: { id: undefined as string | undefined } });

const WATCH_SENTENCE = " A message that starts with `Watch for:` comes from the page's Watch box: answer it with one of these two tools (new_trigger or cron_create); if it names no time and nothing to wait for, call neither, do nothing, and say it reads like something to do now. Never do the action of a `Watch for:` message yourself.";

type CreateTurn = "person" | "no-ui" | "unattended" | "sub-agent";
function turnOf(scope: ToolScope, host: ToolHost, ctx: Pick<ExtensionContext, "hasUI"> | undefined): CreateTurn {
	if (scope.hop > 0) return "sub-agent";
	if (host.scheduledTurn?.()) return "unattended";
	return ctx?.hasUI ? "person" : "no-ui";
}

export const GATE_NEEDS_PERSON = "a gate needs a person: set it with /cron set <name> --gate";

export const RULE_GATE_NEEDS_PERSON = "a gate needs a person: new_trigger with a gate proposes the rule, and the person sets it up";

const GATE_DESCRIPTION = "Optional: one shell command looked at before each run, at most once a minute, in the watch's directory (5 s, its first 4000 characters of output). While it prints what the last run saw, no model is called. Only when the watch is proposed to a person, who sees the command on the card; refused anywhere the tool creates at once. Use a cheap, read-only command whose output changes exactly when there is something new (gh pr list --json number,updatedAt).";

function gateOf(command: string, loopsDir: string): { kind: "command"; command: string } | string {
	const why = gateCommandWhy(command, { loopsDir });
	return why ?? { kind: "command", command };
}

const NO_CONVERSATION = "a watch is proposed in a saved conversation, and this one is not saved (--no-session): /cron add or /new-trigger in a saved one sets it up";

function proposedText(what: string): string {
	return `proposed ${what}: the person sees a card ("${WATCH_ASK_HEAD}"). Nothing runs until they say yes. Do not wait for the answer, do not do the action now, and do not call this tool again for it. A message here tells you what they chose.`;
}

function proposedRefusal(label: string, ask: string): string {
	return `${label} is proposed and waits for the person's yes: only their answer sets it up (${ask} asks again)`;
}

function pausedLine(reason: string | undefined): string {
	return reason ? `\nPAUSED: ${reason}. Nothing runs in the background until pi-loops starts again: /pi-loops start in pi, or pi-loops start in a shell.` : "";
}

function renderTriggerRulesForTool(rules: ReturnType<TriggerStore["load"]>, host: Pick<ToolHost, "session">): string {
	if (!rules.length) return "dynamic trigger rules: none";
	return [`dynamic trigger rules: ${rules.length}`, ...rules.map((r) => `- ${r.id} [${r.proposed ? "proposed" : r.enabled ? "enabled" : "disabled"}, ${r.fireOnce ? "fire_once" : "repeat"}, ${r.promoteToChat ? "promote_to_chat" : "audit_only"}] created_at=${r.createdAt} condition: ${previewRedacted(r.condition, 200)} action: ${previewRedacted(r.action, 200)}${r.cwd !== host.session().cwd ? ` cwd: ${r.cwd}` : ""}`)].join("\n");
}

function nextRunForTool(job: ListedJob, now: number, view: OwnerView): number | undefined {
	if (!job.enabled || !runsSomewhere(job, view)) return undefined;
	return nextRunAt({ schedule: job.schedule, createdAt: job.createdAt, fired: job.status.fired, quietUntil: job.status.quiet?.until }, now);
}

function queuedForTool(job: ListedJob, host: Pick<ToolHost, "stores">, now: number): QueuedPrompt | undefined {
	return !job.stateful && job.sessionId ? queuedPrompt(job, requestsOf(host).list(job.sessionId), now) : undefined;
}

function runningRunForTool(job: ListedJob, host: Pick<ToolHost, "stores">): string | undefined {
	return runningRun(job, !job.stateful && job.sessionId ? requestsOf(host).list(job.sessionId) : []);
}

function renderCronJobsForTool(jobs: readonly ListedJob[], host: Pick<ToolHost, "session" | "stores" | "owner">): string {
	if (!jobs.length) return "cron jobs: none";
	const now = Date.now();
	const lines = [`cron jobs: ${jobs.length}`];
	const runs = jobs.some((j) => j.stateful) ? jobsOf(host).allRuns() : [];
	const inbox = jobs.some((j) => j.stateful) ? inboxOf(host).list() : [];
	for (const job of jobs) {
		lines.push(`- ${job.id}${job.name ? ` "${job.name}"` : ""} [${job.proposed ? "proposed" : job.enabled ? "enabled" : "disabled"}${job.stateful ? ", stateful" : ""}${job.verify ? ", verify" : ""}] schedule: ${formatSchedule(job.schedule)} action: ${previewRedacted(job.prompt, 120)}${job.cwd !== host.session().cwd ? ` cwd: ${job.cwd}` : ""}`);
		const view = ownerOf(host);
		const asleep = asleepNote(job, view);
		const kind = whereRuns(job, view).kind;
		if (asleep) lines.push(`  ${asleep}${kind === "asleep" ? " (no next run here)" : kind === "paused" ? " (no next run until pi-loops starts again)" : kind === "aside" ? "" : " (runs there, not here)"}`);
		const next = nextRunForTool(job, now, view);
		if (next) lines.push(`  next_run: ${stamp(next)}`);
		const run = runningRunForTool(job, host);
		if (run) lines.push(`  running_run_id: ${run}`);
		const queued = queuedForTool(job, host, now);
		if (queued) lines.push(`  queued: ${formatWait(now - Date.parse(queued.since))} (since ${queued.since})${queued.reason ? ` — ${queued.reason}` : ""}`);
		const word = statusWord(job, now, next);
		if (word) lines.push(`  ${statusField(word, now)}`);
		if (job.status.streak) lines.push(`  consecutive_failures: ${job.status.streak}`);
		if (job.status.collapsed) lines.push(`  skipped_overlap_count: ${job.status.collapsed}`);
		for (const field of wakeFields(job, now)) lines.push(`  ${field}`);
		for (const field of gateFields(job)) lines.push(`  ${field}`);
		if (job.stateful) {
			const s = loopSignal(job.id, runs, inbox, now - SIGNAL_WINDOW_MS);
			if (s.findings) lines.push(`  signal_30d: findings=${s.findings} claimed=${s.claimed} dismissed=${s.dismissed}`);
			if (s.quiet >= QUIET_MARK_AFTER) lines.push(`  quiet_streak: ${s.quiet} (consecutive runs with no finding)`);
		}
	}
	return lines.map(plainLine).join("\n");
}

async function addRule(host: ToolHost, input: Parameters<TriggerStore["add"]>[0]) {
	const rule = await host.rules.add(input);
	host.refreshBadge();
	host.ensureHost?.();
	return {
		content: [{ type: "text" as const, text: `created dynamic trigger ${rule.id}\ncondition: ${rule.condition}\naction: ${rule.action}\nfire_once: ${rule.fireOnce}\npromote_to_chat: ${rule.promoteToChat}\n(checked every ${host.pollSecs()}s by a sub-agent in the background)${pausedLine(ownerOf(host).hostPaused)}` }],
		details: { id: rule.id as string | undefined, condition: rule.condition, action: rule.action, enabled: rule.enabled, fire_once: rule.fireOnce, fired_at: rule.firedAt, promote_to_chat: rule.promoteToChat },
	};
}

async function proposeRule(host: ToolHost, scope: ToolScope, input: Parameters<TriggerStore["add"]>[0]) {
	const rule = await host.rules.add(input);
	auditRule(host.rules, "add", scope.actor, rule);
	host.refreshBadge();
	return {
		content: [{ type: "text" as const, text: proposedText(`dynamic trigger ${rule.id}`) }],
		details: { id: rule.id as string | undefined, condition: rule.condition, action: rule.action, enabled: rule.enabled, proposed: true, fire_once: rule.fireOnce, fired_at: rule.firedAt, promote_to_chat: rule.promoteToChat },
	};
}

async function createCron(host: ToolHost, scope: ToolScope, input: CreateJobInput) {
	const job = await host.createJob(input, scope);
	const auditEntryId = host.cronControlAudit("add", scope.actor, undefined, job);
	host.refreshBadge();
	const next = computeNext({ schedule: job.schedule, createdAt: Date.parse(job.createdAt) }, Date.now());
	const tools = toolsWords(job);
	const where = job.stateful
		? `Findings will appear in /inbox${job.verify ? " after an independent checker reviews them" : ""}. It runs in the background with ${tools}, not this window's -e extensions or flags.`
		: `Its result will appear in this chat. While this chat is closed it still runs, in the background, and each run is a model turn. Its turns run with ${tools} under the dangerous-command guard. ${capWords(job).model} In the background they also run without this window's -e extensions or flags.`;
	const runsAt = whereRuns(job, ownerOf(host));
	return {
		content: [{ type: "text" as const, text: `created cron job ${job.id}${job.name ? ` "${job.name}"` : ""}\nschedule: ${formatSchedule(job.schedule)}\naction: ${previewRedacted(job.prompt, 120)}\n${job.stateful ? "[stateful] " : ""}next run ${next ? stamp(next) : "—"}. ${where}${pausedLine(runsAt.kind === "paused" ? runsAt.reason : undefined)}` }],
		details: { id: job.id as string | undefined, name: job.name, schedule: formatSchedule(job.schedule), action: job.prompt, enabled: job.enabled, stateful: job.stateful, verify: job.verify ?? false, scope: job.stateful ? "machine" : "session", owner_session: ownerSession(job), next_run: next ? stamp(next) : undefined, audit_entry_id: auditEntryId },
	};
}

export interface ToolScope {
	hop: number;
	actor: "tool" | "sub-agent";
	parentSessionId?: string;
	parentCwd?: string;
}
const HOP0_ONLY = new Set(["new_trigger", "remove_trigger", "cron_remove"]);


export function automationTools(scope: ToolScope, host: ToolHost): ToolDefinition<any, any>[] {
	const defs: ToolDefinition<any, any>[] = [];
	const watchSentence = scope.hop === 0 ? WATCH_SENTENCE : "";
	const register = <T extends TSchema, D>(d: ToolDefinition<T, D>): void => void defs.push(d as ToolDefinition<any, any>);
	register({
		name: "new_trigger",
		label: "Create trigger",
		description:
			"Create an event/condition-based dynamic trigger rule. Use this for future events such as a browser tab, file, MCP notification, webhook, or other condition becoming true. Do not use this for fixed time, recurring, scheduled, hourly, daily, weekly, cron, crontab, 定时任务, 每小时, or similar time-based jobs; use cron_create instead.",
		parameters: Type.Object(
			{
				condition: Type.String({ description: "The natural-language condition that should be evaluated against future trigger events. For 'when <path> exists', keep the person's words: '<path> exists', with nothing added (no aside in parentheses) — a condition like that is checked with a local stat, no model call, while the path is absent." }),
				action: Type.String({ description: "The action to perform when the condition matches. This may be a shell command or a natural-language instruction." }),
				spec: Type.Optional(Type.String({ description: "The whole rule as one sentence, only when condition and action cannot be given apart." })),
				fire_once: Type.Optional(Type.Boolean({ description: "Whether to disable the rule after the first successful match. Defaults to true unless the user explicitly asks for a repeating trigger." })),
				promote_to_chat: Type.Optional(Type.Boolean({ description: "Whether a match's result goes into this conversation (true) or the inbox (false). With a person present the question starts at this conversation whatever this says; with nobody to ask, the default is false." })),
				gate: Type.Optional(Type.String({ description: GATE_DESCRIPTION })),
			},
			{ additionalProperties: false },
		),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			let condition = cleanCondition(params.condition ?? "");
			let action = params.action?.trim() ?? "";
			const fromSpec = !condition || !action;
			if (fromSpec) {
				if (!params.spec) return deny("missing required args: provide condition and action");
				if (looksLikeFixedScheduleRequest(params.spec)) return deny("fixed scheduled jobs must use cron_create, not new_trigger");
				try {
					({ condition, action } = parseTriggerRule(params.spec));
				} catch (err: any) {
					return deny(errorText(err));
				}
			}
			if (!fromSpec && looksLikeFixedScheduleRequest(params.condition ?? "")) return deny("fixed scheduled jobs must use cron_create, not new_trigger");
			const s = host.session();
			const turn = turnOf(scope, host, ctx);
			const gate = params.gate === undefined ? undefined : gateOf(params.gate, host.stores.dir);
			if (typeof gate === "string") return deny(gate);
			if (gate && turn === "no-ui") return deny(RULE_GATE_NEEDS_PERSON);
			if (turn === "no-ui") {
				const reason = fromSpec ? "create dynamic trigger from `spec` field" : "create dynamic trigger from `condition` + `action` fields";
				const denied = await host.confirmTool(ctx, { label: "create dynamic trigger", tool: "new_trigger", reason, preview: `when ${previewRedacted(condition, 80)} -> ${previewRedacted(action, 80)}`, args: params }, scope.hop);
				if (denied) return deny(denied);
				return addRule(host, { condition, action, cwd: s.cwd, sessionId: s.sessionId, model: s.model, thinking: s.thinking, fireOnce: params.fire_once ?? true, promoteToChat: params.promote_to_chat ?? false });
			}
			if (!s.sessionId) return deny(NO_CONVERSATION);
			const promoteToChat = turn === "person" ? true : (params.promote_to_chat ?? false);
			return proposeRule(host, scope, { condition, action, cwd: s.cwd, sessionId: s.sessionId, model: s.model, thinking: s.thinking, fireOnce: params.fire_once ?? true, promoteToChat, proposed: { at: stamp(), session: s.sessionId }, ...(gate ? { gate } : {}) });
		},
	});
	register({
		name: "list_triggers",
		label: "List triggers",
		description: "List dynamic trigger rules of the current project. Use this when the user asks to view, list, show, inspect, or find trigger ids. Set all_projects only when the user asks about other projects.",
		parameters: Type.Object({
			all_projects: Type.Optional(Type.Boolean({ description: "Include rules of every project on this machine (default false)." })),
		}),
		async execute(_id, params) {
			const cwd = host.session().cwd;
			const all = host.rules.load();
			const rules = params.all_projects && scope.hop === 0 ? all : all.filter((r) => sameProject(r.cwd, cwd));
			return { content: [{ type: "text", text: renderTriggerRulesForTool(rules, host) }], details: { count: rules.length, scope: params.all_projects && scope.hop === 0 ? "machine" : cwd, rules, storage_path: host.rules.rulesFile } };
		},
	});
	register({
		name: "remove_trigger",
		label: "Remove trigger",
		description: "Delete dynamic trigger rules. Use this when the user asks to delete, remove, or clear an existing dynamic trigger.",
		parameters: Type.Object({
			id: Type.Optional(Type.String({ description: "The exact dynamic trigger rule id to remove." })),
			all: Type.Optional(Type.Boolean({ description: "Set true only when the user explicitly asks to remove all dynamic trigger rules." })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const err = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true, details: { removed_count: 0 } });
			if (params.all) {
				const cwd = host.session().cwd;
				const denied = await host.confirmTool(ctx, { label: "remove ALL dynamic triggers", tool: "remove_trigger", reason: "remove every dynamic trigger rule of this project (`all` flag)", preview: `${host.rules.load().filter((r) => sameProject(r.cwd, cwd)).length} rule(s)`, args: params }, scope.hop);
				if (denied) return err(denied);
				const n = await host.rules.clear(cwd, sameProject);
				return { content: [{ type: "text", text: `removed ${n} dynamic trigger rule(s)` }], details: { removed_count: n } };
			}
			if (!params.id) return err("missing required arg: id");
			const rule = resolveRuleRefScoped(host.rules.load(), params.id, host.session().cwd);
			if (!rule) return err(`no dynamic trigger rule with id '${params.id}'; list_triggers shows the ids`);
			const denied = await host.confirmTool(ctx, { label: `remove dynamic trigger ${rule.id}`, tool: "remove_trigger", reason: "remove a dynamic trigger rule by `id`", preview: `when ${previewRedacted(rule.condition, 120)}`, args: params }, scope.hop);
			if (denied) return err(denied);
			await host.rules.remove(rule.id);
			return { content: [{ type: "text", text: `removed dynamic trigger ${rule.id}\ncondition: ${rule.condition}\naction: ${rule.action}` }], details: { removed_count: 1 } };
		},
	});
	register({
		name: "set_trigger_state",
		label: "Enable/disable trigger",
		description: "Enable or disable an existing dynamic trigger rule without deleting it. Use this when the user asks to pause, disable, enable, or resume a trigger.",
		parameters: Type.Object({
			id: Type.String({ description: "The exact dynamic trigger rule id to update." }),
			enabled: Type.Boolean({ description: "Set false to pause or disable the trigger; set true to enable or resume it." }),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const ruleCwd = host.session().cwd;
			const rule = resolveRuleRefScoped(host.rules.load(), params.id, ruleCwd);
			if (!rule) return deny(`no dynamic trigger rule with id '${params.id}'; list_triggers shows the ids`);
			if (rule.proposed) return deny(proposedRefusal(`dynamic trigger ${rule.id}`, `/triggers enable ${rule.id}`));
			if (params.enabled || rule.cwd !== ruleCwd) {
				const denied = await host.confirmTool(ctx, { label: `${params.enabled ? "re-enable" : "disable"} dynamic trigger ${rule.id}`, tool: "set_trigger_state", reason: params.enabled ? "re-enable a dynamic trigger rule (`enabled` = true); it will fire again" : "disable a dynamic trigger rule of another project", preview: `when ${previewRedacted(rule.condition, 120)}`, args: params }, scope.hop);
				if (denied) return deny(denied);
			}
			const updated = (await host.rules.setEnabled(rule.id, params.enabled)) ?? rule;
			return {
				content: [{ type: "text", text: `updated dynamic trigger ${updated.id}\nstate: ${updated.enabled ? "enabled" : "disabled"}\ncondition: ${updated.condition}\naction: ${updated.action}` }],
				details: { id: updated.id as string | undefined, condition: updated.condition, action: updated.action, enabled: updated.enabled, fire_once: updated.fireOnce, fired_at: updated.firedAt, promote_to_chat: updated.promoteToChat },
			};
		},
	});

	register({
		name: "cron_create",
		label: "Create cron job",
		description:
			"Create a scheduled job. Use when the user asks for a fixed time, recurring, scheduled, hourly, daily, weekly, crontab, 定时任务, 每小时, 每天, or similar time-based job. Jobs persist across pi restarts. A plain job runs its prompt in this chat when due. Set stateful=true for loop mode: a fresh sub-agent runs it, keeps persistent notes across runs (injected each time), and routes findings to the user's /inbox instead of the chat — use that for recurring watch/triage jobs like \"check for new issues and report only what changed\"." + watchSentence,
		parameters: Type.Object({
			schedule: Type.String({
				description: 'Local-time schedule: 5-field cron ("0 9 * * *", "*/30 * * * 1-5"), "hourly", "daily" (09:00), "weekly" (Monday 09:00), "@daily" (midnight), "every 30m", "in 10m", or "at 2026-09-08T18:00".',
			}),
			action: Type.String({ description: "Natural-language instruction to run when the schedule is due. For stateful jobs, write it for a fresh agent whose only memory is its own notes." }),
			stateful: Type.Optional(Type.Boolean({ description: "Loop mode: sub-agent + notes between runs + findings to the inbox. With a person present the question starts at the inbox unless this is false; with nobody to ask, the default is false." })),
			verify: Type.Optional(Type.Boolean({ description: "Maker/checker: a second adversarial sub-agent verifies each finding before it enters the inbox (stateful jobs only, default false). Use when the user asks for verified, double-checked, or high-precision findings." })),
			name: Type.Optional(Type.String({ description: "Short unique label (letters, digits, . _ -)." })),
			cwd: Type.Optional(Type.String({ description: "Directory a stateful job's sub-agent runs in. Default: current project." })),
			catch_up: Type.Optional(Type.Boolean({ description: "Run once for a missed tick (default: true for stateful jobs, false for plain jobs)." })),
			gate: Type.Optional(Type.String({ description: GATE_DESCRIPTION })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			let schedule: LoopJob["schedule"];
			try {
				schedule = parseSchedule(params.schedule);
			} catch (err: any) {
				return deny(errorText(err));
			}
			const turn = turnOf(scope, host, ctx);
			if (params.gate !== undefined && turn !== "person") return deny(GATE_NEEDS_PERSON);
			const gate = params.gate === undefined ? undefined : gateOf(params.gate, host.stores.dir);
			if (typeof gate === "string") return deny(gate);
			if (turn === "person") {
				const s = host.session();
				if (!s.sessionId) return deny(NO_CONVERSATION);
				const where = params.stateful === false && !params.verify && !gate ? "chat" : "inbox";
				const draft = { schedule, prompt: params.action, verify: params.verify ?? false, name: params.name, catchUp: params.catch_up, ...(gate ? { gate } : {}) };
				let cwd: string;
				try {
					cwd = checkJobInput({ ...draft, stateful: where === "inbox", cwd: params.cwd }, jobsOf(host).load(), s);
				} catch (err: any) {
					return deny(errorText(err));
				}
				if (!withinProject(s.cwd, cwd)) return deny(`a watch you are asked about runs in this project (${s.cwd}): cwd ${cwd} is outside it; /cron add --cwd sets one up elsewhere`);
				const job = await host.createJob({ ...draft, cwd, stateful: where === "inbox", model: s.model, thinking: s.thinking, proposed: { at: stamp(), session: s.sessionId } }, scope);
				const auditEntryId = host.cronControlAudit("add", scope.actor, undefined, job);
				host.refreshBadge();
				return {
					content: [{ type: "text" as const, text: proposedText(`cron job ${job.id}${job.name ? ` "${job.name}"` : ""}`) }],
					details: { id: job.id as string | undefined, name: job.name, schedule: formatSchedule(job.schedule), action: job.prompt, enabled: false, proposed: true, stateful: job.stateful, verify: job.verify ?? false, audit_entry_id: auditEntryId },
				};
			}
			return createCron(host, scope, { schedule, prompt: params.action, stateful: params.stateful ?? params.verify ?? false, verify: params.verify ?? false, name: params.name, cwd: params.cwd, catchUp: params.catch_up });
		},
	});

	register({
		name: "cron_list",
		label: "List cron jobs",
		description: "List the current project's scheduled jobs with schedule, next run, [stateful] marker and last error. A plain job whose prompt is waiting in its conversation's queue reports `queued` (since when, and the wait reason when the queue says one). Also reports how many unread inbox findings exist. Set all_projects only when the user asks about other projects.",
		parameters: Type.Object({
			all_projects: Type.Optional(Type.Boolean({ description: "Include jobs of every project on this machine (default false)." })),
		}),
		async execute(_id, params) {
			const listCwd = host.session().cwd;
			const everywhere = params.all_projects === true && scope.hop === 0;
			const all = listedJobs(host.stores);
			const jobs = everywhere ? all : all.filter((j) => sameProject(j.cwd, listCwd));
			const newFindings = everywhere ? inboxOf(host).newCount() : inProject(inboxOf(host).listNew(), listCwd, sameProject).length;
			const text = `${renderCronJobsForTool(jobs, host)}\ninbox: ${plural(newFindings, "new finding")}`;
			const nowMs = Date.now();
			const view = ownerOf(host);
			const nextRun = (j: ListedJob) => nextRunForTool(j, nowMs, view);
			const heldBy = (j: ListedJob) => { const where = whereRuns(j, view); return where.kind === "terminal" ? where.pid : undefined; };
			return { content: [{ type: "text", text }], details: { count: jobs.length, scope: everywhere ? "machine" : listCwd, storage_path: jobsOf(host).jobsFile, jobs: jobs.map((j) => ({ id: j.id, name: j.name, schedule: formatSchedule(j.schedule), action_preview: previewRedacted(j.prompt, 120), enabled: j.enabled, proposed: j.proposed ? true : undefined, stateful: j.stateful, verify: j.verify ?? false, cwd: j.cwd, running_run_id: runningRunForTool(j, host), last_due_at: j.status.due, last_fired_at: j.status.fired, last_completed_at: j.status.completed, last_error: j.status.error ? previewRedacted(j.status.error, 120) : undefined, consecutive_failures: j.status.streak || undefined, skipped_overlap_count: j.status.collapsed, next_wake: j.status.wake, quiet_until: j.status.quiet && Date.parse(j.status.quiet.until) > nowMs ? j.status.quiet : undefined, gate: j.status.gate && { ...j.status.gate, command: gateShown(j.status.gate.command), ...(j.status.gate.failing !== undefined ? { failing: gateShown(j.status.gate.failing) } : {}) }, next_run: (() => { const n = nextRun(j); return n ? stamp(n) : undefined; })(), owner_session: ownerSession(j), asleep: whereRuns(j, view).kind === "asleep" || undefined, held_by_pid: heldBy(j), queued: queuedForTool(j, host, nowMs), created_at: j.createdAt })) } };
		},
	});

	register({
		name: "cron_remove",
		label: "Remove cron job",
		description:
			"Remove a scheduled job by id or name. Use when the user asks to delete, remove, or clear a scheduled job, cron job, crontab entry, or 定时任务; the user is asked to confirm in the same call. Removal deletes the job itself; a loop's saved notes and run transcripts are kept on disk, and `/cron gc --purge` is what clears them.",
		parameters: Type.Object({
			ref: Type.String({ description: "Job id (for example cron-abc123), unique id prefix, or name." }),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const job = resolveJobRefScoped(jobsOf(host).load(), params.ref, host.session().cwd);
			if (!job) return { content: [{ type: "text", text: `no cron job matching '${params.ref}' in this project; cron_list shows the ids and names` }], isError: true, details: { id: undefined as string | undefined, removed_count: 0, audit_entry_id: undefined as string | undefined } };
			const label = job.name ? `"${job.name}"` : job.id;
			const denied = await host.confirmTool(ctx, { label: `remove cron job ${label}`, tool: "cron_remove", reason: "remove a scheduled job", preview: `${formatSchedule(job.schedule)} · ${previewRedacted(job.prompt, 120)}`, args: params }, scope.hop);
			if (denied) return { content: [{ type: "text", text: denied }], isError: true, details: { id: undefined as string | undefined, removed_count: 0, audit_entry_id: undefined as string | undefined } };
			const { aborted } = await removeJob(host.stores, host.runs, job.id);
			const auditEntryId = host.cronControlAudit("remove", scope.actor, job, undefined);
			const kept = job.stateful ? "\nits loop state and run transcripts are kept; /cron gc --purge clears them" : "";
			const abortedNote = aborted > 0 ? "\naborted its running run" : "";
			const statePath = job.stateful ? jobsOf(host).statePath(job.id) : undefined;
			return { content: [{ type: "text", text: `removed cron job ${label}\nschedule: ${formatSchedule(job.schedule)}\naction: ${previewRedacted(job.prompt, 120)}${kept}${abortedNote}` }], details: { id: job.id as string | undefined, removed_count: 1, audit_entry_id: auditEntryId, state_path: statePath } };
		},
	});

	register({
		name: "set_cron_job_state",
		label: "Enable/disable cron job",
		description: "Disable (pause) or enable (resume) a scheduled job by id or name. Enabling asks the user to confirm first.",
		parameters: Type.Object({
			ref: Type.String({ description: "Job id (for example cron-abc123), unique id prefix, or name." }),
			enabled: Type.Boolean({ description: "true to enable/resume the cron job; false to disable/pause it." }),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const jobCwd = host.session().cwd;
			const job = resolveJobRefScoped(jobsOf(host).load(), params.ref, jobCwd);
			if (!job) return deny(`no cron job matching '${params.ref}' in this project; cron_list shows the ids and names`);
			if (job.proposed) return deny(proposedRefusal(`cron job "${job.name ?? job.id}"`, `/cron enable ${job.name ?? job.id}`));
			if (params.enabled || job.cwd !== jobCwd) {
				const denied = await host.confirmTool(ctx, { label: `${params.enabled ? "enable" : "disable"} cron job ${job.name ?? job.id}`, tool: "set_cron_job_state", reason: params.enabled ? "enable a cron job from a model-facing tool (`enabled` = true)" : "disable a cron job of another project", preview: `${formatSchedule(job.schedule)}: ${previewRedacted(job.prompt, 120)}`, args: params }, scope.hop);
				if (denied) return deny(denied);
			}
			const updated = (await switchJob(host.stores, job.id, params.enabled)) ?? job;
			const auditEntryId = host.cronControlAudit(params.enabled ? "enable" : "disable", scope.actor, job, updated);
			return {
				content: [{ type: "text", text: `updated cron job ${updated.id}\nstate: ${updated.enabled ? "enabled" : "disabled"}\nschedule: ${formatSchedule(updated.schedule)}\naction: ${previewRedacted(updated.prompt, 120)}` }],
				details: { id: updated.id as string | undefined, schedule: formatSchedule(updated.schedule), enabled: updated.enabled, stateful: updated.stateful, audit_entry_id: auditEntryId },
			};
		},
	});
	return scope.hop === 0 ? defs : defs.filter((d) => !HOP0_ONLY.has(d.name));
}

export interface WakeMeHost {
	readonly jobId: string;
	readonly runId: string;
	job(): LoopJob | undefined;
	readonly clock: Pick<ClockStore, "read" | "setFollowup">;
	runs(): readonly RunRecord[];
	rows(): readonly Row[];
	now?(): number;
}

export function wakeMeTool(host: WakeMeHost): ToolDefinition<any, any> {
	const definition: ToolDefinition<TSchema, { set: boolean; at?: string; quiet?: boolean }> = {
		name: "wake_me",
		label: "Wake this loop",
		description: `Run this loop once more at a time you choose, with a note of what to look at then. when: "in 20m", or "at 2026-11-16T09:00+08:00" (an ISO time with its offset); at least 60 seconds and at most 7 days ahead. note: at most ${WAKE_NOTE_MAX} characters; the run it starts reads it under [woken]. quiet: also skip this loop's scheduled runs before that time ("nothing before Monday"). One wake per loop: a second call replaces everything the first set. At most ${WAKE_RUNS_PER_DAY} runs in 24 hours start from wakes. A wake starts a new session: put what it needs in the note and your notes.`,
		parameters: Type.Object({
			when: Type.String({ description: '"in <duration>" (in 20m, in 2h) or "at <ISO time with its offset>"' }),
			note: Type.String({ description: `What to look at then, at most ${WAKE_NOTE_MAX} characters.` }),
			quiet: Type.Optional(Type.Boolean({ description: "Also skip this loop's scheduled runs before that time." })),
		}),
		async execute(_id, params) {
			const now = host.now?.() ?? Date.now();
			const job = host.job();
			if (!job || !job.stateful) return { content: [{ type: "text", text: "not set: this loop is no longer in the store." }], isError: true, details: { set: false } };
			const p = params as { when: string; note: string; quiet?: boolean };
			const stored = host.clock.read().jobs[job.id];
			const fired = listedJob(job, stored, host.rows(), undefined, (row) => row.run.id === host.runId).status.fired;
			const clock = stored ? { ...stored, fired } : fired === undefined ? undefined : { runs: 0, fired };
			const answer = decideWake({ when: String(p.when ?? ""), note: String(p.note ?? ""), quiet: p.quiet === true }, { job, clock, runs: host.runs(), now });
			if ("refused" in answer) return { content: [{ type: "text", text: answer.refused }], isError: true, details: { set: false } };
			const replaced = host.clock.setFollowup(job.id, { at: answer.at, note: answer.note, set_by: host.runId }, answer.quiet, now);
			return { content: [{ type: "text", text: wakeSetText(job, clock, answer, replaced, now) }], details: { set: true, at: answer.at, quiet: answer.quiet } };
		},
	};
	return definition as ToolDefinition<any, any>;
}
