import { hashId, hex32, newId } from "./id.ts";
import * as fs from "node:fs";
import { isAnswerRow } from "./ask.ts";
import { findingId } from "./protocol.ts";
import type { Inbox } from "./inbox.ts";
import { type ConversationId, type Lane, type LaneId, parseLane } from "./lane.ts";
import { firstChars, redact } from "./redact.ts";
import { type LeaseHolder, type LeaseStore, type ProcessProbe, type SessionLease, holderAlive, systemProbe, windowRuns } from "./lease.ts";
import { withinProject } from "./paths.ts";
import { type ImageContent, type RequestMode, type RequestStore, type Row, imageRef, type UnclaimedRow, type ClaimedRow } from "./requests.ts";
import type { LockOptions } from "./lock.ts";
import { markOn, marksRow } from "./mark.ts";
export type Gone = "stopped" | "dropped" | "lost";
import { backoffFor, DEAD_AFTER_ATTEMPTS } from "./backoff.ts";
export { DEAD_AFTER_ATTEMPTS } from "./backoff.ts";
import { stamp } from "./schedule.ts";
import { INTERRUPTED, type RunEnd, type SettleCounts, type Settlement, runEnd, settle } from "./settle.ts";
import { type JobStore, type LoopJob, type RunRecord } from "./store.ts";
import { type TriggerStore, checkDecidedFinding } from "./triggers.ts";
import { errorText } from "./error-text.ts";

export const DEAD_LETTER_CHARS = 400;

export function modeOf(lane: Lane["kind"], kind: Row["kind"], source: Row["source"], wake?: Row["wake"]): RequestMode {
	if (kind !== "input") return "none";
	if (lane !== "conversation") return "unattended";
	if (source.startsWith("rule:")) return "none";
	if (source.startsWith("push:")) return wake === "turn" ? "unattended" : "none";
	if (source.startsWith("cron:")) return "unattended";
	if (source === "answer") return wake === "turn" ? "unattended" : "none";
	return "attended";
}

export function ruleResultRow(sessionId: string, content: string, trigger: { traceId: string; sourceLabel: string; cwd?: string }, createdBy: Row["created_by"], now = Date.now()): UnclaimedRow {
	const source = `rule:${trigger.sourceLabel}` as const;
	return { v: 3, id: trigger.traceId, lane: sessionId, kind: "input", source, mode: modeOf("conversation", "input", source, "append"), wake: "append", payload: { text: content, cwd: trigger.cwd ?? "" }, created_at: stamp(now), created_by: createdBy, attempts: 0 };
}

export function plainRunId(jobId: string, slot: string): string {
	return hashId("run", `${jobId}|${slot}`);
}

export const plainCollapseKey = (jobId: string): `cron:${string}` => `cron:${jobId}`;

export function loopRunRow(job: Pick<LoopJob, "id" | "prompt" | "cwd" | "tools" | "builtinTools">, lane: LaneId, id: string, createdBy: Row["created_by"], now: number): UnclaimedRow {
	const source = `cron-run:${job.id}` as const;
	const base = plainJobRow({ ...job, sessionId: lane }, id, source, "", createdBy, now);
	return { ...base, lane, mode: modeOf("loop", "input", source, "turn") };
}

export function plainJobRow(job: Pick<LoopJob, "id" | "sessionId" | "prompt" | "cwd" | "tools" | "builtinTools">, id: string, source: `cron:${string}` | `cron-run:${string}`, note: string, createdBy: Row["created_by"], now = Date.now()): UnclaimedRow {
	return {
		v: 3,
		id,
		lane: job.sessionId ?? "",
		kind: "input",
		source,
		mode: modeOf("conversation", "input", source, "turn"),
		wake: "turn",
		payload: { text: `[Trigger ${id}] ${job.prompt}${note}`, cwd: job.cwd, tools: job.tools, builtin_tools: job.builtinTools },
		collapse_key: plainCollapseKey(job.id),
		created_at: stamp(now),
		created_by: createdBy,
		attempts: 0,
	};
}

export interface RowAddress {
	sessionId: string;
	cwd: string;
	createdBy: Row["created_by"];
}

export function carriesPrefix(source: Row["source"]): boolean {
	return source.startsWith("cron:") || source.startsWith("cron-run:") || source.startsWith("rule:") || source.startsWith("push:");
}

function prefixed(id: string, prompt: string): string {
	return `[Trigger ${id}] ${prompt}`;
}

function turnRow(id: string, source: Row["source"], text: string, to: RowAddress, collapseKey: string | undefined, now: number): UnclaimedRow {
	return {
		v: 3,
		id,
		lane: to.sessionId,
		kind: "input",
		source,
		mode: modeOf("conversation", "input", source, "turn"),
		wake: "turn",
		payload: { text, cwd: to.cwd },
		...(collapseKey === undefined ? {} : { collapse_key: collapseKey }),
		created_at: stamp(now),
		created_by: to.createdBy,
		attempts: 0,
	};
}

export function pushRunRow(prompt: string, trigger: { traceId: string; idempotencyKey: string; source: { kind: "mcp"; serverName: string } | { kind: "local"; subkind: string } }, to: RowAddress, now = Date.now()): UnclaimedRow {
	const server = trigger.source.kind === "mcp" ? trigger.source.serverName : trigger.source.subkind;
	const ownPrefix = `mcp:${server}:`;
	const key = trigger.idempotencyKey.startsWith(ownPrefix) ? trigger.idempotencyKey.slice(ownPrefix.length) : trigger.idempotencyKey;
	return turnRow(trigger.traceId, `push:${server}`, prompt, to, `push:${server}:${key}`, now);
}

export function goalRunId(goal: { condition: string; iterations: number; updatedAt: string }): string {
	return hashId("goal", `${goal.condition}|${goal.iterations}|${goal.updatedAt}`);
}

export function goalRow(prompt: string, goal: { condition: string; iterations: number; updatedAt: string }, to: RowAddress, now = Date.now()): UnclaimedRow {
	const id = goalRunId(goal);
	return turnRow(id, "goal", prefixed(id, prompt), to, "goal", now);
}

export type RecipeHandOff = "tracker" | "merge";

