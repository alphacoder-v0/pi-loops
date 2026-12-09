import { projectLabel } from "./conversation-rows.ts";
import { formatWait, queueOrder, queuedPrompt, runningRun } from "./engine.ts";
import { shortSessionId } from "./session-head.ts";
import type { InboxEntry } from "./inbox.ts";
import { asleepNote, runsSomewhere, type OwnerView } from "./job-owner.ts";
import { QUIET_MARK_AFTER, SIGNAL_WINDOW_MS, loopSignal, signalSummary } from "./job-signal.ts";
import { gateShown } from "./gate.ts";
import { plural } from "./plural.ts";
import { plainLine, previewRedacted } from "./redact.ts";
import type { ClaimedRow, Row } from "./requests.ts";
import { type JobClock, dayTime } from "./clock.ts";
import { type ListedJob, listedJob, runHistory, earliestNextRun } from "./job-status.ts";
import { loopLane } from "./lane.ts";
import { computeNext, formatLocal, formatSchedule, nextRunAt, stamp } from "./schedule.ts";
import { failurePause } from "./backoff.ts";
import type { CapWords } from "./guard.ts";
import type { LoopJob, RunRecord } from "./store.ts";
import { isId } from "./id.ts";
import type { DynamicTriggerRule } from "./triggers.ts";

export interface JobLinesInput {
	runs: RunRecord[];
	inbox: InboxEntry[];
	clock: Readonly<Record<string, JobClock>>;
	requests: (sessionId: string) => Row[];
	view: OwnerView;
	now: number;
	home: string;
	/** Injected because the answer decides `[orphan: cwd missing]`, and a test should not make directories. */
	cwdExists: (cwd: string) => boolean;
	showCwd: boolean;
	live?: (row: ClaimedRow) => boolean;
}

export function loopLabel(job: { id: string; name?: string }): string {
	return job.name || job.id.slice(0, 13);
}

export function snapshotLoopLabel(job: string): string {
	return isId("cron", job) ? loopLabel({ id: job }) : job;
}


export function queueSourceLabel(source: Row["source"], jobName: (id: string) => string | undefined): string {
	const at = source.indexOf(":");
	const [kind, arg] = at < 0 ? [source, ""] : [source.slice(0, at), source.slice(at + 1)];
	if (source === "person") return "you";
	if (kind === "cron") return `cron ${jobName(arg) ?? arg}`;
	if (kind === "cron-run") return `/cron run ${jobName(arg) ?? arg}`;
	if (kind === "rule" || kind === "inbox") return `${kind === "inbox" ? "claim" : kind} ${arg.slice(0, 8)}`;
	if (kind === "push" || kind === "recipe") return `${kind} ${arg}`;
	return source;
}

export interface QueueLinesInput {
	now: number;
	jobName: (id: string) => string | undefined;
	inFlight: ReadonlySet<string>;
}

export function queueLines(rows: readonly Row[], opts: QueueLinesInput): string[] {
	const inputs = queueOrder(rows);
	if (!inputs.length) return ["(nothing is queued for this conversation)"];
	return inputs.map((row, i) => {
		const created = Date.parse(row.created_at);
		const age = Number.isFinite(created) ? formatWait(opts.now - created) : "?";
		const state = opts.inFlight.has(row.id) ? "handed to pi" : row.not_before && Date.parse(row.not_before) > opts.now ? `backing off${row.last_error ? `: ${previewRedacted(row.last_error, 80)}` : ""}` : row.wake === "append" ? "lands without a turn" : "waits for pi to be idle";
		const text = previewRedacted(String(row.payload?.text ?? "").replace(/^\[Trigger [^\]]+\]\s*/, ""), 100) || (row.payload?.images?.length ? `[${plural(row.payload.images.length, "image")}]` : "");
		return `${String(i + 1).padStart(2)}. ${queueSourceLabel(row.source, opts.jobName)} · ${age} · ${state} · ${row.id}\n    ${text}`;
	});
}

