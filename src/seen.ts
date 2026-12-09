import * as fs from "node:fs";
import * as path from "node:path";
import { withFileLockSync, writeFileAtomic } from "./lock.ts";
import { Inbox, type InboxEntry, isListed } from "./inbox.ts";
import { stamp } from "./schedule.ts";
import { JobStore, type RunRecord } from "./store.ts";
import { realpathish, sameProject } from "./paths.ts";
import { plural } from "./plural.ts";

export interface SeenFile {
	v: 2;
	projects: Record<string, string>;
	sessions: Record<string, string>;
}

export const ALL_PROJECTS = "*";
export const FIRST_WINDOW_MS = 24 * 60 * 60 * 1000;
export const SKEW_MS = 5 * 60 * 1000;

const fileIn = (dir: string): string => path.join(dir, "seen.json");
const lockIn = (dir: string): string => path.join(dir, "seen.lock");
const empty = (): SeenFile => ({ v: 2, projects: {}, sessions: {} });

function stringsOf(value: unknown): Record<string, string> {
	const out: Record<string, string> = {};
	if (!value || typeof value !== "object" || Array.isArray(value)) return out;
	for (const [k, at] of Object.entries(value)) if (typeof at === "string" && Number.isFinite(Date.parse(at))) out[k] = at;
	return out;
}

export function readSeen(dir: string): SeenFile {
	let value: any;
	try {
		value = JSON.parse(fs.readFileSync(fileIn(dir), "utf8"));
	} catch {
		return empty();
	}
	if (!value || typeof value !== "object") return empty();
	if (value.v === 1) return { v: 2, projects: {}, sessions: stringsOf(value.seen) };
	if (value.v === 2) return { v: 2, projects: stringsOf(value.projects), sessions: stringsOf(value.sessions) };
	return empty();
}

const write = (dir: string, seen: SeenFile) => writeFileAtomic(fileIn(dir), `${JSON.stringify(seen, null, 2)}\n`);
const later = (a: string | undefined, b: string) => (a !== undefined && Date.parse(a) >= Date.parse(b) ? a : b);

export function markProjectSeen(dir: string, cwd: string, at: string, now = Date.now()): string {
	const key = cwd === ALL_PROJECTS ? cwd : realpathish(cwd) || cwd;
	const capped = Date.parse(at) > now ? stamp(now) : at;
	return withFileLockSync(lockIn(dir), () => {
		const seen = readSeen(dir);
		const prev = seen.projects[key];
		const stored = later(prev !== undefined && Date.parse(prev) <= now + SKEW_MS ? prev : undefined, capped);
		if (stored !== prev) {
			seen.projects[key] = stored;
			write(dir, seen);
		}
		return stored;
	});
}

export function pruneSeen(dir: string, keepSession: (sessionId: string) => boolean, exists: (p: string) => boolean = fs.existsSync): number {
	return withFileLockSync(lockIn(dir), () => {
		const seen = readSeen(dir);
		const sessions = Object.keys(seen.sessions).filter((id) => !keepSession(id));
		const projects = Object.keys(seen.projects).filter((k) => k !== ALL_PROJECTS && !exists(k));
		if (!sessions.length && !projects.length) return 0;
		for (const id of sessions) delete seen.sessions[id];
		for (const k of projects) delete seen.projects[k];
		write(dir, seen);
		return sessions.length + projects.length;
	});
}

export interface Cursor {
	sinceMs: number;
	looked: boolean;
}

export function cursorFor(seen: SeenFile, cwd: string, ctx: { inProject: (entryCwd: string, cwd: string) => boolean; sessionsHere: ReadonlySet<string>; now: number }): Cursor {
	const times: string[] = [];
	for (const [k, at] of Object.entries(seen.projects)) if (k === ALL_PROJECTS || ctx.inProject(k, cwd)) times.push(at);
	for (const [id, at] of Object.entries(seen.sessions)) if (ctx.sessionsHere.has(id)) times.push(at);
	const valid = times.map((t) => Date.parse(t)).filter((ms) => Number.isFinite(ms) && ms <= ctx.now + SKEW_MS);
	const latest = valid.reduce((a, b) => (b > a ? b : a), Number.NEGATIVE_INFINITY);
	return valid.length ? { sinceMs: latest, looked: true } : { sinceMs: ctx.now - FIRST_WINDOW_MS, looked: false };
}

export interface AwaySummary {
	cwd: string;
	since: string | null;
	asOf: string;
	runs: number;
	failedRuns: number;
	findings: number;
	decisions: number;
	fromThisConversation: number;
	costUsd: number;
}

export interface AwayInput {
	seen: SeenFile;
	runs: readonly RunRecord[];
	findings: readonly InboxEntry[];
	cwd: string;
	sessionId?: string;
	now: number;
	inProject: (entryCwd: string, cwd: string) => boolean;
}

function matcher(cwd: string, inProject: (entryCwd: string, cwd: string) => boolean): (entryCwd: unknown) => boolean {
	const known = new Map<string, boolean>();
	return (entryCwd) => {
		if (typeof entryCwd !== "string") return false;
		let yes = known.get(entryCwd);
		if (yes === undefined) known.set(entryCwd, (yes = inProject(entryCwd, cwd)));
		return yes;
	};
}

