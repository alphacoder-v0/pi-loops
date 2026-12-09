import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { parseLane } from "./lane.ts";
import { pidAlive, withFileLockSync, writeFileAtomic } from "./lock.ts";
import { stamp } from "./schedule.ts";

export interface LeaseHolder {
	kind: "terminal" | "host";
	pid: number;
	instance: string;
	procStart?: string;
	acquiredAt: string;
	mode?: "tui" | "rpc" | "print" | "json" | "unbound";
	aside?: true;
	pushServers: string[];
	busy?: { runId: string; jobId?: string; since: string };
	page?: true;
	turnSince?: string;
	turns?: true;
}

export const VIEWER_REREAD_GAP_MS = 5_000;

export function shouldReadAgain(i: {
	holder?: { kind: string; mine: boolean; turns?: boolean; turnSince?: string };
	busyHere: boolean;
	readMark: { size: number; mtimeMs: number };
	now: { size: number; mtimeMs: number };
	sinceLastMs: number;
	newMessage: () => boolean;
}): boolean {
	const h = i.holder;
	if (!h || h.kind !== "terminal" || h.mine || !h.turns || h.turnSince !== undefined) return false;
	if (i.busyHere || i.sinceLastMs < VIEWER_REREAD_GAP_MS) return false;
	if (i.now.size === i.readMark.size && i.now.mtimeMs === i.readMark.mtimeMs) return false;
	return i.newMessage();
}

export const DELIVERY_JOB_ID = "promotion";

export type TurnReason = "run" | "compaction" | "held";
export type TurnMarks = Partial<Record<TurnReason, string>>;

export const TURN_EVENTS = {
	agent_start: { reason: "run", busy: true },
	agent_settled: { reason: "run", busy: false },
	session_before_compact: { reason: "compaction", busy: true },
	session_compact: { reason: "compaction", busy: false },
	session_compact_failed: { reason: "compaction", busy: false },
} as const satisfies Record<string, { reason: TurnReason; busy: boolean }>;

export function markTurn(marks: TurnMarks, reason: TurnReason, since: string | undefined): TurnMarks {
	const { [reason]: was, ...rest } = marks;
	return since === undefined ? rest : { ...rest, [reason]: was ?? since };
}

function markTurnEvent(marks: TurnMarks, event: string, now: string): TurnMarks {
	const e = (TURN_EVENTS as Record<string, { reason: TurnReason; busy: boolean }>)[event];
	return e ? markTurn(marks, e.reason, e.busy ? now : undefined) : marks;
}

declare const onLease: unique symbol;

export interface HoldWritten {
	readonly [onLease]: true;
}

export function turnSinceOf(marks: TurnMarks): string | undefined {
	return Object.values(marks).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
}

export interface SessionLease {
	v: 1;
	sessionId: string;
	sessionFile?: string;
	cwd?: string;
	epoch: number;
	holder: LeaseHolder | null;
	updatedAt: string;
	hostLeftMtime?: number;
}

export interface ProcessProbe {
	alive(pid: number): boolean;
	startTime(pid: number): string | undefined;
	bootedAt(): number;
}

export const PS_STABLE_ENV: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C", LANG: "C", TZ: "UTC" };

export function procStart(pid: number): string | undefined {
	try {
		if (process.platform === "linux") {
			const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
			const close = stat.lastIndexOf(")");
			return stat.slice(close + 2).split(" ")[19];
		}
		if (process.platform === "darwin") return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: PS_STABLE_ENV }).trim() || undefined;
	} catch {
		return undefined;
	}
	return undefined;
}

const LINUX_TICKS_PER_SECOND = 100;

export function procStartedAt(pid: number): number | undefined {
	const start = procStart(pid);
	if (start === undefined) return undefined;
	let at: number;
	if (process.platform === "linux") {
		let boot: string | undefined;
		try {
			boot = /^btime (\d+)$/m.exec(fs.readFileSync("/proc/stat", "utf8"))?.[1];
		} catch {
			return undefined;
		}
		at = boot === undefined ? NaN : Number(boot) * 1000 + (Number(start) * 1000) / LINUX_TICKS_PER_SECOND;
	} else at = Date.parse(`${start} UTC`);
	return Number.isFinite(at) ? at : undefined;
}