export function pickQueued(rows: readonly Row[], ref: string): Row | undefined {
	const inputs = queueOrder(rows);
	const trimmed = ref.trim();
	if (/^\d+$/.test(trimmed)) return inputs[Number(trimmed) - 1];
	const exact = inputs.find((row) => row.id === trimmed);
	if (exact) return exact;
	const prefixed = trimmed ? inputs.filter((row) => row.id.startsWith(trimmed)) : [];
	return prefixed.length === 1 ? prefixed[0] : undefined;
}

export function toolsCapNotice(jobs: readonly LoopJob[], words: (declared: { tools: readonly string[] }) => CapWords): string | undefined {
	const capped = jobs.filter((j) => j.enabled && !j.stateful && j.tools?.length);
	if (!capped.length) return undefined;
	const names = capped.map((j) => j.name ?? j.id);
	const one = capped.length === 1;
	return `[cron] ${plural(capped.length, "plain job")} ${one ? "has" : "have"} --tools, which now limit ${one ? "its" : "their"} turns: ${names.join(", ")} — /cron set <ref> --tools - clears it. ${words({ tools: capped[0].tools! }).person}`;
}

export function heldJobsNotice(jobs: readonly LoopJob[]): string | undefined {
	const plain = jobs.filter((j) => j.enabled && !j.stateful && j.sessionId);
	if (!plain.length) return undefined;
	const conversations = new Set(plain.map((j) => j.sessionId)).size;
	const one = plain.length === 1;
	return `[cron] ${plural(plain.length, "plain job")} in ${plural(conversations, "conversation")} ${one ? "runs" : "run"} in the background while ${one ? "its" : "their"} conversation is closed (once it has been opened in this pi-loops), and each run is a model turn — /cron all lists them`;
}

export function proposalsNotice(jobs: readonly LoopJob[], rules: readonly DynamicTriggerRule[], sessionId: string | undefined): string | undefined {
	if (!sessionId) return undefined;
	const asks = [...jobs.filter((j) => j.proposed?.session === sessionId).map((j) => `/cron enable ${j.name ?? j.id}`), ...rules.filter((r) => r.proposed?.session === sessionId).map((r) => `/triggers enable ${r.id}`)];
	if (!asks.length) return undefined;
	const one = asks.length === 1;
	return `[cron] ${plural(asks.length, "watch", "watches")} ${one ? "waits" : "wait"} for your yes: ${asks.join(" · ")} ${one ? "asks" : "ask"} again`;
}

export function leftConversationLine(sessionId: string, plainJobs: number, hostAuto: boolean): string | undefined {
	if (!plainJobs) return undefined;
	const run = plainJobs === 1 ? "runs" : "run";
	const where = hostAuto ? `${run} in the background now, each run a model turn` : `${run} in the background while a pi window is open ([host] auto = false), each run a model turn`;
	return `[cron] the conversation you left (${shortSessionId(sessionId)}) has ${plural(plainJobs, "plain job")} that ${where} — /cron all lists them, /cron disable <ref> stops one`;
}

export type StatusWord =
	| { readonly kind: "failed"; readonly error: string; readonly streak: number; readonly nextTry?: number }
	| { readonly kind: "note"; readonly text: string }
	| { readonly kind: "waiting"; readonly since: number; readonly why: string }
	| { readonly kind: "other"; readonly text: string };

export function statusWord(job: ListedJob, now: number, next: number | undefined): StatusWord | undefined {
	const { error, errorIs, streak } = job.status;
	if (!error) return undefined;
	if (errorIs?.kind === "failed") {
		const pause = job.stateful ? failurePause(streak) : 0;
		const until = pause ? Date.parse(errorIs.at) + pause : undefined;
		const nextTry = until !== undefined && until > now ? Math.max(until, next ?? until) : undefined;
		return { kind: "failed", error, streak, ...(nextTry === undefined ? {} : { nextTry }) };
	}
	if (errorIs?.kind === "note") return { kind: "note", text: error };
	if (errorIs?.kind === "waiting") return { kind: "waiting", since: Date.parse(errorIs.since), why: error };
	return { kind: "other", text: error };
}