export function recipeRow(prompt: string, recipe: string, kind: RecipeHandOff, to: RowAddress, now = Date.now()): UnclaimedRow {
	const id = newId("recipe");
	return turnRow(id, `recipe:${recipe}`, prefixed(id, prompt), to, `recipe:${recipe}:${kind}`, now);
}

export function newTriggerRow(prompt: string, to: RowAddress, now = Date.now()): UnclaimedRow {
	const id = newId("nt");
	return turnRow(id, "new-trigger", prefixed(id, prompt), to, undefined, now);
}

export function personRow(id: string, text: string, images: ImageContent[] | undefined, to: RowAddress, now = Date.now()): UnclaimedRow {
	return {
		v: 3,
		id,
		lane: to.sessionId,
		kind: "input",
		source: "person",
		mode: modeOf("conversation", "input", "person", "turn"),
		wake: "turn",
		payload: { text, ...(images?.length ? { images: images.map(imageRef) } : {}), cwd: to.cwd },
		created_at: stamp(now),
		created_by: to.createdBy,
		attempts: 0,
	};
}

export function requestFingerprint(row: Row): string {
	const images = row.payload?.images?.map((image) => [image.mimeType, image.sha256]) ?? null;
	return hex32(JSON.stringify([row.kind, row.source, row.wake ?? null, row.payload?.text ?? "", images, row.payload?.tools ?? null, row.payload?.builtin_tools ?? null]));
}

export function ringProduced(rows: readonly Row[], id: string, fingerprint: string, produced: (row: Row) => void): boolean {
	const row = rows.find((r) => r.id === id);
	if (!row || requestFingerprint(row) !== fingerprint) return false;
	produced(row);
	return true;
}

export function stopRow(sessionId: string, target: NonNullable<Row["target"]>, source: Row["source"], createdBy: Row["created_by"], now = Date.now()): UnclaimedRow {
	return { v: 3, id: newId("stop"), lane: sessionId, kind: "stop", source, mode: modeOf("conversation", "stop", source), target, created_at: stamp(now), created_by: createdBy, attempts: 0 };
}

export function cancelRow(sessionId: string, target: { id: string }, source: Row["source"], createdBy: Row["created_by"], now = Date.now()): UnclaimedRow {
	return { v: 3, id: newId("cancel"), lane: sessionId, kind: "cancel", source, mode: modeOf("conversation", "cancel", source), target, created_at: stamp(now), created_by: createdBy, attempts: 0 };
}

export type HeldTurnMatch = { kind: "turn"; sessionId: string; runId: string } | { kind: "ambiguous"; matches: string[] };

export function heldTurnFor(leases: readonly SessionLease[], ref: string, probe?: ProcessProbe): HeldTurnMatch | undefined {
	const turns = leases.flatMap((lease) => {
		const holder = lease.holder;
		const runId = holder?.busy?.runId;
		if (!holder || runId === undefined || !runId.startsWith("run-") || holder.kind !== "host" || !holderAlive(holder, probe)) return [];
		return [{ sessionId: lease.sessionId, runId }];
	});
	const exact = turns.find((t) => t.runId === ref);
	if (exact) return { kind: "turn", ...exact };
	const matches = turns.filter((t) => t.runId.startsWith(ref));
	if (matches.length === 1) return { kind: "turn", ...matches[0] };
	if (matches.length > 1) return { kind: "ambiguous", matches: matches.map((t) => t.runId).sort() };
	return undefined;
}

function typedInWindow(source: Row["source"]): boolean {
	return source.startsWith("recipe:") || source === "new-trigger";
}

export function typedByPerson(source: Row["source"]): boolean {
	return source === "person" || source.startsWith("cron-run:") || typedInWindow(source);
}

export function isLocal(row: Row): boolean {
	return row.kind === "input" && (typedInWindow(row.source) || row.source === "goal");
}

export interface Producer {
	pid: number;
	procStart?: string;
}

export function sameProducer(by: Producer, self: Producer): boolean {
	return by.pid === self.pid && (by.procStart === undefined || self.procStart === undefined || by.procStart === self.procStart);
}

export function dropContinuations(store: RequestStore, sessionId: string, self: Producer, alive: (row: Row) => boolean): string[] {
	const stale = store.list(sessionId).filter((row) => row.kind === "input" && row.source === "goal" && (sameProducer(row.created_by, self) || !alive(row)));
	if (stale.length) store.remove(sessionId, stale.map((row) => row.id));
	return stale.map((row) => row.id);
}

export function releaseLocalRows(store: RequestStore, sessionId: string, self: Producer, deliveredHere: (row: Row) => boolean, now = Date.now()): string[] {
	const mine = store.list(sessionId).filter((row) => isLocal(row) && row.created_by.left === undefined && sameProducer(row.created_by, self));
	const ran = mine.filter((row) => deliveredHere(row));
	if (ran.length) store.remove(sessionId, ran.map((row) => row.id));
	const left = mine.filter((row) => !deliveredHere(row));
	for (const row of left) store.update(sessionId, row.id, { created_by: { ...row.created_by, left: stamp(now) } });
	return left.map((row) => row.id);
}

export function enqueue(store: RequestStore, row: UnclaimedRow, delivered: (row: Row) => boolean = () => false, lock?: LockOptions): boolean {
	return store.appendIfAbsent(row, { collapse: true, done: (queued) => delivered(queued) }, lock);
}

export function handOverTarget(written: boolean, result: Pick<DrainResult, "delivered"> | undefined, id: string): "collapsed" | "chat" | "queued" {
	if (!written) return "collapsed";
	return result?.delivered.includes(id) ? "chat" : "queued";
}

export const queuedTriggeredTurn = (runId: string): string => `queued triggered turn (trace ${runId.slice(0, 8)}) after the current one`;

export function waitingLine(source: Row["source"], id: string, name?: string): string | undefined {
	if (source.startsWith("push:")) return queuedTriggeredTurn(id);
	const job = jobOf(source);
	if (job !== undefined) return `queued: cron ${name ?? job} runs after the current turn`;
	if (source.startsWith("recipe:")) return `queued: recipe ${source.slice("recipe:".length)} runs after the current turn`;
	if (source === "new-trigger") return "queued: /new-trigger runs after the current turn";
	return undefined;
}

export interface HandOverDeps {
	store: RequestStore;
	delivered(row: Row): boolean;
	produced(row: Row): void;
	drain(): Promise<DrainResult | undefined>;
}

