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
export function enqueueAutomationRun(slots: SubagentSlots, input: EnqueueRunInput, options?: { queueWhenFull?: boolean }): SubagentSlot | undefined {
	return slots.acquire(input, options);
}

interface PersistentSlotBackend {
	queue: RunQueueStore;
	owner: QueueOwner;
}

export class SubagentSlots {
	private inUse = 0;
	private readonly getLimit: () => number;
	private readonly persistent?: PersistentSlotBackend;

	constructor(limit: number | (() => number), persistent?: PersistentSlotBackend) {
		this.getLimit = typeof limit === "function" ? limit : () => limit;
		this.persistent = persistent;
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

	/** A slot for work that may be refused; `undefined` when the limit is already reached. */
	acquire(input?: EnqueueRunInput, options: { queueWhenFull?: boolean } = {}): SubagentSlot | undefined {
		if (this.persistent) return this.takePersistent(input, options.queueWhenFull !== false);
		if (this.inUse >= this.limit) return undefined;
		return this.take();
	}

	/**
	 * A slot for work that is never refused: `/cron run` and the /goal evaluator, which the user
	 * asked for directly and which would break silently — a goal that stops being evaluated looks
	 * like a goal that was never set — if a busy machine could say no. It still counts, so the
	 * number stays honest; this is how `/triggers running` comes to say "4 of 3 sub-agent slot(s) in use".
	 */
	occupy(): SubagentSlot {
		if (this.persistent) {
			const slot = this.takePersistent({ kind: "manual", label: "automation" }, true);
			if (slot) return slot;
		}
		return this.take();
	}

	private takePersistent(input: EnqueueRunInput | undefined, queueWhenFull: boolean): SubagentSlot | undefined {
		try {
			const item = this.persistent!.queue.enqueue(input ?? { kind: "manual", label: "automation" });
			const claimed = this.persistent!.queue.claim(item.id, this.persistent!.owner, this.limit);
			if (!claimed) {
				if (!queueWhenFull) this.persistent!.queue.cancel(item.id);
				return undefined;
			}
			let released = false;
			return {
				attachRun: (runId) => {
					if (released) return;
					try { this.persistent!.queue.attachRun(item.id, this.persistent!.owner, runId); } catch { /* queue failure is surfaced by the host snapshot */ }
				},
				release: () => {
					if (released) return;
					released = true;
					try { this.persistent!.queue.requeue(item.id, this.persistent!.owner, "downstream claim did not start"); } catch { /* queue failure is surfaced by the host snapshot */ }
				},
				finish: () => {
					if (released) return;
					released = true;
					try {
						if (!this.persistent!.queue.complete(item.id, this.persistent!.owner)) this.persistent!.queue.fail(item.id, this.persistent!.owner, "queue completion rejected");
					} catch { /* queue failure is surfaced by the host snapshot */ }
				},
				fail: (error) => {
					if (released) return;
					released = true;
					try { this.persistent!.queue.fail(item.id, this.persistent!.owner, error); } catch { /* queue failure is surfaced by the host snapshot */ }
				},
				cancel: () => {
					if (released) return;
					released = true;
					try { this.persistent!.queue.cancelRunning(item.id, this.persistent!.owner); } catch { /* queue failure is surfaced by the host snapshot */ }
				},
			};
		} catch {
			return undefined;
		}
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
}