export function timeWords(at: number, now: number): string {
	const [day, time] = [formatLocal(at), formatLocal(now)].map((s) => s.slice(0, 10));
	return day === time ? formatLocal(at).slice(11) : formatLocal(at);
}

export function statusLine(word: StatusWord, now: number): string {
	if (word.kind === "failed") {
		const tail = [word.streak > 1 ? `${word.streak} in a row` : "", word.nextTry !== undefined ? `next try ${timeWords(word.nextTry, now)}` : ""].filter(Boolean).join("; ");
		return `    last run failed: ${previewRedacted(word.error, 100)}${tail ? ` (${tail})` : ""}`;
	}
	if (word.kind === "note") return `    note: ${previewRedacted(word.text, 100)}`;
	if (word.kind === "waiting") return `    queued since ${timeWords(word.since, now)}: ${previewRedacted(word.why, 100)}`;
	return `    last error: ${previewRedacted(word.text, 100)}`;
}

export function statusField(word: StatusWord, now: number): string {
	if (word.kind === "failed") {
		const tail = [word.streak > 1 ? `${word.streak} in a row` : "", word.nextTry !== undefined ? `next try ${stamp(word.nextTry)}` : ""].filter(Boolean).join("; ");
		return `last_error: ${previewRedacted(word.error, 120)}${tail ? ` (${tail})` : ""}`;
	}
	if (word.kind === "note") return `note: ${previewRedacted(word.text, 120)}`;
	if (word.kind === "waiting") return `queued: ${formatWait(now - word.since)} (since ${stamp(word.since)}) — ${previewRedacted(word.why, 120)}`;
	return `last_error: ${previewRedacted(word.text, 120)}`;
}

export function wakeLines(job: ListedJob, now: number): string[] {
	const { wake, quiet } = job.status;
	const lines: string[] = [];
	if (wake) lines.push(`    next wake ${dayTime(Date.parse(wake.at), now)}, asked by the loop: "${previewRedacted(wake.note, 100)}"`);
	if (quiet && Date.parse(quiet.until) > now) lines.push(`    quiet until ${dayTime(Date.parse(quiet.until), now)}, asked by the loop: "${previewRedacted(quiet.why, 100)}" (/cron run ${job.name ?? job.id} wakes it now)`);
	return lines;
}

export function wakeFields(job: ListedJob, now: number): string[] {
	const { wake, quiet } = job.status;
	return [
		...(wake ? [`next_wake: ${wake.at}, asked by the loop: "${previewRedacted(wake.note, 120)}"`] : []),
		...(quiet && Date.parse(quiet.until) > now ? [`quiet_until: ${quiet.until}, asked by the loop: "${previewRedacted(quiet.why, 120)}" (/cron run ${job.name ?? job.id} wakes it now)`] : []),
	];
}

export function startLine(f: { pausedLoops: number; active: readonly ListedJob[]; rules: number; paused?: string; failing?: string }, now: number): { text: string; level: "info" | "warning" } | undefined {
	if (f.paused && (f.pausedLoops || f.rules)) return { level: "warning", text: `[cron] ${plural(f.pausedLoops, "loop")} and ${plural(f.rules, "rule")} here are paused: ${f.paused}` };
	if (!f.active.length && !f.rules) return undefined;
	const next = earliestNextRun(f.active, now);
	return { level: "info", text: `[cron] ${plural(f.active.length, "loop")} and ${plural(f.rules, "rule")} active here${next ? ` · next ${formatLocal(next)}` : ""}${f.failing ? ` · ${f.failing} — /cron runs` : ""}` };
}

export function quitWhat(work: { loops: number; rules: number }, plainJobs: number): string {
	return [work.loops || work.rules ? `${plural(work.loops, "loop")} and ${plural(work.rules, "rule")}` : "", plainJobs ? `${plural(plainJobs, "plain job")} of this conversation (each run a model turn)` : ""].filter(Boolean).join(", and ");
}