export interface HandOverOutcome {
	written: boolean;
	result: DrainResult | undefined;
	line?: string;
}

export async function handOver(deps: HandOverDeps, row: UnclaimedRow): Promise<HandOverOutcome> {
	const written = enqueue(deps.store, row, deps.delivered);
	deps.produced(row);
	const result = await deps.drain();
	const waits = written && result !== undefined && !result.delivered.includes(row.id);
	return { written, result, line: waits ? waitingLine(row.source, row.id) : undefined };
}

export function armRetry(timers: Map<string, ReturnType<typeof setTimeout>>, sessionId: string, delayMs: number, fn: () => void): void {
	const old = timers.get(sessionId);
	if (old !== undefined) clearTimeout(old);
	const timer = setTimeout(() => {
		timers.delete(sessionId);
		fn();
	}, Math.max(0, delayMs));
	timer.unref?.();
	timers.set(sessionId, timer);
}

export function coalesced(run: () => Promise<unknown>): () => void {
	let running = false;
	let again = false;
	const go = (): void => {
		if (running) {
			again = true;
			return;
		}
		running = true;
		run()
			.then(() => {
				running = false;
				if (again) {
					again = false;
					go();
				}
			})
			.catch(() => undefined);
	};
	return go;
}

export type FileMark = { size: number; mtimeMs: number } | undefined;

export interface QuietMark {
	key: string;
	until: number;
}

export function quietMark(files: readonly FileMark[], rows: readonly Row[], now: number): QuietMark {
	const ends = rows.map((row) => (row.not_before === undefined ? NaN : Date.parse(row.not_before))).filter((at) => Number.isFinite(at) && at > now);
	return { key: JSON.stringify([files, rows]), until: ends.length ? Math.min(...ends) : Infinity };
}

export function stillQuiet(mark: QuietMark | undefined, files: readonly FileMark[], rows: readonly Row[], now: number): boolean {
	return !rows.some((row) => row.run) && mark !== undefined && now < mark.until && mark.key === JSON.stringify([files, rows]);
}

export type PromotionTarget = { to: "row"; sessionId: string } | { to: "inbox"; sessionId?: string };

export interface PromotionView {
	open(sessionId: string): boolean;
	known(sessionId: string): boolean;
	openInProject(): Array<{ sessionId: string; pid: number }>;
}

export function promotionTarget(forSession: string | undefined, view: PromotionView): PromotionTarget {
	if (forSession !== undefined && view.open(forSession)) return { to: "row", sessionId: forSession };
	const window = view
		.openInProject()
		.sort((a, b) => a.pid - b.pid || a.sessionId.localeCompare(b.sessionId))[0];
	if (window) return { to: "row", sessionId: window.sessionId };
	if (forSession !== undefined && view.known(forSession)) return { to: "row", sessionId: forSession };
	return { to: "inbox", ...(forSession === undefined ? {} : { sessionId: forSession }) };
}

export function promotionView(leases: Pick<LeaseStore, "read" | "list">, cwd: string | undefined, probe: ProcessProbe = systemProbe): PromotionView {
	const windowOf = (lease: SessionLease | undefined): LeaseHolder | undefined => {
		const holder = lease?.holder;
		return windowRuns(holder, probe) ? holder : undefined;
	};
	return {
		open: (id) => windowOf(leases.read(id)) !== undefined,
		known: (id) => {
			const file = leases.read(id)?.sessionFile;
			return !!file && fs.existsSync(file);
		},
		openInProject: () => {
			if (cwd === undefined) return [];
			return leases.list().flatMap((lease) => {
				const holder = windowOf(lease);
				return holder && lease.cwd && withinProject(cwd, lease.cwd) ? [{ sessionId: lease.sessionId, pid: holder.pid }] : [];
			});
		},
	};
}

export interface Proof {
	has(row: Pick<Row, "id" | "created_at">): boolean;
	older(row: OlderRow): boolean;
	heldRunWrote(row: ClaimedRow): boolean;
	ran(row: Row): RunEnd | undefined;
}

export function landed(row: Row, proof: Proof): boolean {
	if (proof.has(row)) return true;
	if (row.run) return proof.heldRunWrote(row);
	if (proof.ran(row) !== undefined) return true;
	const old = olderRow(row);
	return old !== undefined && proof.older(old);
}

export function claimable(row: Row): boolean {
	return row.kind === "input" && row.wake === "turn" && row.mode === "unattended";
}

function spendsSlot(end: RunEnd): boolean {
	return end.how === "succeeded" || end.how === "failed" || end.how === "stopped";
}

declare const older: unique symbol;

export type OlderRow = UnclaimedRow & { readonly line: 2; readonly [older]: true };

export function olderRow(row: Row): OlderRow | undefined {
	return row.run === undefined && row.line === 2 ? (row as OlderRow) : undefined;
}

function olderProved(row: OlderRow, entries: readonly unknown[]): boolean {
	const unmarked = entries.filter((entry) => markOn(entry) === undefined);
	if (carriesPrefix(row.source)) return conversationHas(unmarked, row.id);
	return row.handed_at !== undefined && conversationPersonEntries(unmarked, row.payload?.text ?? "", row.handed_at) > 0;
}

export function stripImageNotes(text: string): string {
	return text.replace(TRAILING_IMAGE_NOTES, "").trim();
}

const IMAGE_NOTE = String.raw`\[Image: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by [\d.]+ to map to original image\.\]|\[Image omitted: [^\]]*\]|\[Image converted from [^\]]* to [^\]]*\.\]`;
const TRAILING_IMAGE_NOTES = new RegExp(String.raw`(?:\s*(?:${IMAGE_NOTE}))+\s*$`);

function personTextMatches(messageText: string, rowText: string): boolean {
	return rowText === "" ? stripImageNotes(messageText) === "" : messageText.startsWith(rowText);
}

const textOf = (content: unknown): string | undefined => {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	const first = content.find((part) => !!part && typeof part === "object" && (part as { type?: unknown }).type === "text");
	return first && typeof (first as { text?: unknown }).text === "string" ? (first as { text: string }).text : undefined;
};

