/**
 * The one place that answers "may another sub-agent start now".
 *
 * A loop run, a trigger check and the /goal evaluator are the same thing to this process: an
 * in-process pi session with its own model calls and its own bill. `[queue] max_active_runs` (or
 * the legacy `[cron] max_concurrent_runs` fallback)
 * reads as "at most this many sub-agents at once" — that is how anyone sizes it, for memory, for
 * rate limits, for their own money — but the scheduler and the trigger runtime each counted only
 * their own kind against it, so 3 permitted three runs *plus* three checks *plus* an evaluator.
 * One counter, taken from and released by both pipelines, is what makes the number true.
 *
 * The default remains in-process for callers that do not provide a queue. Host runtimes provide a
 * RunQueue backend, which makes the same admission decision global to one loops directory.
 *
 * What a refusal *means* is deliberately not decided here. The scheduler leaves the tick owed and
 * retries; a check lane leaves its row for its next drain. Admission is one question
 * with one answer; what to do with a "no" belongs to the pipeline that asked.
 */

import type { Closed } from "./engine.ts";
import type { EnqueueRunInput, QueueOwner, RunQueueStore } from "./run-queue.ts";

export interface SubagentSlot {
	/** Idempotent: the release sites are `finally` blocks, and more than one can cover a path. */
	release(): void;
	/** Mark a started run complete. Queue-backed callers use this instead of `release`. */
	finish(): void;
	/** Record a started run failure while releasing its active queue lease. */
	fail(error: string): void;
	/** Record a person-stopped run as cancelled. */
	cancel(): void;
	/** Associate the queue item with the run id used by the existing run history and stop route. */
	attachRun(runId: string): void;
}

/** The single production admission seam for cron, trigger, goal and other automation runs. */
export function enqueueAutomationRun(
	slots: SubagentSlots, input: EnqueueRunInput, mode: "start" | "wait" = "start",
): SubagentSlot | undefined {
	return slots.acquire(input, mode);
}

interface PersistentSlotBackend {
	queue: RunQueueStore;
	owner: QueueOwner;
	wake?: () => void;
}

export class SubagentSlots {
	private inUse = 0;
	private wakeScheduled = false;
	private readonly getLimit: () => number;
	private readonly persistent?: PersistentSlotBackend;
	private deferredWake?: NodeJS.Timeout;
	private stopQueueWatch?: () => void;

	constructor(limit: number | (() => number), persistent?: PersistentSlotBackend) {
		this.getLimit = typeof limit === "function" ? limit : () => limit;
		this.persistent = persistent;
	}

	startWatching(): void {
		if (this.stopQueueWatch || !this.persistent) return;
		this.stopQueueWatch = this.persistent.queue.watch(() => this.scheduleWake());
	}

	stopWatching(): void {
		clearTimeout(this.deferredWake);
		this.stopQueueWatch?.();
		this.stopQueueWatch = undefined;
	}

	/** Make a queued request's cancellation sticky before its request row is removed. */
	cancelQueued(id: string): boolean {
		if (!this.persistent) return false;
		try { return this.persistent.queue.cancelQueued(id)?.state === "cancelled"; }
		catch { return false; }
	}

	/** Settle a queue item after another process closed its request row. */
	settleClosed(id: string, { end, outcome }: Pick<Closed, "end" | "outcome">): boolean {
		if (outcome === "waiting" || outcome === "failed") return this.settleExternal(id, "queued");
		if (end.how === "succeeded") return this.settleExternal(id);
		if (end.how === "stopped") return this.settleExternal(id, "cancelled");
		return this.settleExternal(id, "failed", end.how === "failed" ? end.error : "run interrupted");
	}

	settleExternal(id: string, state: "completed" | "failed" | "queued" | "cancelled" = "completed",
		error?: string): boolean {
		if (!this.persistent) return false;
		try {
			const settled = this.persistent.queue.settleExternal(id, state, error);
			if (settled) this.scheduleWake();
			return settled;
		} catch { return false; }
	}

	/** Read live, so a config reload takes effect at the next admission and not at the next restart. */
	get limit(): number {
		return this.getLimit();
	}

	/** What `/triggers running` reports against `limit`, across both pipelines. */
	get inUseCount(): number {
		if (!this.persistent) return this.inUse;
		try {
			return this.persistent.queue.summary(this.limit).active;
		} catch {
			// A corrupt or inaccessible queue must stop new automation instead of falling back to a
			// process-local counter that could violate the shared limit.
			return this.limit;
		}
	}