export function quitLine(what: string, f: { lastWindow: boolean; live: boolean; startedOnQuit: boolean; pause?: string }): string {
	if (f.lastWindow) return `${what} stop with this window ([host] auto = false); they run again once a pi window is open`;
	if (f.live) return `${what} keep running in the background; pi-loops stop ends them`;
	if (f.startedOnQuit) return `${what} keep running once pi-loops has started in the background; pi-loops stop ends them`;
	if (f.pause) return `${what} are paused: ${f.pause}`;
	return `${what} run in the background once pi-loops is running: pi-loops start`;
}

export interface BadgeFacts {
	newCount: number;
	decisions: number;
	failing?: string;
	running: readonly string[];
	queued: number;
	mcpDown: number;
	paused?: string;
	unanswering?: string;
}

export function badgeLine(f: BadgeFacts): string | undefined {
	const parts: string[] = [];
	if (f.newCount > 0) parts.push(`Inbox: ${f.newCount} new${f.decisions ? ` (${plural(f.decisions, "decision")})` : ""}`);
	if (f.failing) parts.push(f.failing);
	if (f.running.length) parts.push(`running: ${f.running.join(", ")}`);
	if (f.queued) parts.push(`queued ${f.queued}`);
	if (f.mcpDown) parts.push(`mcp: ${plural(f.mcpDown, "source")} down`);
	if (f.paused) parts.push(`loops paused: ${f.paused}`);
	else if (f.unanswering) parts.push(f.unanswering);
	return parts.length ? parts.join(" · ") : undefined;
}

export function toolsWords(job: Pick<LoopJob, "tools" | "builtinTools">): string {
	return job.tools ? `the tools ${job.tools.join(", ")}` : job.builtinTools ? `this chat's built-in tools (${job.builtinTools.join(", ") || "none"})` : "pi's default tools";
}

export function gateLines(job: ListedJob, now: number): string[] {
	const gate = job.status.gate;
	if (!gate) return [];
	const command = `\`${gateShown(gate.command)}\``;
	if (gate.failing !== undefined) return [`    gate failing: ${gateShown(gate.failing)}; ${gateShown(job.name ?? job.id)} runs without the gate until it works`];
	if (gate.since === undefined) return [`    gate: ${command}: no run has seen its output yet; the next look wakes the loop`];
	return [`    gate: ${command}: the same for ${plural(gate.looks, "look")} since ${dayTime(Date.parse(gate.since), now)}; no model call until it changes`];
}

export function gateFields(job: ListedJob): string[] {
	const gate = job.status.gate;
	if (!gate) return [];
	const command = `gate: \`${gateShown(gate.command)}\``;
	if (gate.failing !== undefined) return [command, `gate_failing: ${gateShown(gate.failing)} (the loop runs without the gate until it works)`];
	if (gate.since === undefined) return [`${command} (no run has seen its output yet: the next look wakes the loop)`];
	return [`${command} (the same for ${plural(gate.looks, "look")} since ${gate.since}: no model call until its output changes)`];
}

export function wokeWords(r: RunRecord & { woken?: readonly string[] }): string {
	return r.woken?.length ? `, woke itself: ${r.woken.map((note) => `"${previewRedacted(note, 80)}"`).join(", ")}` : "";
}

function catchUpMark(job: Pick<LoopJob, "stateful" | "catchUp">): string | undefined {
	if (job.stateful) return job.catchUp ? undefined : "[no-catchup]";
	return job.catchUp ? "[catchup]" : undefined;
}

