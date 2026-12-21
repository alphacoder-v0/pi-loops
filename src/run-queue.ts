/**
 * Persistent admission for pi-loops automation runs.
 *
 * The request queue owns conversation delivery and `runs.jsonl` owns run history. This store keeps
 * only the small amount of state needed to decide which automation run may start across processes.
 * Queue entries point at an existing request or run intent and deliberately do not copy prompts.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { clockStore } from "./clock.ts";
import { jobOf, plainRunId } from "./engine.ts";
import { newId } from "./id.ts";
import { type ProcessProbe, procStart, systemProbe, writerAlive } from "./lease.ts";
import { withFileLockSync, writeFileAtomic } from "./lock.ts";
import type { LaneId } from "./lane.ts";
import type { RequestStore, Row } from "./requests.ts";
import { stamp } from "./schedule.ts";

const RUN_QUEUE_FILE = "run-queue.json";
const RUN_QUEUE_LOCK = "run-queue.lock";
const RUN_QUEUE_VERSION = 1;
const RUN_QUEUE_TERMINAL_KEEP = 200;
const RUN_QUEUE_LEASE_MS = 60_000;

type RunRequestKind = "cron" | "trigger" | "goal" | "manual" | "maker" | "checker" | "push";
type RunRequestState = "queued" | "running" | "completed" | "failed" | "cancelled";

/** The process identity held by an active queue item. `procStart` protects against pid reuse. */
export interface QueueOwner {
	pid: number;
	instance: string;
	procStart?: string;
}

/** A durable automation admission item. Prompt and model data stay in their existing stores. */
interface RunRequest {
	v: typeof RUN_QUEUE_VERSION;
	id: string;
	sourceId?: string;
	lane?: LaneId;
	jobId?: string;
	sessionId?: string;
	parentRunId?: string;
	kind: RunRequestKind;
	label: string;
	cwd?: string;
	priority: number;
	coalesceKey?: string;
	state: RunRequestState;
	attempt: number;
	scheduledAt?: string;
	enqueuedAt: string;
	startedAt?: string;
	finishedAt?: string;
	claimedBy?: QueueOwner;
	leaseUntil?: string;
	heartbeatAt?: string;
	collapsedCount: number;
	cancelRequested?: boolean;
	error?: string;
	recoveryReason?: string;
	runId?: string;
	lastSourceId?: string;
	offeredAt?: string;
	deferUntil?: string;
}

export interface EnqueueRunInput {
	id?: string;
	sourceId?: string;
	lane?: LaneId;
	jobId?: string;
	sessionId?: string;
	parentRunId?: string;
	kind: RunRequestKind;
	label: string;
	cwd?: string;
	priority?: number;
	coalesceKey?: string;
	scheduledAt?: string;
	enqueuedAt?: string;
}

interface RunQueueFilter {
	state?: RunRequestState | readonly RunRequestState[];
	jobId?: string;
	sessionId?: string;
	coalesceKey?: string;
}

interface RunQueueSummary {
	active: number;
	queued: number;
	limit: number;
	oldestQueuedAt?: string;
	items: RunRequest[];
}

interface RunQueueItemView {
	runId: string;
	jobId?: string;
	label: string;
	kind: RunRequestKind;
	state: Extract<RunRequestState, "queued" | "running">;
	position?: number;
	createdAt: string;
	startedAt?: string;
	collapsedCount?: number;
	cancellable: boolean;
	stoppable?: boolean;
	recovered?: boolean;
}

export interface RunQueueSnapshot {
	active: number;
	queued: number;
	limit: number;
	paused: boolean;
	oldestQueuedAt?: string;
	items: RunQueueItemView[];
}

interface RunQueueFile {
	v: typeof RUN_QUEUE_VERSION;
	items: RunRequest[];
}

const KINDS = new Set<RunRequestKind>(["cron", "trigger", "goal", "manual", "maker", "checker", "push"]);
const STATES = new Set<RunRequestState>(["queued", "running", "completed", "failed", "cancelled"]);

