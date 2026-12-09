import { shortSessionId } from "./session-head.ts";
import type { LoopJob } from "./store.ts";

export interface SessionSnapshot {
	sessionId?: string;
	cwd: string;
	model?: string;
	thinking?: string;
	trusted?: boolean;
	builtinTools?: string[];
}

export interface OwnerView {
	sessionId?: string;
	holdsOwn: boolean;
	holderOf?: (sessionId: string) => number | undefined;
	standsAside?: boolean;
	hostPaused?: string;
	holderKind?: (sessionId: string) => "terminal" | "page" | "host" | undefined;
	hostRuns?: (sessionId: string) => boolean;
}

export type Where = { kind: "machine" } | { kind: "here" } | { kind: "aside"; pid: number } | { kind: "terminal"; pid: number; page?: true } | { kind: "host" } | { kind: "paused"; reason: string } | { kind: "asleep" };

type Owned = Pick<LoopJob, "stateful" | "sessionId">;

export function whereRuns(job: Owned, view: OwnerView): Where {
	if (job.stateful) return view.hostPaused ? { kind: "paused", reason: view.hostPaused } : { kind: "machine" };
	if (!job.sessionId) return { kind: "asleep" };
	if (job.sessionId === view.sessionId && view.holdsOwn) return { kind: "here" };
	const pid = view.holderOf?.(job.sessionId);
	const holder = pid === undefined ? undefined : view.holderKind?.(job.sessionId);
	if (pid !== undefined && holder === "host") return { kind: "host" };
	if (pid !== undefined && job.sessionId === view.sessionId && view.standsAside) return { kind: "aside", pid };
	if (pid !== undefined) return holder === "page" ? { kind: "terminal", pid, page: true } : { kind: "terminal", pid };
	if (!view.hostRuns?.(job.sessionId)) return { kind: "asleep" };
	return view.hostPaused ? { kind: "paused", reason: view.hostPaused } : { kind: "host" };
}

export function runsHere(job: Owned, view: OwnerView): boolean {
	const where = whereRuns(job, view).kind;
	return where === "machine" || where === "here";
}

export function runsSomewhere(job: Owned, view: OwnerView): boolean {
	const kind = whereRuns(job, view).kind;
	return kind !== "asleep" && kind !== "paused";
}

export function ownerSession(job: Owned): string | undefined {
	return job.stateful ? undefined : shortSessionId(job.sessionId ?? "?");
}

export function openWhere(holder: "terminal" | "page" | "host" | undefined): string {
	if (holder === "page") return "in the page";
	if (holder === "host") return "in the background";
	return "open in a terminal";
}

export function asleepNote(job: Owned, view: OwnerView): string | undefined {
	const where = whereRuns(job, view);
	if (where.kind === "terminal") return `session ${ownerSession(job)} — ${openWhere(where.page ? "page" : "terminal")}`;
	if (where.kind === "aside") return `session ${ownerSession(job)} — this window shows an older copy; /resume it to run here`;
	if (where.kind === "host") return `session ${ownerSession(job)} — ${openWhere("host")}`;
	if (where.kind === "paused") return job.stateful ? `paused: ${where.reason}` : `session ${ownerSession(job)} — paused: ${where.reason}`;
	if (where.kind === "asleep") return `session ${ownerSession(job)} — resume it to run`;
	return undefined;
}