export function jobLines(stored: LoopJob[], opts: JobLinesInput): string[] {
	const { runs, inbox, requests, view, now, home, cwdExists, showCwd } = opts;
	const histories = runHistory(runs);
	const jobs = stored.map((job) => {
		const lane = job.stateful ? loopLane(job.id) : undefined;
		let rows: Row[] = [];
		try { if (lane) rows = requests(lane); }
		catch { /* an unreadable lane lists as one with no rows */ }
		return listedJob(job, opts.clock[job.id], rows, histories.get(job.id), opts.live);
	});
	return jobs
		.map((job, i) => {
			const next =
				job.enabled && runsSomewhere(job, view)
					? nextRunAt({ schedule: job.schedule, createdAt: job.createdAt, fired: job.status.fired, quietUntil: job.status.quiet?.until }, now)
					: undefined;
			const asleepMark = asleepNote(job, view);
			const dormant = asleepMark ? `[${asleepMark}]` : undefined;
			const orphan = job.stateful && !cwdExists(job.cwd) ? "[orphan: cwd missing]" : undefined;
			const signal = job.stateful ? loopSignal(job.id, runs, inbox, now - SIGNAL_WINDOW_MS) : undefined;
			const quiet = signal && signal.quiet >= QUIET_MARK_AFTER ? `[quiet ×${signal.quiet}]` : undefined;
			const waiting = !job.stateful && job.sessionId ? queuedPrompt(job, requests(job.sessionId), now) : undefined;
			const queued = waiting ? `[queued ${formatWait(now - Date.parse(waiting.since))}${waiting.reason ? ` — ${waiting.reason}` : ""}]` : undefined;
			const run = runningRun(job, !job.stateful && job.sessionId ? requests(job.sessionId) : []);
			const marks = [job.stateful ? "[stateful]" : undefined, job.verify ? "[verify]" : undefined, dormant, orphan, quiet, queued, run ? `running ${run}` : undefined, catchUpMark(job)]
				.filter(Boolean)
				.join("  ");
			const head = `${String(i + 1).padStart(2)}. ${job.id}${job.name ? ` "${job.name}"` : ""}${job.proposed ? "  proposed: waits for your yes" : job.enabled ? "" : "  disabled"}  ${formatSchedule(job.schedule)}${marks ? `  ${marks}` : ""}`;
			const action = `    action: ${previewRedacted(job.prompt, 120)}`;
			const worth = signal ? signalSummary(signal) : undefined;
			const meta = `    next ${next ? formatLocal(next) : "—"} · runs ${job.status.runs}${job.status.collapsed ? ` · skipped overlaps ${job.status.collapsed}` : ""}${worth ? ` · 30d: ${worth}` : ""}${showCwd ? ` · ${projectLabel(job.cwd, home)}` : ""}`;
			const word = statusWord(job, now, next);
			const err = word ? statusLine(word, now) : job.status.fired ? `    last fired: ${formatLocal(Date.parse(job.status.fired))}` : undefined;
			const ref = job.name ?? job.id;
			const answer = job.proposed ? `    /cron enable ${ref} asks again · /cron remove ${ref} cancels it` : undefined;
			return [head, action, meta, answer, err, ...wakeLines(job, now), ...gateLines(job, now)].filter((l): l is string => !!l);
		})
		.flat()
		.map(plainLine);
}

const PANEL_ROW_LIMIT = 5;
export const PANEL_RUN_LIMIT = 3;

export type PanelTone = "head" | "ok" | "dim" | "warn";

export interface PanelInput {
	now: number;
	rules: (Pick<DynamicTriggerRule, "condition" | "action" | "enabled" | "fireOnce" | "proposed"> & { failureMark?: string })[];
	poll?: { at: string; outcome: string };
	jobs: ListedJob[];
	runs: RunRecord[];
	runText: (r: RunRecord, name?: string) => string;
	sources: { name: string; state: string; tools: number }[];
	hookEvents: string[];
}