function conversationPersonEntries(entries: readonly unknown[], text: string, since: string): number {
	const floor = Date.parse(since);
	return entries.filter((entry) => {
		if (!entry || typeof entry !== "object") return false;
		const value = entry as { type?: unknown; timestamp?: unknown; message?: { role?: unknown; content?: unknown } };
		if (value.type !== "message" || value.message?.role !== "user" || !personTextMatches(textOf(value.message.content) ?? "", text)) return false;
		const at = typeof value.timestamp === "string" ? Date.parse(value.timestamp) : Number.NaN;
		return Number.isNaN(at) ? false : at >= floor;
	}).length;
}

export function claimAlive(row: ClaimedRow, probe: ProcessProbe = systemProbe): boolean {
	return holderAlive({ pid: row.run.pid, procStart: row.run.procStart, acquiredAt: row.run.started_at }, probe);
}

export function answerClaimLive(row: ClaimedRow, self: { readonly pid: number; readonly procStart: string | undefined }, listed: (runId: string) => boolean, probe: ProcessProbe = systemProbe): boolean {
	if (row.run.pid === self.pid && row.run.procStart === self.procStart) return listed(row.run.id);
	return claimAlive(row, probe);
}

export function laneClaimLive(row: ClaimedRow, self: { readonly pid: number; readonly procStart: string | undefined }, listed: (runId: string) => boolean, probe: ProcessProbe = systemProbe): boolean {
	return isAnswerRow(row) ? answerClaimLive(row, self, listed, probe) : claimAlive(row, probe);
}

export function proofOf(lane: LaneId, entries: () => readonly unknown[], runs: () => readonly RunRecord[]): Proof {
	let records: readonly RunRecord[] | undefined;
	const read = (): readonly RunRecord[] => (records ??= runs());
	return {
		has: (row) =>
			entries().some((entry) => {
				const mark = markOn(entry);
				return mark !== undefined && marksRow(mark, lane, row);
			}),
		older: (row) => olderProved(row, entries()),
		heldRunWrote: (row) => conversationHas(entries(), row.id),
		ran: (row) => {
			if (!row.run) {
				if (!claimable(row)) return undefined;
				let spent: RunEnd | undefined;
				const conversation = parseLane(lane)?.kind === "conversation";
				for (const r of read()) if (r.runId === row.id && (!conversation || r.sessionId === lane)) { const end = runEnd(r); if (spendsSlot(end)) spent = end; }
				return spent;
			}
			const id = row.run.id;
			const from = Date.parse(row.run.started_at);
			let record: RunRecord | undefined;
			for (const r of read()) if (r.runId === id && Date.parse(r.startedAt) >= from) record = r;
			return record && runEnd(record);
		},
	};
}

export function conversationHas(entries: readonly unknown[], id: string): boolean {
	const prefix = `[Trigger ${id}] `;
	return entries.some((entry) => {
		if (!entry || typeof entry !== "object") return false;
		const value = entry as { type?: unknown; message?: { role?: unknown; content?: unknown }; content?: unknown };
		if (value.type === "message" && value.message?.role === "user") return textOf(value.message.content)?.startsWith(prefix) ?? false;
		if (value.type === "custom_message") return textOf(value.content)?.startsWith(prefix) ?? false;
		return false;
	});
}

export function sessionFileEntries(file: string): unknown[] {
	let data: string;
	try {
		if (!fs.statSync(file).isFile()) return [];
		data = fs.readFileSync(file, "utf8");
	} catch {
		return [];
	}
	return data.split("\n").flatMap((line) => {
		try {
			return line ? [JSON.parse(line)] : [];
		} catch {
			return [];
		}
	});
}

export const CEILING: Record<ExecutorView["kind"], (mode: RequestMode) => boolean> = { window: () => true, held: (mode) => mode !== "attended" };

export interface ExecutorView {
	kind: "window" | "held";
	blocked(row: UnclaimedRow): string | undefined;
	claimLive(row: ClaimedRow): boolean;
	idle: boolean;
	running?: { requestId?: string; startedAt: string };
	inFlight: ReadonlySet<string>;
	inFlightSince?: ReadonlyMap<string, number>;
	unstarted?: ReadonlySet<string>;
	gone?: ReadonlyMap<string, Gone>;
	believed?(row: Row): boolean;
	producerAlive(row: Row): boolean;
	mine(row: Row): boolean;
	holderDelivers?: boolean;
}

type Exit = "delivered" | "dead" | "cancelled" | "stale" | "refused" | "job-removed" | "stopped" | "parked";

const AUDIT_STATE = {
	delivered: "done",
	dead: "dead",
	cancelled: "cancelled",
	stale: "stale",
	refused: "refused",
	"job-removed": "job-removed",
	stopped: "stopped",
	parked: "parked",
} as const satisfies Record<Exit, string>;

export type Action =
	| { do: "append"; row: UnclaimedRow; wakeAgent: boolean }
	| { do: "turn"; row: UnclaimedRow }
	| { do: "abort"; stop: UnclaimedRow }
	| { do: "abortWhenStarted"; stop: UnclaimedRow; target: string }
	| { do: "exit"; row: UnclaimedRow; exit: Exclude<Exit, "dead" | "stopped"> }
	| { do: "exit"; row: UnclaimedRow; exit: "dead"; why: string }
	| { do: "fail"; row: UnclaimedRow; why: string; retry: "never" | "backoff" | "now" }
	| { do: "close"; row: ClaimedRow }
	| { do: "wait"; row: Row; why: string; until?: number };

export interface DrainOptions {
	tick?: boolean;
}

export const PERSON_SEND_GRACE_MS = 10_000;
export const NO_TURN_WHY = "pi did not start a turn for it";

export const PERSON_RING_WAIT_MS = 2_000;

export function changesSomething(actions: readonly Action[]): boolean {
	return actions.some((a) => a.do === "append" || a.do === "turn" || a.do === "exit" || a.do === "close" || a.do === "fail");
}

export function queueOrder(rows: readonly Row[]): Row[] {
	const turns = rows.filter((row) => row.kind === "input" && row.wake === "turn");
	const turnOrder = [...turns.filter((row) => typedByPerson(row.source)), ...turns.filter((row) => !typedByPerson(row.source))];
	return rows.filter((row) => row.kind === "input").map((row) => (row.wake === "turn" ? turnOrder.shift()! : row));
}

export interface JobsView {
	exists(id: string): boolean;
	enabled(id: string): boolean;
	goalActive(sessionId: string): boolean;
	paused?(): string | undefined;
}