export const systemProbe: ProcessProbe = {
	alive: pidAlive,
	startTime: procStart,
	bootedAt: () => Date.now() - os.uptime() * 1000,
};

export function openWindowPids(leases: Pick<LeaseStore, "list">, probe: ProcessProbe = systemProbe): Set<number> {
	const pids = new Set<number>();
	for (const lease of leases.list()) if (lease.holder && lease.holder.kind === "terminal" && holderAlive(lease.holder, probe)) pids.add(lease.holder.pid);
	return pids;
}

export function writerAlive(pid: number, procStart: string | undefined, since: string, probe: ProcessProbe = systemProbe): boolean {
	if (!probe.alive(pid)) return false;
	const start = procStart === undefined ? undefined : probe.startTime(pid);
	if (start !== undefined && start !== procStart) return false;
	if (start === undefined && Date.parse(since) < probe.bootedAt() - 60_000) return false;
	return true;
}

export function holderAlive(h: Pick<LeaseHolder, "pid" | "procStart" | "acquiredAt">, probe: ProcessProbe = systemProbe): boolean {
	return writerAlive(h.pid, h.procStart, h.acquiredAt, probe);
}

export function holderKind(h: LeaseHolder): "terminal" | "page" | "host" {
	return h.kind === "host" ? "host" : h.page === true ? "page" : "terminal";
}

export function windowRuns(h: LeaseHolder | null | undefined, probe: ProcessProbe = systemProbe): h is LeaseHolder {
	return !!h && h.kind === "terminal" && holderAlive(h, probe) && holderDelivers(h);
}

export function sameHolder(a: Pick<LeaseHolder, "pid" | "instance">, b: Pick<LeaseHolder, "pid" | "instance">): boolean {
	return a.pid === b.pid && a.instance === b.instance;
}

export function holderDelivers(h: LeaseHolder): boolean {
	return h.aside !== true && h.mode !== "print" && h.mode !== "json";
}

export type AcquireOutcome =
	| { outcome: "held"; lease: SessionLease }
	| { outcome: "acquired"; lease: SessionLease; tookFromPid?: number; tookFromHost?: { pid: number; runId?: string }; tookFromPage?: number }
	| { outcome: "viewer"; lease: SessionLease; holderPid: number };

export function decideAcquire(current: SessionLease | undefined, sessionId: string, me: LeaseHolder, info: { sessionFile?: string; cwd?: string }, now: number, probe: ProcessProbe = systemProbe): AcquireOutcome & { write: boolean } {
	const updatedAt = stamp(now);
	const mergeInfo = (lease: SessionLease): SessionLease => ({ ...lease, ...info, updatedAt });
	if (!current || current.holder === null) return { outcome: "acquired", lease: { v: 1, sessionId, ...info, epoch: (current?.epoch ?? 0) + 1, holder: me, updatedAt }, write: true };
	if (sameHolder(current.holder, me)) {
		const lease = mergeInfo(current);
		return { outcome: "held", lease, write: lease.sessionFile !== current.sessionFile || lease.cwd !== current.cwd };
	}
	const alive = holderAlive(current.holder, probe);
	if (alive && current.holder.kind === "host" && me.kind === "terminal") {
		const lease: SessionLease = { ...current, ...info, epoch: current.epoch + 1, holder: me, updatedAt };
		return { outcome: "acquired", lease, tookFromHost: { pid: current.holder.pid, runId: current.holder.busy?.runId }, write: true };
	}
	if (alive && current.holder.page === true && current.holder.turnSince === undefined && me.kind === "terminal" && me.mode === "tui") {
		const lease: SessionLease = { ...current, ...info, epoch: current.epoch + 1, holder: me, updatedAt };
		return { outcome: "acquired", lease, tookFromPage: current.holder.pid, write: true };
	}
	if (alive) return { outcome: "viewer", lease: current, holderPid: current.holder.pid, write: false };
	return { outcome: "acquired", lease: { ...current, ...info, epoch: current.epoch + 1, holder: me, updatedAt }, tookFromPid: current.holder.pid, write: true };
}

export const HOST_QUIET_MS = 120_000;