function objectOf(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function validOwner(value: unknown): value is QueueOwner {
	return objectOf(value) && typeof value.pid === "number" && Number.isInteger(value.pid) && value.pid > 0 &&
		typeof value.instance === "string" && value.instance.length > 0 &&
		(value.procStart === undefined || typeof value.procStart === "string");
}

function validItem(value: unknown): value is RunRequest {
	return objectOf(value) && value.v === RUN_QUEUE_VERSION && validItemIdentity(value) && validItemCounters(value) &&
		validItemTimes(value) && validClaim(value) && (value.claimedBy === undefined || validOwner(value.claimedBy)) &&
		(value.cancelRequested === undefined || typeof value.cancelRequested === "boolean");
}

function validItemIdentity(value: Record<string, unknown>): boolean {
	return typeof value.id === "string" && value.id.length > 0 && typeof value.kind === "string" && KINDS.has(value.kind as RunRequestKind) &&
		typeof value.state === "string" && STATES.has(value.state as RunRequestState) && typeof value.label === "string" &&
		typeof value.priority === "number" && Number.isFinite(value.priority);
}

function validItemCounters(value: Record<string, unknown>): boolean {
	return typeof value.attempt === "number" && Number.isInteger(value.attempt) && value.attempt >= 0 &&
		typeof value.collapsedCount === "number" && Number.isInteger(value.collapsedCount) && value.collapsedCount >= 0;
}

function validClaim(value: Record<string, unknown>): boolean {
	if (value.state !== "running") return true;
	return validOwner(value.claimedBy) && typeof value.leaseUntil === "string" &&
		Number.isFinite(Date.parse(value.leaseUntil));
}

function validItemTimes(value: Record<string, unknown>): boolean {
	return typeof value.enqueuedAt === "string" && Number.isFinite(Date.parse(value.enqueuedAt)) &&
		optionalStringFields(value, [
			"sourceId", "lane", "jobId", "sessionId", "parentRunId", "cwd", "coalesceKey", "scheduledAt",
			"startedAt", "finishedAt", "leaseUntil", "heartbeatAt", "error", "recoveryReason", "runId",
			"lastSourceId", "offeredAt", "deferUntil",
		]);
}

function optionalStringFields(value: Record<string, unknown>, fields: readonly string[]): boolean {
	return fields.every((field) => value[field] === undefined || typeof value[field] === "string");
}

function copy(item: RunRequest): RunRequest {
	return { ...item, ...(item.claimedBy ? { claimedBy: { ...item.claimedBy } } : {}) };
}

function stateError(file: string, reason: string): Error {
	return new Error(`invalid ${RUN_QUEUE_FILE} at ${file}: ${reason}`);
}

function order(a: RunRequest, b: RunRequest): number {
	if (a.priority !== b.priority) return b.priority - a.priority;
	const at = Date.parse(a.enqueuedAt) - Date.parse(b.enqueuedAt);
	return at; // Stable sort preserves insertion order for equal timestamps.
}

function terminal(item: RunRequest): boolean {
	return item.state === "completed" || item.state === "failed" || item.state === "cancelled";
}

function ownerSame(a: QueueOwner | undefined, b: QueueOwner): boolean {
	return !!a && a.pid === b.pid && a.instance === b.instance && a.procStart === b.procStart;
}

function recordTick(item: RunRequest, scheduledAt?: string): void {
	if (scheduledAt && item.scheduledAt && Date.parse(scheduledAt) <= Date.parse(item.scheduledAt)) return;
	item.collapsedCount += 1;
	if (scheduledAt) item.scheduledAt = scheduledAt;
}

function updateWaiting(item: RunRequest, input: EnqueueRunInput): RunRequest {
	if (item.state === "queued" && input.scheduledAt && item.scheduledAt) recordTick(item, input.scheduledAt);
	return copy(item);
}

function collapse(items: RunRequest[], input: EnqueueRunInput): RunRequest | undefined {
	if (!input.coalesceKey) return undefined;
	const waiting = items.find((item) => item.state === "queued" && item.coalesceKey === input.coalesceKey);
	if (!waiting) return undefined;
	waiting.lastSourceId = input.id;
	recordTick(waiting, input.scheduledAt);
	return copy(waiting);
}

function cloneFile(file: RunQueueFile): RunQueueFile {
	return { v: file.v, items: file.items.map(copy) };
}

/** A JSON file protected by the existing mkdir lock and written atomically. */
export class RunQueueStore {
	readonly dir: string;
	readonly file: string;
	readonly lock: string;
	private readonly probe: ProcessProbe;
	private writeFailed = false;
	readonly leaseMs: number;

	constructor(dir: string, opts: { owner?: QueueOwner; probe?: ProcessProbe; leaseMs?: number } = {}) {
		this.dir = dir;
		this.file = path.join(dir, RUN_QUEUE_FILE);
		this.lock = path.join(dir, RUN_QUEUE_LOCK);
		this.probe = opts.probe ?? systemProbe;
		this.leaseMs = opts.leaseMs ?? RUN_QUEUE_LEASE_MS;
		if (!Number.isInteger(this.leaseMs) || this.leaseMs < 1_000) throw new Error("run queue lease must be at least one second");
	}

	/** Add one intent, or return the existing item when the same id was already recorded. */
	enqueue(input: EnqueueRunInput, now = Date.now()): RunRequest {
		return this.mutate((file) => {
			const exact = input.id === undefined ? undefined : [...file.items].reverse().find((item) =>
				item.id === input.id || item.sourceId === input.id || item.lastSourceId === input.id);
			if (exact && !terminal(exact)) return updateWaiting(exact, input);
			// Cancellation is a decision about this request id. A later producer drain must not turn
			// the same request back into work. Explicit retries use a new request id.
			if (exact?.state === "cancelled") return copy(exact);
			// A retried request keeps its source id but gets a fresh queue item. Reusing a completed item
			// would make an interrupted request permanently unclaimable while reusing an active item would
			// break idempotency.
			const id = exact ? newId("run") : input.id ?? newId("run");
			const waiting = collapse(file.items, input);
			if (waiting) return waiting;
			const item: RunRequest = {
				v: RUN_QUEUE_VERSION,
				id,
				sourceId: input.sourceId ?? input.id,
				lane: input.lane,
				jobId: input.jobId,
				sessionId: input.sessionId,
				parentRunId: input.parentRunId,
				kind: input.kind,
				label: input.label,
				cwd: input.cwd,
				priority: input.priority ?? 0,
				coalesceKey: input.coalesceKey,
				state: "queued",
				attempt: 0,
				scheduledAt: input.scheduledAt,
				enqueuedAt: input.enqueuedAt ?? stamp(now),
				collapsedCount: 0,
			};
			file.items.push(item);
			return copy(item);
		});
	}

	/** Claim the next queued item when the shared active limit has room. */
	claimNext(owner: QueueOwner, limit: number, now = Date.now()): RunRequest | undefined {
		return this.mutate((file) => this.claimInFile(file, owner, limit, now));
	}

	/** Claim one known item, used by a producer that already owns its request row. */
	claim(id: string, owner: QueueOwner, limit: number | (() => number), now = Date.now()): RunRequest | undefined {
		// A process can wait for this lock while the limit changes. Read it after taking the lock.
		return this.mutate((file) => {
			const capacity = typeof limit === "number" ? limit : limit();
			return this.claimInFile(file, owner, capacity, now, id);
		});
	}

	/** Associate the actual run id after the existing RunList/RequestStore claim succeeds. */
	attachRun(id: string, owner: QueueOwner, runId: string): boolean {
		return this.updateRunning(id, owner, (item) => { item.runId = runId; });
	}

	/** Extend a live claim. Expired leases are never recovered while the owner process is alive. */
	heartbeat(id: string, owner: QueueOwner, now = Date.now()): boolean {
		return this.updateRunning(id, owner, (item) => {
			item.heartbeatAt = stamp(now);
			item.leaseUntil = stamp(now + this.leaseMs);
		});
	}

	/** Return an item to the queue when the downstream claim could not be completed. */
	requeue(id: string, owner: QueueOwner, reason?: string, now = Date.now()): boolean {
		return this.updateRunning(id, owner, (item) => {
			item.state = "queued";
			resetClaim(item);
			if (reason) item.recoveryReason = reason;
			item.runId = undefined;
			item.deferUntil = stamp(now + 1000);
		});
	}

	complete(id: string, owner: QueueOwner, now = Date.now()): boolean {
		return this.finish(id, owner, "completed", undefined, now);
	}

	fail(id: string, owner: QueueOwner, error: string, now = Date.now()): boolean {
		return this.finish(id, owner, "failed", error, now);
	}

	cancelRunning(id: string, owner: QueueOwner, now = Date.now()): boolean {
		return this.mutate((file) => {
			const item = file.items.find((candidate) => (candidate.id === id || candidate.runId === id) && candidate.state === "running");
			if (!item || !ownerSame(item.claimedBy, owner)) return false;
			item.state = "cancelled";
			item.finishedAt = stamp(now);
			item.cancelRequested = undefined;
			clearLease(item);
			return true;
		});
	}

	/** Settle a request whose downstream row was closed after its claiming process disappeared. */
	settleExternal(id: string, state: Exclude<RunRequestState, "running"> = "completed", error?: string,
		now = Date.now()): boolean {
		return this.mutate((file) => {
			const item = file.items.find((candidate) =>
				!terminal(candidate) && (candidate.id === id || candidate.runId === id || candidate.sourceId === id));
			if (!item) return false;
			if (item.state === "running" && this.ownerAlive(item)) return false;
			if (state === "queued") {
				recover(item);
				return true;
			}
			item.state = state;
			item.finishedAt = stamp(now);
			clearLease(item);
			item.cancelRequested = undefined;
			item.error = error;
			return true;
		});
	}

	/** A person who saw a waiting row must never stop a run that won the claim race. */
	cancelQueued(id: string, now = Date.now(), removeSource = false): RunRequest | undefined {
		return this.mutate((file) => {
			const item = file.items.find((row) => row.state === "queued" && (row.id === id || row.sourceId === id));
			if (!item) return undefined;
			item.state = "cancelled";
			item.finishedAt = stamp(now);
			if (removeSource && item.lane) item.cancelRequested = true;
			return copy(item);
		});
	}

	/** Release the cancellation for pruning only after the source cannot dispatch again. */
	acknowledgeCancellation(id: string): void {
		this.mutate((file) => {
			const item = file.items.find((row) => row.id === id && row.state === "cancelled");
			if (item) item.cancelRequested = undefined;
		});
	}

	/** Cancel queued work immediately. Running work is marked for the existing stop protocol. */
	cancel(id: string, now = Date.now()): RunRequest | undefined {
		return this.mutate((file) => {
			const item = file.items.find((candidate) => candidate.id === id);
			if (!item) return undefined;
			if (item.state === "queued") {
				item.state = "cancelled";
				item.finishedAt = stamp(now);
				item.cancelRequested = undefined;
				item.recoveryReason = undefined;
			} else if (item.state === "running") {
				item.cancelRequested = true;
			}
			return copy(item);
		});
	}

	/** Recover only a claim whose owner is demonstrably dead. A live owner with a late heartbeat is kept. */
	recoverExpired(now = Date.now()): RunRequest[] {
		return this.mutate((file) => this.recoverInFile(file, now));
	}

	list(filter: RunQueueFilter = {}): RunRequest[] {
		return this.readLocked((file) => file.items.filter((item) => matches(item, filter)).map(copy));
	}

	isCancelled(id: string): boolean {
		return this.readLocked((file) => file.items.some((item) =>
			(item.id === id || item.lastSourceId === id || item.sourceId === id) && item.state === "cancelled"));
	}

	/** Watch queue-file replacements so a process with waiting work can wake when another process frees a slot. */
	watch(onChange: () => void): () => void {
		try {
			const watcher = fs.watch(this.dir, (_event, name) => {
				if (String(name ?? "") === path.basename(this.file)) onChange();
			});
			watcher.on("error", () => undefined);
			watcher.unref?.();
			return () => watcher.close();
		} catch {
			// The regular ticker remains the recovery path when a filesystem watcher is unavailable.
			return () => undefined;
		}
	}

	summary(limit: number): RunQueueSummary {
		if (this.writeFailed) throw new Error("could not save the automation queue");
		return this.readLocked((file) => {
			const active = file.items.filter((item) => item.state === "running");
			const queued = file.items.filter((item) => item.state === "queued").sort(order);
			return {
				active: active.length,
				queued: queued.length,
				limit: checkedLimit(limit),
				oldestQueuedAt: queued[0]?.enqueuedAt,
				items: [...active, ...queued].map(copy),
			};
		});
	}

	private claimInFile(file: RunQueueFile, owner: QueueOwner, limit: number, now: number, id?: string) {
		this.recoverInFile(file, now);
		const active = file.items.filter((item) => item.state === "running");
		if (active.length >= checkedLimit(limit)) return undefined;
		const runningJobs = new Set(active.map((item) => item.jobId));
		const ready = file.items.filter((item) => item.state === "queued" &&
			(!item.jobId || !runningJobs.has(item.jobId)) &&
			(!item.deferUntil || Date.parse(item.deferUntil) <= now)).sort(order);
		const item = id === undefined ? ready[0] : ready.find((candidate) => candidate.id === id);
		if (!item) return undefined;
		// Give older producers the first opportunity on a vacancy. A closed window or a paused
		// job must not block unrelated work indefinitely. The watcher wakes the other producers.
		let wait = false;
		for (const earlier of ready) {
			if (earlier === item) break;
			earlier.offeredAt ??= stamp(now);
			if (now - Date.parse(earlier.offeredAt) < 1000) wait = true;
		}
		if (wait) return undefined;
		for (const candidate of ready) candidate.offeredAt = undefined;
		return this.startInFile(item, owner, now);
	}

	private startInFile(item: RunRequest, owner: QueueOwner, now: number): RunRequest {
		item.state = "running";
		item.deferUntil = undefined;
		item.offeredAt = undefined;
		item.attempt += 1;
		item.startedAt = stamp(now);
		item.heartbeatAt = item.startedAt;
		item.leaseUntil = stamp(now + this.leaseMs);
		item.claimedBy = { ...owner };
		item.cancelRequested = undefined;
		return copy(item);
	}

	private finish(id: string, owner: QueueOwner, state: "completed" | "failed", error: string | undefined, now: number): boolean {
		return this.updateRunning(id, owner, (item) => {
			item.state = state;
			item.finishedAt = stamp(now);
			clearLease(item);
			item.cancelRequested = undefined;
			item.error = error;
		});
	}

	private updateRunning(id: string, owner: QueueOwner, update: (item: RunRequest) => void): boolean {
		return this.mutate((file) => {
			const item = file.items.find((candidate) => candidate.id === id);
			if (!item || item.state !== "running" || !ownerSame(item.claimedBy, owner)) return false;
			update(item);
			return true;
		});
	}

	private ownerAlive(item: RunRequest): boolean {
		const owner = item.claimedBy;
		const since = item.heartbeatAt ?? item.startedAt ?? item.enqueuedAt;
		return !!owner && writerAlive(owner.pid, owner.procStart, since, this.probe);
	}

	private recoverInFile(file: RunQueueFile, now: number): RunRequest[] {
		const recovered: RunRequest[] = [];
		for (const item of file.items) {
			if (item.state !== "running" || !item.leaseUntil || Date.parse(item.leaseUntil) > now) continue;
			if (this.ownerAlive(item)) continue;
			recover(item);
			recovered.push(copy(item));
		}
		return recovered;
	}

	private readLocked<T>(read: (file: RunQueueFile) => T): T {
		return withFileLockSync(this.lock, () => read(this.readFile()));
	}

	private mutate<T>(change: (file: RunQueueFile) => T): T {
		return withFileLockSync(this.lock, () => {
			const file = this.readFile();
			const before = JSON.stringify(file);
			const result = change(file);
			pruneTerminal(file);
			if (before !== JSON.stringify(file)) this.writeFile(file);
			return result;
		});
	}

	private readFile(): RunQueueFile {
		let text: string;
		try {
			text = fs.readFileSync(this.file, "utf8");
		} catch (err: any) {
			if (err?.code === "ENOENT") return { v: RUN_QUEUE_VERSION, items: [] };
			throw err;
		}
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch {
			throw stateError(this.file, "not valid JSON");
		}
		if (!objectOf(value) || value.v !== RUN_QUEUE_VERSION) throw stateError(this.file, "unsupported version");
		if (!Array.isArray(value.items) || !value.items.every(validItem)) throw stateError(this.file, "invalid item");
		if (new Set(value.items.map((item) => item.id)).size !== value.items.length) {
			throw stateError(this.file, "duplicate id");
		}
		return { v: RUN_QUEUE_VERSION, items: value.items.map((item) => copy(item)) };
	}

	private writeFile(file: RunQueueFile): void {
		this.writeFailed = true;
		writeFileAtomic(this.file, `${JSON.stringify(cloneFile(file), null, 2)}\n`, 0o600);
		this.writeFailed = false;
	}
}

function checkedLimit(limit: number): number {
	if (!Number.isInteger(limit) || limit < 1) throw new Error("run queue active limit must be at least one");
	return limit;
}

function matches(item: RunRequest, filter: RunQueueFilter): boolean {
	if (filter.state !== undefined) {
		const states = Array.isArray(filter.state) ? filter.state : [filter.state];
		if (!states.includes(item.state)) return false;
	}
	return (filter.jobId === undefined || item.jobId === filter.jobId) &&
		(filter.sessionId === undefined || item.sessionId === filter.sessionId) &&
		(filter.coalesceKey === undefined || item.coalesceKey === filter.coalesceKey);
}

function pendingRemoval(item: RunRequest): boolean {
	return item.state === "cancelled" && !!item.cancelRequested && !item.startedAt && !!item.lane;
}

function pruneTerminal(file: RunQueueFile): void {
	const terminalItems = file.items.filter((item) => terminal(item) && !pendingRemoval(item))
		.sort((a, b) => Date.parse(a.finishedAt ?? a.enqueuedAt) - Date.parse(b.finishedAt ?? b.enqueuedAt));
	if (terminalItems.length <= RUN_QUEUE_TERMINAL_KEEP) return;
	const remove = new Set(terminalItems.slice(0, terminalItems.length - RUN_QUEUE_TERMINAL_KEEP).map((item) => item.id));
	file.items = file.items.filter((item) => !remove.has(item.id));
}

function recover(item: RunRequest): void {
	item.state = "queued";
	resetClaim(item);
	item.runId = undefined;
	item.recoveryReason = "expired lease";
}

function resetClaim(item: RunRequest): void {
	clearLease(item);
	item.startedAt = undefined;
}

function clearLease(item: RunRequest): void {
	item.claimedBy = undefined;
	item.leaseUntil = undefined;
	item.heartbeatAt = undefined;
}

export function runQueueSnapshot(store: RunQueueStore, limit: number, paused = false): RunQueueSnapshot {
	store.recoverExpired();
	const summary = store.summary(limit);
	let position = 0;
	return {
		active: summary.active,
		queued: summary.queued,
		limit: summary.limit,
		paused,
		oldestQueuedAt: summary.oldestQueuedAt,
		items: summary.items.map((item) => ({
			runId: item.runId ?? item.id,
			...(item.jobId ? { jobId: item.jobId } : {}),
			label: item.label,
			kind: item.kind,
			state: item.state as Extract<RunRequestState, "queued" | "running">,
			...(item.state === "queued" ? { position: ++position } : {}),
			createdAt: item.enqueuedAt,
			...(item.startedAt ? { startedAt: item.startedAt } : {}),
			...(item.collapsedCount ? { collapsedCount: item.collapsedCount } : {}),
			cancellable: item.state === "queued" && !item.coalesceKey?.startsWith("answer:"),
			...(item.runId && item.claimedBy?.instance.startsWith("host-") ? { stoppable: true } : {}),
			...(item.recoveryReason === "expired lease" ? { recovered: true } : {}),
		})),
	};
}

/** A later tick can collapse on an existing row without changing the row id. */
export function requestSchedule(row?: Row, fallback?: string): string | undefined {
	return row?.collapsed_slot ?? row?.payload?.slot ?? fallback ?? row?.created_at;
}

/** The source determines which clear action applies, even before the first admission attempt. */
export function isAutomationTurn(row: Pick<Row, "kind" | "source" | "wake">): boolean {
	if (row.kind !== "input" || row.wake !== "turn") return false;
	return !!jobOf(row.source) || row.source.startsWith("push:") || row.source.startsWith("check:") ||
		row.source === "goal" || row.source === "answer";
}

export function conversationRows(rows: Row[]): Row[] {
	return rows.filter((row) => !isAutomationTurn(row));
}

export function checkIntent(row: Row): EnqueueRunInput {
	const cwd = row.payload?.cwd ?? "";
	const kind = row.source.startsWith("push:") ? "push" : row.source === "check:manual" ? "manual" : "trigger";
	return {
		id: row.id, sourceId: row.id, lane: row.lane, kind, cwd, enqueuedAt: row.created_at,
		label: `the check of ${path.basename(cwd) || cwd}`, coalesceKey: `${kind}:${row.id}`,
	};
}

export function conversationIntent(row: Row, name?: string): EnqueueRunInput {
	const jobId = jobOf(row.source);
	const kind = jobId ? (row.source.startsWith("cron-run:") ? "manual" : "cron") :
		row.source === "goal" ? "goal" : row.source.startsWith("push:") ? "push" : "trigger";
	const key = kind === "manual" ? `manual:${row.id}` : jobId ? `cron:${jobId}` :
		kind === "goal" ? `goal:${row.lane}` : `${row.source}:${row.id}`;
	return {
		id: row.id, sourceId: row.id, lane: row.lane, sessionId: row.lane, jobId, kind,
		label: name ?? jobId ?? `${row.source} ${row.id.slice(0, 12)}`, cwd: row.payload?.cwd,
		coalesceKey: key, scheduledAt: requestSchedule(row), enqueuedAt: row.created_at,
	};
}

/** Cancel before removing the exact backing row. An approval has its own cancellation protocol. */
export function cancelAutomation(queue: RunQueueStore, requests: Pick<RequestStore, "removeIf">, id: string): boolean {
	const item = queue.list({ state: "queued" }).find((entry) => entry.id === id);
	if (!item || item.coalesceKey?.startsWith("answer:")) return false;
	const cancelled = queue.cancelQueued(item.id, Date.now(), true);
	if (!cancelled) return false;
	removeCancelledSource(queue, requests, cancelled);
	return true;
}

function removeCancelledSource(queue: RunQueueStore, requests: Pick<RequestStore, "removeIf">, item: RunRequest) {
	if (!item.lane) return;
	const id = item.sourceId ?? item.id;
	// A closed chat can wait for capacity before either its prompt or its clock entry exists.
	if (item.jobId && item.kind === "cron" && item.scheduledAt &&
		plainRunId(item.jobId, item.scheduledAt) === (item.lastSourceId ?? id)) {
		clockStore(queue.dir).closeRun(item.jobId, { slot: item.scheduledAt });
	}
	const taken = requests.removeIf(item.lane, id, (row) =>
		!row.run && row.kind === "input" && row.source !== "person" && row.source !== "answer");
	// The normal crash closer must record an interrupted attempt before we can remove its row.
	if (taken.outcome !== "kept") queue.acknowledgeCancellation(item.id);
}

export function finishCancellations(queue: RunQueueStore, requests: Pick<RequestStore, "removeIf">): void {
	for (const item of queue.list({ state: "cancelled" })) {
		if (pendingRemoval(item)) removeCancelledSource(queue, requests, item);
	}
}

/** The identity used by a process when it owns queue leases. */
export function queueOwner(instance: string): QueueOwner {
	const start = procStart(process.pid);
	return { pid: process.pid, instance, ...(start === undefined ? {} : { procStart: start }) };
}