	/** Never negative: `occupy` can push the count past the limit. */
	get free(): number {
		return Math.max(0, this.limit - this.inUseCount);
	}

	/** Backfill a lane after a restart without rewriting the queue for each known request. */
	publishWaiting(inputs: EnqueueRunInput[]): void {
		if (!this.persistent || !inputs.length) return;
		let known: Set<string>;
		try { known = new Set(this.persistent.queue.list().map((item) => item.sourceId ?? item.id)); }
		catch { return; } // The snapshot reports the outage. Chat must still drain.
		for (const input of inputs) {
			if (!input.id || !known.has(input.id)) enqueueAutomationRun(this, input, "wait");
		}
	}

	/** A slot for work that may be refused; `undefined` when the limit is already reached. */
	acquire(input?: EnqueueRunInput, mode: "start" | "wait" = "start"): SubagentSlot | undefined {
		if (this.persistent) return this.takePersistent(input, mode);
		if (mode === "wait") return undefined;
		if (this.inUse >= this.limit) return undefined;
		return this.take();
	}

	/** Only for callers with a local counter. Persistent admission must never exceed its limit. */
	occupy(): SubagentSlot {
		if (this.persistent) throw new Error("automation requires a queue claim");
		return this.take();
	}

	private takePersistent(input: EnqueueRunInput | undefined, mode: "start" | "wait"): SubagentSlot | undefined {
		const { queue, owner } = this.persistent!;
		try {
			const item = queue.enqueue(input ?? { kind: "manual", label: "automation" });
			if (mode === "wait" || item.state === "cancelled") return undefined;
			const claimed = queue.claim(item.id, owner, this.getLimit);
			if (!claimed) {
				if (this.free > 0 && !this.deferredWake && this.stopQueueWatch) {
					this.deferredWake = setTimeout(() => {
						this.deferredWake = undefined;
						this.scheduleWake();
					}, 1050);
					this.deferredWake.unref();
				}
				return undefined;
			}
			return this.hold(item.id, queue, owner);
		} catch {
			return undefined;
		}
	}

	private hold(id: string, queue: RunQueueStore, owner: QueueOwner): SubagentSlot {
		let released = false;
		const pulse = setInterval(() => {
			try {
				if (!queue.heartbeat(id, owner)) clearInterval(pulse);
			} catch { /* The queue remains closed until the file is readable again. */ }
		}, Math.floor(queue.leaseMs / 3));
		pulse.unref();
		const settle = (write: () => boolean) => {
			if (released) return;
			released = true;
			clearInterval(pulse);
			const commit = () => {
				try {
					if (write()) this.scheduleWake();
				} catch {
					// A failed terminal write must not leave a live process holding capacity forever.
					setTimeout(commit, 5000).unref();
				}
			};
			commit();
		};
		return {
			attachRun: (runId) => {
				if (released) return;
				try { queue.attachRun(id, owner, runId); } catch { /* The host reports queue failures. */ }
			},
			release: () => settle(() => queue.requeue(id, owner, "downstream claim did not start")),
			finish: () => settle(() => queue.complete(id, owner)),
			fail: (error) => settle(() => queue.fail(id, owner, error)),
			cancel: () => settle(() => queue.cancelRunning(id, owner)),
		};
	}

	private take(): SubagentSlot {
		this.inUse++;
		let released = false;
		return {
			attachRun: () => undefined,
			release: () => {
				if (released) return;
				released = true;
				this.inUse--;
			},
			finish: () => {
				if (released) return;
				released = true;
				this.inUse--;
			},
			fail: () => {
				if (released) return;
				released = true;
				this.inUse--;
			},
			cancel: () => {
				if (released) return;
				released = true;
				this.inUse--;
			},
		};
	}

	private scheduleWake(): void {
		const backend = this.persistent;
		if (!backend?.wake || this.wakeScheduled) return;
		try {
			backend.queue.recoverExpired();
			const summary = backend.queue.summary(this.limit);
			if (!summary.queued || summary.active >= summary.limit) return;
			if (!summary.items.some((item) => item.state === "queued" &&
				(!item.deferUntil || Date.parse(item.deferUntil) <= Date.now()))) return;
		} catch {
			return;
		}
		this.wakeScheduled = true;
		queueMicrotask(() => {
			this.wakeScheduled = false;
			try { backend.wake?.(); } catch { /* a wake is best-effort; the regular ticker remains the fallback */ }
		});
	}
}