export function decideHostAcquire(current: SessionLease | undefined, me: LeaseHolder, fileMtimeMs: number | undefined, now: number, probe: ProcessProbe = systemProbe, quietMs = HOST_QUIET_MS): { lease: SessionLease } | { refused: string } {
	if (!current?.sessionFile) return { refused: "no known session file" };
	if (current.holder && holderAlive(current.holder, probe)) return { refused: sameHolder(current.holder, me) ? "already working in it" : `held by pid ${current.holder.pid}` };
	if (fileMtimeMs === undefined) return { refused: "session file is gone" };
	if (Math.abs(now - fileMtimeMs) < quietMs && fileMtimeMs !== current.hostLeftMtime) return { refused: "session file changed in the last two minutes" };
	return { lease: { ...current, epoch: current.epoch + 1, holder: me, updatedAt: stamp(now) } };
}

export function sessionFileName(sessionId: string): string {
	if (parseLane(sessionId)?.kind !== "conversation") throw new Error(`invalid session id: ${sessionId}`);
	return sessionId;
}

export class LeaseStore {
	readonly dir: string;
	private readonly probe: ProcessProbe;

	constructor(dir: string, probe: ProcessProbe = systemProbe) {
		this.dir = dir;
		this.probe = probe;
	}

	file(sessionId: string): string {
		return path.join(this.dir, "leases", `${sessionFileName(sessionId)}.json`);
	}

	read(sessionId: string): SessionLease | undefined {
		try {
			if (!fs.lstatSync(this.file(sessionId)).isFile()) return undefined;
			const value: unknown = JSON.parse(fs.readFileSync(this.file(sessionId), "utf8"));
			if (!value || typeof value !== "object") return undefined;
			const lease = value as SessionLease;
			return lease.v === 1 && lease.sessionId === sessionId && typeof lease.epoch === "number" ? lease : undefined;
		} catch {
			return undefined;
		}
	}

	private writeIfCurrent(file: string, before: SessionLease | undefined, lease: SessionLease): boolean {
		const current = this.read(lease.sessionId);
		if ((current?.epoch ?? undefined) !== (before?.epoch ?? undefined)) return false;
		writeFileAtomic(file, `${JSON.stringify(lease, null, 2)}\n`);
		return true;
	}

	acquire(sessionId: string, me: LeaseHolder, info: { sessionFile?: string; cwd?: string } = {}): AcquireOutcome {
		const file = this.file(sessionId);
		return withFileLockSync(path.join(this.dir, "leases.lock"), () => {
			const before = this.read(sessionId);
			const decision = decideAcquire(before, sessionId, me, info, Date.now(), this.probe);
			if (!decision.write || this.writeIfCurrent(file, before, decision.lease)) return decision;
			return decideAcquire(this.read(sessionId), sessionId, me, info, Date.now(), this.probe);
		});
	}

	release(sessionId: string, me: Pick<LeaseHolder, "pid" | "instance">, opts: { epoch?: number; fileMtimeMs?: number } = {}): boolean {
		const file = this.file(sessionId);
		return withFileLockSync(path.join(this.dir, "leases.lock"), () => {
			const before = this.read(sessionId);
			if (!before?.holder || !sameHolder(before.holder, me)) return false;
			if (opts.epoch !== undefined && before.epoch !== opts.epoch) return false;
			const { hostLeftMtime: _left, ...rest } = before;
			const next: SessionLease = { ...rest, holder: null, epoch: before.epoch + 1, updatedAt: stamp(Date.now()), ...(opts.fileMtimeMs !== undefined ? { hostLeftMtime: opts.fileMtimeMs } : {}) };
			return this.writeIfCurrent(file, before, next);
		});
	}

	removeIfFree(sessionId: string, probe: ProcessProbe = systemProbe): boolean {
		return withFileLockSync(path.join(this.dir, "leases.lock"), () => {
			const lease = this.read(sessionId);
			if (!lease || (lease.holder && holderAlive(lease.holder, probe))) return false;
			fs.rmSync(this.file(sessionId), { force: true });
			return true;
		});
	}

	setPushServers(sessionId: string, me: Pick<LeaseHolder, "pid" | "instance">, epoch: number, servers: readonly string[]): boolean {
		const file = this.file(sessionId);
		return withFileLockSync(path.join(this.dir, "leases.lock"), () => {
			const before = this.read(sessionId);
			if (!before?.holder || !sameHolder(before.holder, me) || before.epoch !== epoch) return false;
			const next = { ...before, holder: { ...before.holder, pushServers: [...new Set(servers)].sort() }, updatedAt: stamp(Date.now()) };
			return this.writeIfCurrent(file, before, next);
		});
	}