export const jobOf = (source: string): string | undefined => {
	for (const prefix of ["cron:", "cron-run:", "wake:"]) if (source.startsWith(prefix)) return source.slice(prefix.length);
	return undefined;
};

export function runningRun(job: { readonly id: string; readonly status: { readonly run?: { readonly runId: string } } }, rows: readonly Row[]): string | undefined {
	return job.status.run?.runId ?? jobClaim(job.id, rows)?.run.id;
}

export function jobClaim(jobId: string, rows: readonly Row[]): ClaimedRow | undefined {
	return rows.find((r): r is ClaimedRow => r.run !== undefined && jobOf(r.source) === jobId);
}

export function heldTurns(jobs: readonly { readonly id: string; readonly stateful: boolean; readonly sessionId?: string; readonly status: { readonly run?: unknown } }[], rowsOf: (sessionId: string) => readonly Row[], alive: (row: ClaimedRow) => boolean = claimAlive): Array<{ jobId: string; run: ClaimedRow["run"] }> {
	return jobs.flatMap((job) => {
		if (job.stateful || !job.sessionId || job.status.run) return [];
		const claimed = jobClaim(job.id, rowsOf(job.sessionId));
		return claimed && alive(claimed) ? [{ jobId: job.id, run: claimed.run }] : [];
	});
}

export function jobQueued(jobId: string, rows: readonly Row[]): boolean {
	return rows.some((r) => r.kind === "input" && r.collapse_key === plainCollapseKey(jobId));
}

export interface QueuedPrompt {
	since: string;
	reason?: string;
}

export function queuedPrompt(job: { readonly id: string; readonly status: { readonly run?: { readonly runId: string } } }, rows: readonly Row[], now: number): QueuedPrompt | undefined {
	const row = rows.find((r) => r.kind === "input" && jobOf(r.source) === job.id && !r.run && r.id !== job.status.run?.runId && r.payload?.text.startsWith(`[Trigger ${r.id}] `) && modeOf("conversation", r.kind, r.source, r.wake) === r.mode && r.attempts < DEAD_AFTER_ATTEMPTS);
	if (!row) return undefined;
	const created = Date.parse(row.created_at);
	const since = Number.isFinite(created) ? stamp(created) : "?";
	const until = row.not_before === undefined ? NaN : Date.parse(row.not_before);
	if (!Number.isFinite(until) || until <= now) return { since };
	return { since, reason: `${row.last_error ? `${row.last_error}; ` : ""}backing off until ${stamp(until)}` };
}

