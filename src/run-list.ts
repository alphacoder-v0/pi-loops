import type { ConversationId, LaneId } from "./lane.ts";
import type { LockOptions } from "./lock.ts";
import type { ClaimedRow, Listed, RequestStore, UnclaimedRow } from "./requests.ts";
import { stamp } from "./schedule.ts";

export const PAUSED_WHY = "pi-loops is paused after the upgrade: it ends by itself once no older pi-loops runs here";

export const STOPPED_BY_PERSON = "stopped by a person";

export interface Running {
	readonly runId: string;
	readonly jobId: string;
	readonly label: string;
	readonly startedAt: string;
	readonly promptPreview: string;
	sessionFile?: string;
	readonly ctrl: AbortController;
	stoppedFrom?: "page" | "cli";
	readonly turn?: { readonly sessionId: ConversationId; readonly epoch: number; readonly sessionFile: string; readonly cwd?: string; readonly label: string };
	readonly answer?: { readonly lane: LaneId; readonly finding: string };
	readonly check?: { readonly cwd: string; readonly sourceLabel: string; readonly eventLabel: string };
}

export class RunList {
	#runs = new Map<string, Running>();
	readonly #held: () => string | undefined;

	constructor(held: () => string | undefined = () => undefined) {
		this.#held = held;
	}

	held(): string | undefined {
		return this.#held();
	}

	add(run: Running): void {
		this.#runs.set(run.runId, run);
	}

	claim(requests: Pick<RequestStore, "claim">, row: UnclaimedRow, by: { readonly pid: number; readonly procStart: string | undefined }, run: Omit<Running, "runId" | "startedAt">, now: number, lock?: LockOptions): ClaimedRow | undefined {
		if (this.#runs.has(row.id) || this.#held() !== undefined) return undefined;
		const startedAt = stamp(now);
		this.#runs.set(row.id, { ...run, runId: row.id, startedAt });
		const claim = { id: row.id, pid: by.pid, started_at: startedAt, ...(by.procStart === undefined ? {} : { procStart: by.procStart }) } as Listed;
		let claimed = false;
		try {
			claimed = requests.claim(row.lane, row.id, claim, lock);
		} finally {
			if (!claimed) this.#runs.delete(row.id);
		}
		return claimed ? { ...row, kind: "input", run: claim } : undefined;
	}

	remove(runId: string): boolean {
		return this.#runs.delete(runId);
	}

	get(runId: string): Running | undefined {
		return this.#runs.get(runId);
	}

	all(): readonly Running[] {
		return [...this.#runs.values()];
	}

	turnIn(sessionId: string): { runId: string; label: string; startedAt: string } | undefined {
		const run = this.all().find((candidate) => candidate.turn?.sessionId === sessionId);
		return run?.turn ? { runId: run.runId, label: run.turn.label, startedAt: run.startedAt } : undefined;
	}

	stop(runId: string, from: "page" | "cli" = "cli"): boolean {
		const run = this.#runs.get(runId);
		if (!run) return false;
		run.stoppedFrom ??= from;
		run.ctrl.abort(STOPPED_BY_PERSON);
		return true;
	}

	noteStopFrom(runId: string, from: "page" | "cli"): void {
		const run = this.#runs.get(runId);
		if (run) run.stoppedFrom ??= from;
	}
}

export interface MachineRun { id: string; source: string; event: string; label: string; startedAt: string; promptPreview: string; sessionFile?: string; check: boolean; inHost: boolean }

export function machineRunsOf(snapshot: { readonly runs?: readonly { runId: string; jobId: string; label: string; startedAt: string; promptPreview: string; sessionFile?: string }[]; readonly checks?: readonly { traceId: string; sourceLabel: string; eventLabel: string; startedAt: string; cwd: string }[] } | undefined, stored: readonly MachineRun[]): MachineRun[] {
	const runs = snapshot?.runs ?? [];
	return [
		...runs.map((r) => ({ id: r.runId, source: "Cron", event: r.jobId, label: r.label, startedAt: r.startedAt, promptPreview: r.promptPreview, sessionFile: r.sessionFile, check: false, inHost: true })),
		...stored.filter((r) => !runs.some((x) => x.runId === r.id)),
		...(snapshot?.checks ?? []).map((c) => ({ id: c.traceId, source: c.sourceLabel, event: c.eventLabel, label: c.sourceLabel === "local:dynamic" ? "trigger-check" : c.sourceLabel, startedAt: c.startedAt, promptPreview: `${c.sourceLabel}/${c.eventLabel} in ${c.cwd}`, check: c.sourceLabel === "local:dynamic", inHost: true })),
	];
}