	setAside(sessionId: string, me: Pick<LeaseHolder, "pid" | "instance">, epoch: number): boolean {
		const file = this.file(sessionId);
		return withFileLockSync(path.join(this.dir, "leases.lock"), () => {
			const before = this.read(sessionId);
			if (!before?.holder || !sameHolder(before.holder, me) || before.epoch !== epoch) return false;
			return this.writeIfCurrent(file, before, { ...before, holder: { ...before.holder, aside: true }, updatedAt: stamp(Date.now()) });
		});
	}

	setTurn(sessionId: string, me: Pick<LeaseHolder, "pid" | "instance">, epoch: number, since: string | undefined): boolean {
		const file = this.file(sessionId);
		return withFileLockSync(path.join(this.dir, "leases.lock"), () => {
			const before = this.read(sessionId);
			if (!before?.holder || !sameHolder(before.holder, me) || before.epoch !== epoch) return false;
			const { turnSince: _was, ...holder } = before.holder;
			return this.writeIfCurrent(file, before, { ...before, holder: since === undefined ? holder : { ...holder, turnSince: since }, updatedAt: stamp(Date.now()) });
		});
	}

	acquireForHost(sessionId: string, me: LeaseHolder, now = Date.now(), quietMs = HOST_QUIET_MS): { lease: SessionLease } | { refused: string } {
		const file = this.file(sessionId);
		return withFileLockSync(path.join(this.dir, "leases.lock"), () => {
			const before = this.read(sessionId);
			let mtime: number | undefined;
			try {
				if (before?.sessionFile) mtime = fs.statSync(before.sessionFile).mtimeMs;
			} catch {
				mtime = undefined;
			}
			const decision = decideHostAcquire(before, me, mtime, now, this.probe, quietMs);
			if ("refused" in decision) return decision;
			return this.writeIfCurrent(file, before, decision.lease) ? decision : { refused: "lease changed while acquiring" };
		});
	}

	holds(sessionId: string, me: Pick<LeaseHolder, "pid" | "instance">, epoch?: number): boolean {
		const lease = this.read(sessionId);
		return !!lease?.holder && sameHolder(lease.holder, me) && (epoch === undefined || lease.epoch === epoch);
	}

	list(): SessionLease[] {
		let names: string[];
		try {
			names = fs.readdirSync(path.join(this.dir, "leases"));
		} catch {
			return [];
		}
		return names.filter((name) => name.endsWith(".json")).map((name) => this.read(name.slice(0, -5))).filter((lease): lease is SessionLease => lease !== undefined);
	}
}

export function closedConversation(store: LeaseStore, sessionId: string | undefined, probe: ProcessProbe = systemProbe): boolean {
	if (!sessionId) return false;
	const lease = store.read(sessionId);
	if (!lease?.sessionFile || !fs.existsSync(lease.sessionFile)) return false;
	return !(lease.holder && holderAlive(lease.holder, probe));
}

export function hostMayHold(store: LeaseStore, sessionId: string | undefined, pageHolds?: (sessionId: string) => boolean, probe: ProcessProbe = systemProbe): boolean {
	return !(sessionId !== undefined && pageHolds?.(sessionId)) && closedConversation(store, sessionId, probe);
}

export function liveHolderPid(store: LeaseStore, sessionId: string, probe: ProcessProbe = systemProbe): number | undefined {
	let lease: SessionLease | undefined;
	try {
		lease = store.read(sessionId);
	} catch {
		return undefined;
	}
	return lease?.holder && holderAlive(lease.holder, probe) ? lease.holder.pid : undefined;
}

export class LeaseBinding {
	readonly store: LeaseStore;
	readonly instance: string;
	private readonly self: () => Omit<LeaseHolder, "acquiredAt">;
	private readonly probe: ProcessProbe;
	private sessionId: string | undefined;
	private info: { sessionFile?: string; cwd?: string } = {};
	private epoch: number | undefined;
	private pushServers: string[] = [];
	private marks: TurnMarks = {};
	viewerOf: number | undefined;
	standingAside = false;