export function formatWait(ms: number): string {
	if (!Number.isFinite(ms)) return "?";
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.floor(s / 60)}m`;
	if (s < 86_400) return `${Math.floor(s / 3600)}h`;
	return `${Math.floor(s / 86_400)}d`;
}

function holdsLane(row: Row, view: ExecutorView, own: readonly Action[]): boolean {
	return row.wake === "turn" && (view.inFlightSince?.has(row.id) === true || view.unstarted?.has(row.id) === true) && !own.some((a) => a.do === "exit" || a.do === "fail");
}

export const ANSWER_ROW_WAITS = "an answer: it runs outside this drain";

export const OLD_CLAIM_WAITS = "a claim queued before the upgrade: it waits for the conversion";

export function isOldClaim(row: Row): boolean {
	return row.kind === "input" && (row.source as string).startsWith("inbox:");
}

export function decideDrain(lane: Lane["kind"], rows: readonly Row[], proof: Proof, jobs: JobsView, view: ExecutorView, now: number, opts: DrainOptions = {}): Action[] {
	const actions: Action[] = [];
	const queued = new Map(rows.flatMap((row) => (row.kind === "input" && !row.run && !isAnswerRow(row) ? [[row.id, row] as const] : [])));
	const inputs = queueOrder(rows);
	const cancelled = new Set<string>();
	for (const row of rows) {
		if (row.kind === "input") continue;
		let done = false;
		const target = row.target;
		const named = target && "id" in target ? queued.get(target.id) : undefined;
		if (named && isLocal(named) && !view.mine(named) && view.producerAlive(named)) continue;
		if (target && "id" in target) {
			if (row.kind === "stop" && view.running?.requestId === target.id) {
				actions.push({ do: "abort", stop: row });
				done = true;
			} else if (row.kind === "stop" && view.inFlight.has(target.id)) {
				actions.push({ do: "abortWhenStarted", stop: row, target: target.id });
				done = true;
			} else if (row.kind === "cancel" && view.inFlight.has(target.id) && view.running?.requestId !== target.id && queued.has(target.id) && !cancelled.has(target.id)) {
				cancelled.add(target.id);
				actions.push({ do: "abortWhenStarted", stop: row, target: target.id });
				actions.push({ do: "exit", row: queued.get(target.id)!, exit: "cancelled" });
				done = true;
			} else if (queued.has(target.id) && !view.inFlight.has(target.id) && !cancelled.has(target.id)) {
				cancelled.add(target.id);
				actions.push({ do: "exit", row: queued.get(target.id)!, exit: "cancelled" });
				done = true;
			}
		} else if (target && row.kind === "stop" && view.running && Date.parse(view.running.startedAt) < Date.parse(target.started_before)) {
			actions.push({ do: "abort", stop: row });
			done = true;
		}
		actions.push({ do: "exit", row, exit: done ? "delivered" : "stale" });
	}

	type Sorted = { actions: Action[]; holding: boolean; ready?: UnclaimedRow };
	const settled = (...own: Action[]): Sorted => ({ actions: own, holding: false });

	const claimed = (row: ClaimedRow): Sorted => (view.claimLive(row) ? { actions: [{ do: "wait", row, why: "running" }], holding: true } : settled({ do: "close", row }));

	const unclaimed = (row: UnclaimedRow): Sorted => {
		const actions: Action[] = [];
		const done = (): Sorted => ({ actions, holding: holdsLane(row, view, actions) });
		if (landed(row, proof)) {
			actions.push({ do: "exit", row, exit: "delivered" });
			return done();
		}
		const gone = view.gone?.get(row.id);
		if (gone === "stopped") {
			actions.push({ do: "exit", row, exit: "cancelled" });
			return done();
		}
		const wait = (why: string, until?: number) => actions.push({ do: "wait", row, why, ...(until === undefined ? {} : { until }) });
		const paused = row.source !== "person" && !isLocal(row) ? jobs.paused?.() : undefined;
		if (paused !== undefined) {
			wait(paused);
			return done();
		}
		const leaveHeld = (): void => {
			if (view.inFlight.has(row.id) && view.running?.requestId !== row.id) actions.push({ do: "abortWhenStarted", stop: row, target: row.id });
		};
		const since = view.inFlightSince?.get(row.id);
		const refused = opts.tick && since !== undefined && view.idle && now - since >= PERSON_SEND_GRACE_MS;
		if (row.source === "person") {
			if (row.last_error !== undefined) {
				wait(`pi refused it: ${row.last_error}`);
				return done();
			}
			if (refused) {
				actions.push({ do: "fail", row, why: NO_TURN_WHY, retry: "never" });
				return done();
			}
		} else if (refused) {
			actions.push({ do: "fail", row, why: NO_TURN_WHY, retry: "backoff" });
			return done();
		}
		if (gone === "lost") {
			actions.push({ do: "fail", row, why: "pi dropped it before it was written", retry: row.source === "person" ? "never" : "backoff" });
			return done();
		}
		if (row.source !== "person" && gone === "dropped") {
			actions.push({ do: "fail", row, why: "pi dropped it before it was written", retry: "now" });
			if (row.attempts + 1 >= DEAD_AFTER_ATTEMPTS) return done();
		}
		if (row.attempts >= DEAD_AFTER_ATTEMPTS) {
			actions.push({ do: "exit", row, exit: "dead", why: `failed ${row.attempts} times${row.last_error ? `: ${row.last_error}` : ""}` });
			return done();
		}
		if (!row.payload?.text && !(row.source === "person" && row.payload?.images?.length)) {
			actions.push({ do: "exit", row, exit: "dead", why: "an input row without text" });
			return done();
		}
		if (carriesPrefix(row.source) && !row.payload?.text.startsWith(`[Trigger ${row.id}] `)) {
			actions.push({ do: "exit", row, exit: "dead", why: "an input row without its [Trigger <id>] prefix" });
			return done();
		}
		if (modeOf(lane, row.kind, row.source, row.wake) !== row.mode) {
			actions.push({ do: "exit", row, exit: "refused" });
			return done();
		}
		const jobId = jobOf(row.source);
		if (jobId !== undefined) {
			let job: { exists: boolean; enabled: boolean };
			try {
				const exists = jobs.exists(jobId);
				job = { exists, enabled: exists && jobs.enabled(jobId) };
			} catch (err: any) {
				wait(`cannot read the jobs: ${redact(errorText(err))}`);
				return done();
			}
			if (!job.exists) {
				leaveHeld();
				actions.push({ do: "exit", row, exit: "job-removed" });
				return done();
			}
			if (!job.enabled && !row.source.startsWith("cron-run:")) {
				wait("its job is disabled");
				return done();
			}
		}
		if (isLocal(row) && !view.mine(row) && view.producerAlive(row)) {
			wait("runs in the window that produced it");
			return done();
		}
		if (row.source === "goal" && !jobs.goalActive(row.lane)) {
			leaveHeld();
			actions.push({ do: "exit", row, exit: "stale" });
			return done();
		}
		if (!CEILING[view.kind](row.mode)) {
			wait(`${row.mode} rows wait for a window`);
			return done();
		}
		const blocked = view.blocked(row);
		if (blocked !== undefined) {
			wait(blocked);
			return done();
		}
		if (row.not_before !== undefined && Date.parse(row.not_before) > now) {
			wait(`backing off until ${row.not_before}`);
			return done();
		}
		if (view.inFlight.has(row.id)) {
			wait("handed to pi, not yet in the conversation");
			return done();
		}
		if (row.source === "person" && !view.producerAlive(row)) {
			wait("its producer is gone");
			return done();
		}
		if (row.source === "person" && view.believed && !view.believed(row) && now - Date.parse(row.created_at) < PERSON_RING_WAIT_MS) {
			wait("waiting for the page's ring", Date.parse(row.created_at) + PERSON_RING_WAIT_MS);
			return done();
		}
		return { actions, holding: false, ready: row };
	};

	const answer = (row: Row): Sorted => ({ actions: [{ do: "wait", row, why: ANSWER_ROW_WAITS }], holding: row.run !== undefined && view.claimLive(row) });

	const oldClaim = (row: Row): Sorted => ({ actions: [{ do: "wait", row, why: OLD_CLAIM_WAITS }], holding: false });
	const sorted = inputs.filter((row) => !cancelled.has(row.id)).map((row) => (isAnswerRow(row) ? answer(row) : isOldClaim(row) ? oldClaim(row) : row.run ? claimed(row) : unclaimed(row)));
	const taken = sorted.some((s) => s.holding);
	let busy = !view.idle;
	for (const { actions: own } of sorted) actions.push(...own.filter((a) => a.do === "abortWhenStarted"));
	for (const { actions: own, holding, ready } of sorted) {
		actions.push(...own.filter((a) => a.do !== "abortWhenStarted"));
		if (holding) busy = true;
		if (!ready) continue;
		if (ready.wake !== "turn") {
			actions.push({ do: "append", row: ready, wakeAgent: busy });
			continue;
		}
		if (busy || taken) {
			actions.push({ do: "wait", row: ready, why: "pi is busy" });
			continue;
		}
		busy = true;
		actions.push({ do: "turn", row: ready });
	}
	return actions;
}

export type TurnSent = "sent" | "lease-lost" | "no-slot";

export interface Executor {
	close?(row: ClaimedRow, now: number): Promise<{ end: RunEnd; outcome: "removed" | "waiting" | "failed" | "dead" }>;
	holds(lane: LaneId): boolean;
	view(lane: LaneId): ExecutorView;
	proof(lane: LaneId): Proof;
	turn(row: UnclaimedRow, now: number): TurnSent | Promise<TurnSent>;
	append(row: UnclaimedRow, wakeAgent: boolean): TurnSent;
	abort(): void;
	abortWhenStarted(id: string): void;
	refused(id: string): void;
}

export interface EngineSinks {
	jobs: JobsView;
	inbox: Pick<Inbox, "appendOnce" | "fileOnce">;
	audit: Pick<TriggerStore, "appendAudit" | "listAudit">;
	ledger: Pick<JobStore, "load" | "disable" | "appendRun">;
	counts(jobId: string): SettleCounts;
	self(): Row["created_by"];
}

export interface DrainResult {
	delivered: string[];
	removed: string[];
	failed: string[];
	dead: string[];
	waiting: string[];
	retryAt?: number;
}

const stripPrefix = (text: string) => text.replace(/^\[Trigger [^\]]+\]\s*/, "");

export function deadLetterText(why: string, prompt: string): string {
	return `could not be delivered (${why}): ${prompt}`;
}

export function deadLetterParts(entry: { text: string; undelivered?: true }, text = entry.text): { why: string; prompt: string } | undefined {
	if (!entry.undelivered) return undefined;
	const m = /^could not be delivered \((.*?)\): ([\s\S]*)$/.exec(text);
	return m ? { why: m[1], prompt: m[2] } : undefined;
}

async function deadLetter(store: RequestStore, sinks: EngineSinks, row: Row, why: string): Promise<void> {
	const session = parseLane(row.lane)?.kind === "conversation" ? { session_id: row.lane } : {};
	const text = stripPrefix(row.payload?.text ?? "");
	const cwd = row.payload?.cwd ?? "";
	const rule = row.source.startsWith("rule:") ? row.source.slice("rule:".length) : undefined;
	if (rule !== undefined) {
		if (!checkDecidedFinding(sinks.audit, row.id)) await sinks.inbox.appendOnce({ source: `trigger:${rule}`, run_id: row.id, job_id: rule, cwd, text: text || `rule result ${row.id}`, ...session, lane: row.lane }, { run_id: row.id, source: `trigger:${rule}` });
	}
	else await sinks.inbox.fileOnce({ source: row.source, run_id: row.id, cwd, text: deadLetterText(why, firstChars(text, DEAD_LETTER_CHARS) || `${row.kind} request ${row.id}`), ...session, lane: row.lane, undelivered: true }, findingId(`dead | ${row.lane} | ${row.id}`));
	sinks.audit.appendAudit({ cwd, type: "request", traceId: row.id, state: "dead", sourceLabel: row.source, eventLabel: row.lane, summary: text, details: { session_id: row.lane, kind: row.kind, attempts: row.attempts, last_error: row.last_error, reason: why } });
	store.remove(row.lane, [row.id]);
}

async function failRow(store: RequestStore, sinks: EngineSinks, row: Row, why: string, retry: "never" | "backoff" | "now", now: number): Promise<"failed" | "dead"> {
	const attempts = row.attempts + 1;
	if (row.source !== "person" && attempts >= DEAD_AFTER_ATTEMPTS) {
		await deadLetter(store, sinks, { ...row, attempts, last_error: why }, `failed ${attempts} times: ${why}`);
		return "dead";
	}
	store.update(row.lane, row.id, { attempts, last_error: why, ...(retry === "backoff" ? { not_before: stamp(now + backoffFor(attempts)) } : {}), ...(row.run ? { run: undefined } : {}) });
	sinks.audit.appendAudit({ cwd: row.payload?.cwd ?? "", type: "request", traceId: row.id, state: "failed", sourceLabel: row.source, eventLabel: row.lane, details: { session_id: row.lane, attempts, error: why } });
	return "failed";
}

function leaveRow(store: RequestStore, sinks: EngineSinks, row: Row, exit: Exclude<Exit, "dead">): void {
	if (exit !== "delivered" || row.kind !== "input") sinks.audit.appendAudit({ cwd: row.payload?.cwd ?? "", type: "request", traceId: row.id, state: AUDIT_STATE[exit], sourceLabel: row.source, eventLabel: row.lane, details: { session_id: row.lane, kind: row.kind } });
	store.remove(row.lane, [row.id]);
}

export async function applyFate(store: RequestStore, sinks: EngineSinks, row: ClaimedRow, fate: { do: "leave"; exit: "delivered" | "stopped" | "parked" } | { do: "owed" } | { do: "retry"; attempts: number; why: string; wait?: false } | { do: "dead"; attempts: number; why: string }, now: number): Promise<"removed" | "waiting" | "failed" | "dead"> {
	if (fate.do === "leave") {
		leaveRow(store, sinks, row, fate.exit);
		return "removed";
	}
	if (fate.do === "owed") {
		store.update(row.lane, row.id, { run: undefined });
		return "waiting";
	}
	if (fate.do === "dead") {
		await deadLetter(store, sinks, { ...row, attempts: fate.attempts, last_error: fate.why }, `failed ${fate.attempts} times: ${fate.why}`);
		return "dead";
	}
	store.update(row.lane, row.id, { attempts: fate.attempts, last_error: fate.why, not_before: fate.wait === false ? undefined : stamp(now + backoffFor(fate.attempts)), run: undefined });
	sinks.audit.appendAudit({ cwd: row.payload?.cwd ?? "", type: "request", traceId: row.id, state: "failed", sourceLabel: row.source, eventLabel: row.lane, details: { session_id: row.lane, attempts: fate.attempts, error: fate.why } });
	return "failed";
}

const successorId = (jobId: string, rowId: string): string => plainRunId(jobId, `after ${rowId}`);

export interface Closed {
	settlement: Settlement;
	end: RunEnd;
	job?: LoopJob;
	outcome: "removed" | "waiting" | "failed" | "dead";
}

export async function closeRun(store: RequestStore, sinks: EngineSinks, row: ClaimedRow, proof: Proof, now: number, record?: RunRecord): Promise<Closed> {
	const jobId = jobOf(row.source);
	let end = proof.ran(row);
	if (!end) {
		const named = jobId === undefined ? undefined : sinks.ledger.load().find((j) => j.id === jobId);
		const written: RunRecord = record ?? { runId: row.run.id, jobId: jobId ?? (parseLane(row.lane)?.kind === "check" ? row.lane : ""), ...(named?.name ? { jobName: named.name } : {}), stateful: false, cwd: row.payload?.cwd ?? named?.cwd ?? "", pid: row.run.pid, startedAt: row.run.started_at, finishedAt: stamp(now), ok: false, error: INTERRUPTED, findings: 0, droppedFindings: 0, stateUpdated: false, interrupted: true };
		sinks.ledger.appendRun(written);
		end = runEnd(written);
	}
	const closed = end;
	const written = parseLane(row.lane)?.kind === "check" || landed(row, proof);
	const named = jobId === undefined ? undefined : sinks.ledger.load().find((j) => j.id === jobId);
	const settlement = settle(named, closed, written, jobId === undefined ? { streak: 0, interrupted: 0 } : sinks.counts(jobId));
	const job = named && settlement.disable ? (await sinks.ledger.disable(named.id, settlement.disable)) ?? named : named;
	const fate = settlement.row;
	if (job && fate.do === "leave" && fate.exit === "delivered" && fate.successor) store.appendIfAbsent(plainJobRow(job, successorId(job.id, row.id), `cron:${job.id}`, "", sinks.self(), now));
	let outcome: Closed["outcome"];
	if (fate.do === "leave") {
		leaveRow(store, sinks, row, fate.exit);
		outcome = "removed";
	} else if (fate.do === "owed") {
		store.update(row.lane, row.id, { run: undefined });
		outcome = "waiting";
	} else outcome = await failRow(store, sinks, row, fate.why, "backoff", now);
	return { settlement, end: closed, job, outcome };
}

export function drain(sessionId: string, store: RequestStore, executor: Executor, now: number, sinks: EngineSinks, opts: DrainOptions = {}): Promise<DrainResult> {
	const key = `${store.dir}\0${sessionId}`;
	const asked = Date.now();
	const next = (draining.get(key) ?? Promise.resolve()).then(() => drainOnce(sessionId, store, executor, now, sinks, opts, asked));
	const settled = next.catch(() => undefined);
	draining.set(key, settled);
	settled
		.then(() => {
			if (draining.get(key) === settled) draining.delete(key);
		})
		.catch(() => undefined);
	return next;
}
const draining = new Map<string, Promise<unknown>>();

async function drainOnce(sessionId: string, store: RequestStore, executor: Executor, now: number, sinks: EngineSinks, opts: DrainOptions, asked = Date.now()): Promise<DrainResult> {
	const moment = () => now + (Date.now() - asked);
	const out: DrainResult = { delivered: [], removed: [], failed: [], dead: [], waiting: [] };
	const view = executor.view(sessionId);
	const own = (row: Row) => view.mine(row) && (isLocal(row) || (row.source === "person" && view.holderDelivers === false));
	const listed = store.list(sessionId);
	const ownIds = new Set(listed.filter(own).map((row) => row.id));
	const ours = (row: Row) => own(row) || ((row.kind === "stop" || row.kind === "cancel") && !!row.target && "id" in row.target && ownIds.has(row.target.id));
	const may = (row?: Row) => executor.holds(sessionId) || (!!row && ours(row));
	const rows = may() ? listed : listed.filter(ours);
	const lane = parseLane(sessionId);
	if (!rows.length || !lane) return out;
	const actions = decideDrain(lane.kind, rows, executor.proof(sessionId), sinks.jobs, view, now, opts);
	const failed = async (row: Row, why: string, retry: "never" | "backoff" | "now"): Promise<void> => {
		out.failed.push(row.id);
		if ((await failRow(store, sinks, row, why, retry, now)) === "dead") out.dead.push(row.id);
	};
	const leave = (row: Row, exit: Exclude<Exit, "dead">): void => {
		leaveRow(store, sinks, row, exit);
		out.removed.push(row.id);
	};
	apply: for (const action of actions) {
		if (!may("row" in action ? action.row : "stop" in action ? action.stop : undefined)) break;
		switch (action.do) {
			case "wait":
				out.waiting.push(action.row.id);
				if (action.until !== undefined && (out.retryAt === undefined || action.until < out.retryAt)) out.retryAt = action.until;
				break;
			case "exit":
				if (action.exit === "dead") {
					await deadLetter(store, sinks, action.row, action.why);
					out.dead.push(action.row.id);
					break;
				}
				leave(action.row, action.exit);
				break;
			case "close": {
				const closed = executor.close
					? await executor.close(action.row, now)
					: await closeRun(store, sinks, action.row, executor.proof(sessionId), now);
				if (closed.outcome === "dead") out.failed.push(action.row.id);
				out[closed.outcome].push(action.row.id);
				break;
			}
			case "abort":
				executor.abort();
				break;
			case "abortWhenStarted":
				executor.abortWhenStarted(action.target);
				break;
			case "fail":
				await failed(action.row, action.why, action.retry);
				executor.refused(action.row.id);
				break;
			case "append":
			case "turn": {
				const row = action.row;
				const current = executor.view(sessionId);
				if (current.inFlight.has(row.id) || landed(row, executor.proof(sessionId)) || current.blocked(row) !== undefined) break;
				try {
					if (action.do === "turn" && !carriesPrefix(row.source) && !store.update(sessionId, row.id, { handed_at: stamp(moment()) })) break;
					const handed = action.do === "append" ? executor.append(row, action.wakeAgent) : executor.turn(row, now);
					const sent = typeof handed === "string" ? handed : await handed;
					if (sent === "lease-lost") break apply;
					if (sent === "no-slot") { out.waiting.push(row.id); break apply; }
				} catch (err: any) {
					const queued = store.list(sessionId).find((r) => r.id === row.id);
					if (queued && !queued.run) await failed(queued, redact(errorText(err)), "backoff");
					break;
				}
				out.delivered.push(row.id);
				if (landed(row, executor.proof(sessionId)) && store.removeIf(sessionId, row.id, (r) => !r.run).outcome === "removed") out.removed.push(row.id);
				break;
			}
		}
	}
	return out;
}

export async function bury(sessionId: ConversationId, store: RequestStore, sinks: EngineSinks, why: string): Promise<string[]> {
	const ids: string[] = [];
	for (const row of store.list(sessionId)) {
		if (isAnswerRow(row)) continue;
		if (row.kind === "input" && row.source !== "person" && row.source !== "answer") await deadLetter(store, sinks, row, why);
		else {
			sinks.audit.appendAudit({ cwd: "", type: "request", traceId: row.id, state: AUDIT_STATE.stale, sourceLabel: row.source, eventLabel: row.lane, details: { session_id: row.lane, kind: row.kind, reason: why } });
			store.remove(sessionId, [row.id]);
		}
		ids.push(row.id);
	}
	return ids;
}