export function panelLines(i: PanelInput): { text: string; tone: PanelTone }[] {
	if (!i.rules.length && !i.jobs.length && !i.sources.length && !i.runs.length) return [];
	const clip = (x: string, n: number) => previewRedacted(x, n);
	const lines: { text: string; tone: PanelTone }[] = [];
	const more = (n: number) => n > PANEL_ROW_LIMIT && lines.push({ text: `… ${n - PANEL_ROW_LIMIT} more`, tone: "dim" });
	if (i.rules.length) {
		lines.push({ text: "Rules", tone: "head" });
		for (const r of i.rules.slice(0, PANEL_ROW_LIMIT)) {
			const marks = [r.proposed ? "[proposed]" : r.enabled ? "" : "[disabled]", r.fireOnce ? "" : "[every time]", r.failureMark ?? ""].filter(Boolean);
			lines.push({ text: `${clip(r.condition, 40)} → ${clip(r.action, 40)}${marks.map((m) => `  ${m}`).join("")}`, tone: r.failureMark ? "warn" : r.enabled ? "ok" : "dim" });
		}
		more(i.rules.length);
	}
	if (i.poll && i.poll.outcome !== "no match" && !/^matched \d+$/.test(i.poll.outcome)) lines.push({ text: `Last check  ${timeWords(Date.parse(i.poll.at), i.now)} · ${i.poll.outcome}`, tone: "warn" });
	if (i.jobs.length) {
		const proposed = i.jobs.filter((j) => j.proposed).length;
		const disabled = i.jobs.filter((j) => !j.enabled && !j.proposed).length;
		lines.push({ text: `Loops  ${i.jobs.length}${disabled ? ` · ${disabled} disabled` : ""}${proposed ? ` · ${proposed} proposed` : ""}`, tone: "head" });
		for (const j of i.jobs.slice(0, PANEL_ROW_LIMIT))
			lines.push({ text: `${loopLabel(j)}  ${formatSchedule(j.schedule)}  ${clip(j.prompt, 48)}${j.proposed ? "  [proposed]" : j.enabled ? "" : "  [disabled]"}${j.status.collapsed ? `  skipped overlaps ${j.status.collapsed}` : ""}`, tone: j.status.collapsed ? "warn" : j.enabled ? "ok" : "dim" });
		more(i.jobs.length);
	}
	if (i.runs.length) {
		lines.push({ text: "Runs", tone: "head" });
		const names = new Map(i.jobs.map((j) => [j.id, j.name]));
		for (const r of i.runs.slice(-PANEL_RUN_LIMIT).reverse()) lines.push({ text: `${timeWords(Date.parse(r.finishedAt), i.now)} ${i.runText(r, names.get(r.jobId))}`, tone: r.ok ? "ok" : r.aborted ? "dim" : "warn" });
		if (i.runs.length > PANEL_RUN_LIMIT) lines.push({ text: "… /cron runs", tone: "dim" });
	}
	if (i.sources.length) {
		lines.push({ text: `MCP  servers ${i.sources.length} · tools ${i.sources.reduce((n, s) => n + s.tools, 0)}`, tone: "head" });
		const tone: PanelTone = i.sources.some((s) => s.state !== "connected" && s.state !== "disabled") ? "warn" : i.sources.some((s) => s.state === "connected") ? "ok" : "dim";
		lines.push({ text: `  ${i.sources.map((s) => `${s.name} ${s.state}${s.tools ? ` · ${plural(s.tools, "tool")}` : ""}`).join("  ")}`, tone });
	}
	if (i.hookEvents.length) lines.push({ text: `Hooks  cli_hooks ${plural(i.hookEvents.length, "rule")} (${[...new Set(i.hookEvents)].join(", ")})`, tone: "head" });
	return lines;
}

export function controlPlaneEntry(f: { id: string; op: "add" | "enable" | "disable" | "remove"; actor: "slash" | "tool" | "sub-agent" | "clock"; before?: LoopJob; after?: LoopJob; fired?: string; now: number }): Record<string, unknown> {
	const job = f.after ?? f.before;
	const next = f.after?.enabled ? computeNext({ schedule: f.after.schedule, createdAt: Date.parse(f.after.createdAt), fired: f.fired ? Date.parse(f.fired) : undefined }, f.now) : undefined;
	return {
		audit_entry_id: f.id,
		op: f.op,
		actor: f.actor,
		job_id: job?.id,
		schedule: job ? formatSchedule(job.schedule) : undefined,
		action_preview: job ? previewRedacted(job.prompt, 120) : undefined,
		before_enabled: f.before?.enabled,
		after_enabled: f.after?.enabled,
		next_run: next ? stamp(next) : undefined,
		removed: !!f.before && !f.after,
	};
}