export function awayFor(input: AwayInput): AwaySummary {
	const here = matcher(input.cwd, input.inProject);
	const findingHere = (f: InboxEntry) => !f.cwd || here(f.cwd);
	const runs = input.runs.filter((r) => !!r && typeof r === "object");
	const findings = input.findings.filter((f) => !!f && typeof f === "object");
	const sessionsHere = new Set<string>();
	if (Object.keys(input.seen.sessions).length) {
		for (const r of runs) if (typeof r.forSession === "string" && here(r.cwd)) sessionsHere.add(r.forSession);
		for (const f of findings) if (typeof f.session_id === "string" && f.cwd && here(f.cwd)) sessionsHere.add(f.session_id);
	}
	const cursor = cursorFor(input.seen, input.cwd, { inProject: input.inProject, sessionsHere, now: input.now });
	const after = (at: unknown) => {
		const ms = typeof at === "string" ? Date.parse(at) : NaN;
		return ms > cursor.sinceMs && ms <= input.now;
	};
	let runsSince = 0;
	let failedRuns = 0;
	let costUsd = 0;
	for (const r of runs) {
		if (!r.stateful || !here(r.cwd) || !after(r.finishedAt)) continue;
		runsSince++;
		if (!r.ok && !r.aborted) failedRuns++;
		costUsd += (typeof r.usage?.cost === "number" ? r.usage.cost : 0) + (typeof r.checker?.cost === "number" ? r.checker.cost : 0);
	}
	const groups = new Map<string, InboxEntry[]>();
	for (const f of findings) {
		if (!isListed(f) || !findingHere(f) || !after(f.created_at)) continue;
		const key = typeof f.source === "string" && f.source.startsWith("trigger:") && f.run_id ? `rule:${f.run_id}` : `id:${f.id}`;
		groups.set(key, [...(groups.get(key) ?? []), f]);
	}
	const results = [...groups.values()];
	return {
		cwd: input.cwd,
		since: cursor.looked ? stamp(cursor.sinceMs) : null,
		asOf: stamp(input.now),
		runs: runsSince,
		failedRuns,
		findings: results.length,
		decisions: results.filter((g) => g.some((f) => f.kind === "checkpoint")).length,
		fromThisConversation: input.sessionId ? results.filter((g) => g.some((f) => f.session_id === input.sessionId)).length : 0,
		costUsd: Math.round(costUsd * 100) / 100,
	};
}

export function awayIn(dir: string, cwd: string, sessionId?: string, now = Date.now(), findings: InboxEntry[] = new Inbox(dir).list()): AwaySummary {
	return awayFor({ seen: readSeen(dir), runs: new JobStore(dir).allRuns(), findings, cwd, sessionId, now, inProject: sameProject });
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const pad = (n: number) => String(n).padStart(2, "0");

export function sinceWords(sinceMs: number, nowMs: number): string {
	const a = new Date(sinceMs);
	const b = new Date(nowMs);
	const day = (d: Date) => Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000);
	const days = day(b) - day(a);
	const time = `${pad(a.getHours())}:${pad(a.getMinutes())}`;
	if (days <= 0) return time;
	if (days === 1) return `yesterday ${time}`;
	if (days < 7) return `${DAYS[a.getDay()]} ${time}`;
	const date = `${MONTHS[a.getMonth()]} ${a.getDate()}`;
	return a.getFullYear() === b.getFullYear() ? `${date} ${time}` : `${date} ${a.getFullYear()} ${time}`;
}


const fromHere = (s: AwaySummary): number => (s.fromThisConversation !== s.findings ? s.fromThisConversation : 0);

export const awayEmpty = (s: AwaySummary): boolean => s.runs === 0 && s.findings === 0;

export function awayLine(s: AwaySummary): string | undefined {
	if (awayEmpty(s)) return undefined;
	const when = s.since === null ? "in the last day" : sinceWords(Date.parse(s.since), Date.parse(s.asOf));
	const parts: string[] = [];
	if (s.runs) parts.push(`${plural(s.runs, "loop run")}${s.failedRuns ? ` (${s.failedRuns} failed)` : ""}`);
	if (s.findings) parts.push(`${plural(s.findings, "new finding")}${fromHere(s) ? ` (${fromHere(s)} from this conversation)` : ""}`);
	return `[inbox] since you last looked (${when}): ${parts.join(", ")} — /inbox`;
}

export interface ProjectSince {
	cwd: string;
	runs: number;
	failed: number;
	findings: number;
}

export function projectsSince(input: { seen: SeenFile; runs: readonly RunRecord[]; findings: readonly InboxEntry[]; projects: readonly string[]; now: number }): ProjectSince[] {
	const out: ProjectSince[] = [];
	for (const cwd of [...new Set(input.projects)]) {
		const s = awayFor({ seen: input.seen, runs: input.runs, findings: input.findings, cwd, now: input.now, inProject: sameProject });
		if (s.runs || s.findings) out.push({ cwd, runs: s.runs, failed: s.failedRuns, findings: s.findings });
	}
	return out.sort((a, b) => a.cwd.localeCompare(b.cwd));
}