	constructor(store: LeaseStore, instance: string, self: () => Omit<LeaseHolder, "acquiredAt" | "instance">, probe: ProcessProbe = systemProbe) {
		this.store = store;
		this.instance = instance;
		this.self = () => ({ ...self(), instance });
		this.probe = probe;
	}

	private me(): LeaseHolder {
		return { ...this.self(), acquiredAt: stamp(Date.now()) };
	}

	bind(sessionId: string, info: { sessionFile?: string; cwd?: string } = {}): AcquireOutcome {
		if (this.sessionId && this.sessionId !== sessionId) this.release();
		this.sessionId = sessionId;
		this.info = info;
		this.standingAside = false;
		return this.take();
	}

	refresh(): AcquireOutcome | undefined {
		if (!this.sessionId || this.standingAside) return undefined;
		if (this.epoch !== undefined && this.store.holds(this.sessionId, this.self(), this.epoch)) return undefined;
		return this.take();
	}

	setPushServers(servers: readonly string[]): void {
		const next = [...new Set(servers)].sort();
		if (!this.sessionId || this.epoch === undefined || next.join("\n") === this.pushServers.join("\n")) return;
		if (this.store.setPushServers(this.sessionId, this.self(), this.epoch, next)) this.pushServers = next;
	}

	mark(reason: TurnReason, since: string | undefined): boolean {
		return this.setMarks(markTurn(this.marks, reason, since));
	}

	markEvent(event: string, now: string): boolean {
		return this.setMarks(markTurnEvent(this.marks, event, now));
	}

	private setMarks(next: TurnMarks): boolean {
		const was = turnSinceOf(this.marks);
		this.marks = next;
		const now = turnSinceOf(next);
		if (now === was || !this.sessionId || this.epoch === undefined || !this.self().turns) return true;
		return this.store.setTurn(this.sessionId, this.self(), this.epoch, now);
	}

	hold(since: string): HoldWritten | undefined {
		const receipt = {} as HoldWritten;
		if (!this.sessionId || this.epoch === undefined) return receipt;
		this.mark("held", since);
		return this.heldEpoch(this.sessionId) !== undefined ? receipt : undefined;
	}

	letGo(): void {
		this.mark("held", undefined);
	}

	release(): void {
		if (this.sessionId && this.epoch !== undefined) this.store.release(this.sessionId, this.self());
		this.sessionId = undefined;
		this.epoch = undefined;
		this.viewerOf = undefined;
		this.standingAside = false;
	}

	standAside(): void {
		if (!this.sessionId || this.epoch === undefined) return;
		this.standingAside = true;
		this.store.setAside(this.sessionId, this.self(), this.epoch);
	}

	otherHolderDelivers(): boolean | undefined {
		if (!this.sessionId) return undefined;
		const holder = this.store.read(this.sessionId)?.holder;
		if (!holder || !holderAlive(holder, this.probe) || sameHolder(holder, this.self())) return undefined;
		return holderDelivers(holder);
	}

	here(): { sessionId?: string; holds: boolean } {
		return { sessionId: this.sessionId, holds: this.sessionId !== undefined && this.heldEpoch(this.sessionId) !== undefined };
	}

	heldEpoch(sessionId: string): number | undefined {
		if (sessionId !== this.sessionId || this.epoch === undefined || this.standingAside) return undefined;
		return this.store.holds(sessionId, this.self(), this.epoch) ? this.epoch : undefined;
	}

	holderOf(sessionId: string): number | undefined {
		return liveHolderPid(this.store, sessionId, this.probe);
	}

	holderKindOf(sessionId: string): LeaseHolder["kind"] | "page" | undefined {
		const holder = this.store.read(sessionId)?.holder;
		if (!holder || !holderAlive(holder, this.probe)) return undefined;
		return holderKind(holder);
	}

	private take(): AcquireOutcome {
		const outcome = this.store.acquire(this.sessionId!, { ...this.me(), pushServers: this.pushServers, ...(turnSinceOf(this.marks) !== undefined ? { turnSince: turnSinceOf(this.marks) } : {}) }, this.info);
		this.epoch = outcome.outcome === "viewer" ? undefined : outcome.lease.epoch;
		this.viewerOf = outcome.outcome === "viewer" ? outcome.holderPid : undefined;
		if (outcome.outcome !== "viewer") this.pushServers = outcome.lease.holder?.pushServers ?? [];
		return outcome;
	}
}
