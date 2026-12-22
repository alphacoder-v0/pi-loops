/**
 * A window into the always-on host, and a way to interrupt it.
 *
 * The answer to "I am away and want to look in" would normally be that its process is still open: `--web` serves
 * a loopback UI and `/web-connect` relays it. pi-loops' host has no chat at all, so it publishes
 * the same snapshot the extension builds for `/cron scheduler` and `/triggers` over a unix socket
 * in the loops directory, plus the one control a watcher actually needs: abort a run that has gone
 * wrong. Read-mostly by design — a host that could be prompted would be a second chat.
 *
 * The socket is created 0600 under `PI_LOOPS_DIR`, so only the user who owns the host can read it.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { DEAD_AFTER_ATTEMPTS, formatWait, heldTurnFor, stopRow } from "./engine.ts";
import { snapshotLoopLabel } from "./job-lines.ts";
import { plural } from "./plural.ts";
import { type ConversationId, parseLane } from "./lane.ts";
import { type LeaseStore, type ProcessProbe, holderAlive, holderKind } from "./lease.ts";
import { conversationLabel, shortSessionId } from "./session-head.ts";
import { previewRedacted, redact } from "./redact.ts";
import type { RequestStore, Row, UnclaimedRow } from "./requests.ts";
import { formatLocal, stamp } from "./schedule.ts";
import type { RunRecord, RunRequester } from "./store.ts";
import type { RunList } from "./run-list.ts";
import type { RunQueueSnapshot } from "./run-queue.ts";
import { errorText } from "./error-text.ts";

/** A new name on purpose: a 0.22 pi-loops talks to `host.sock`, and only to its own kind of host. */
export const HOST_SOCKET = "host-service.sock";
const MAX_UNIX_SOCKET_PATH = 100; // 104 on macOS, minus headroom so a rename or a longer socket name cannot cross it
/** The Windows pipe namespace. Windows has no unix socket: Node listens on a named pipe there. */
const HOST_PIPE_PREFIX = "\\\\.\\pipe\\";

/**
 * Where the host listens. Normally `<dir>/host-service.sock`, but a unix socket path is capped at 108
 * bytes on Linux (104 on macOS) — the whole `sockaddr_un.sun_path` — and a loops directory nested
 * a few levels deep goes past that. `listen()` then fails with EINVAL, the host runs on with no
 * control channel, and `pi-loops host status|abort|stop` report a host that "is not answering"
 * while it is perfectly healthy. So a long path falls back to a short one, named by a hash of the
 * loops directory so two of them never collide.
 *
 * The fallback lives one directory down, in a per-user directory this process owns, never directly
 * in the shared temp directory: this socket accepts `abort` and `stop`, so a predictable path any
 * local account could bind first would let someone else answer for the host — `host stop` would
 * report success against a forged reply while the real host kept running unattended.
 *
 * Windows has no unix socket to bind: Node listens on a named pipe there, and a filesystem path
 * such as `C:\…` reaches Node's ESM loader as the URL scheme `c:`. So the address is a flat pipe
 * name, hashed from the loops directory so two of them never share one. The platform is a
 * parameter so a test can ask for Windows from a POSIX machine.
 */
export function hostSocketPath(dir: string, platform: NodeJS.Platform = process.platform): string {
	const preferred = path.join(dir, HOST_SOCKET);
	if (platform === "win32") {
		const digest = createHash("sha256").update(path.resolve(dir)).digest("hex").slice(0, 24);
		return `${HOST_PIPE_PREFIX}pi-loops-${digest}`;
	}
	// A byte count, not a character count: the kernel measures bytes.
	if (Buffer.byteLength(preferred) <= MAX_UNIX_SOCKET_PATH) return preferred;
	const digest = createHash("sha256").update(path.resolve(dir)).digest("hex").slice(0, 16);
	return path.join(os.tmpdir(), `pi-loops-${process.getuid?.() ?? "u"}`, `host-service-${digest}.sock`);
}

/**
 * The socket's directory, restricted to this user and verified rather than assumed: in a shared
 * temp directory the path can already exist as someone else's directory, or as a symlink into one.
 * Returns false when it cannot be made safe, and the caller then runs without a control channel
 * rather than listening somewhere anyone can reach.
 */
function prepareSocketDir(socketPath: string, log?: (message: string) => void): boolean {
	// A named pipe has no directory to restrict: Windows gates it with the pipe's DACL instead,
	// which the creating process's token gives to this user, SYSTEM and Administrators.
	if (process.platform === "win32") return true;
	const parent = path.dirname(socketPath);
	try {
		fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
		const st = fs.lstatSync(parent);
		if (!st.isDirectory()) return fail(`${parent} is not a directory`);
		if (st.uid !== (process.getuid?.() ?? st.uid)) return fail(`${parent} belongs to another user`);
		if (st.mode & 0o077) {
			fs.chmodSync(parent, 0o700);
			if (fs.lstatSync(parent).mode & 0o077) return fail(`${parent} is readable by other users`);
		}
		return true;
	} catch (err: any) {
		return fail(errorText(err));
	}
	function fail(reason: string): boolean {
		log?.(`control channel: refusing to listen — ${reason}`);
		return false;
	}
}

/**
 * Is this the socket we created, and not someone else's? The mode is deliberately not part of the
 * test: `listen()` creates the socket under the process umask and the chmod lands a tick later, so
 * a mode check here would reject a healthy host that had only just started. What actually gates
 * access is the directory — 0700 and ownership-checked — plus this uid comparison, which is what
 * stops another account's socket from answering for the host.
 */
export function ownedSocket(socketPath: string): boolean {
	// A named pipe has no inode to lstat. Its DACL admits this user, SYSTEM and Administrators, so a
	// name under the host's prefix is the one to try; connecting elsewhere fails instead.
	if (process.platform === "win32") return socketPath.startsWith(HOST_PIPE_PREFIX);
	try {
		// lstat, so a symlink pointing at someone else's socket is rejected rather than followed.
		const st = fs.lstatSync(socketPath);
		return st.isSocket() && st.uid === (process.getuid?.() ?? st.uid);
	} catch {
		return false;
	}
}

/**
 * Whether the host re-binds its control channel this tick. A socket file removed while the host
 * runs (an OS temp cleaner, a manual cleanup) leaves the server listening on the deleted inode:
 * the host keeps turning, but every control op fails, and its fresh heartbeat keeps the window
 * from evicting it. A stale one of our own is the leftover of a degraded bind. Someone else's
 * socket keeps the startup degrade: re-binding would only be refused again.
 */
export function channelNeedsRebind(input: { present: boolean; ours: boolean; listening: boolean }): boolean {
	if (input.present && !input.ours) return false;
	if (input.present && input.ours && input.listening) return false;
	return true;
}

/** One of the last few runs. `stopped`: a person, a quit or a restart stopped it; `byPerson`: a person did. */
export interface RecentRun {
	job: string;
	at: string;
	ok: boolean;
	stopped?: true;
	byPerson?: true;
	error?: string;
	cost?: number;
}

/** A run record as the snapshot's recent runs carry it: a stopped run is neither ok nor a failure. */
export function recentRun(r: RunRecord): RecentRun {
	const stopped = r.stoppedBy === "person" || r.aborted === true;
	return {
		job: r.jobName ?? r.jobId,
		at: r.finishedAt,
		ok: r.ok,
		...(stopped ? { stopped: true as const, ...(r.stoppedBy === "person" ? { byPerson: true as const } : {}) } : { error: r.error ? previewRedacted(r.error, 100) : undefined }),
		cost: r.usage?.cost,
	};
}

export interface HostSnapshot {
	pid: number;
	host: string;
	startedAt: string;
	/** Who started it, whose environment (keys exported in its shell, PATH) it has. */
	startedBy?: string;
	model?: string;
	/** PI_LOOPS_VERSION of the host. */
	version?: string;
	/**
	 * A newer copy is installed and has not taken over yet (src/handover.ts `handoverStatus`): it
	 * waits for what is in flight, or, with `failed`, it was started and did not take over, for `why`.
	 */
	handover?: { line: string; failed?: true; why?: string };
	/**
	 * The conversations a window holds right now, from the leases: where their plain jobs and results
	 * go. `page` when the holder is a conversation open in the browser page: its tabs, and how long
	 * since one of them asked for anything.
	 * `title`: the conversation's name or first message (src/session-head.ts sessionTitle), when its file says.
	 */
	sessions?: Array<{ sessionId: string; pid: number; mode?: string; page?: { tabs: number; idleMs: number }; title?: string }>;
	runs: Array<{ runId: string; label: string; jobId: string; startedAt: string; promptPreview: string; sessionFile?: string }>;
	checks: Array<{ traceId: string; sourceLabel: string; eventLabel: string; startedAt: string; cwd: string }>;
	jobs: { enabled: number; total: number };
	slots?: { inUse: number; limit: number };
	runQueue?: RunQueueSnapshot;
	runQueueUnavailable?: true;
	rules: { enabled: number; total: number };
	inboxNew: number;
	mcp: Array<{ name: string; state: string; lastError?: string }>;
	/** The last few runs, newest first: a host that has been failing for hours must not look idle. */
	recent?: RecentRun[];
	/** Jobs currently carrying an error, and when anything is next due. */
	failing?: Array<{ job: string; error: string }>;
	nextDue?: string;
	/** Today's spend against the cap, when one is configured. */
	budget?: { spent: number; cap: number };
	/** The browser page's address, without its token, once its port is bound. */
	page?: string;
	/** Conversations open in the page right now. */
	pageOpen?: number;
	/** Why the page is not served yet, as the status line says it after `page: `. */
	pageWaiting?: string;
	/** The latest rule check of each project: windows show it in /triggers status and the panel, since checks run here. */
	lastPolls?: Array<{ at: string; cwd: string; outcome: string; traceId: string; sourceLabel: string; eventLabel: string; summary: string }>;
	/** The latest warnings from the background process, numbered from 1 per process (see `noticesToShow`). */
	notices?: Notice[];
	/** Every conversation with rows in `requests/`, read from the files (`requestQueues`). */
	requests?: RequestQueue[];
}

/** A conversation's request queue as `pi-loops status` and the status page show it: depth, age, dead rows, who would run them. */
export interface RequestQueue {
	sessionId: string;
	count: number;
	/** The oldest row's `created_at`. */
	oldest: string;
	/** Rows at the dead-letter limit, in the file until a drain buries them. */
	dead: number;
	holder: { kind: "terminal"; pid: number } | { kind: "host" } | { kind: "nobody" };
}

/**
 * Each session's queue, from the files alone, so the CLI can say it while pi-loops is down. A
 * session with nothing queued is left out. Nothing of a row's text is read into it.
 */
export function requestQueues(store: Pick<RequestStore, "sessions" | "list">, leases: Pick<LeaseStore, "read">, probe?: ProcessProbe): RequestQueue[] {
	return store
		.sessions()
		.sort()
		.flatMap((sessionId): RequestQueue[] => {
			// A row that a run has claimed is running, not waiting: it is in the list of runs.
			const rows = store.list(sessionId).filter((row) => !row.run);
			if (!rows.length) return [];
			const holder = leases.read(sessionId)?.holder;
			const live = holder && holderAlive(holder, probe) ? holder : undefined;
			return [
				{
					sessionId,
					count: rows.length,
					oldest: rows.map((r) => r.created_at).sort((a, b) => Date.parse(a) - Date.parse(b))[0],
					dead: rows.filter((r) => r.attempts >= DEAD_AFTER_ATTEMPTS).length,
					holder: !live ? { kind: "nobody" } : holderKind(live) === "host" ? { kind: "host" } : { kind: "terminal", pid: live.pid },
				},
			];
		});
}

/**
 * What waits for each conversation, in plain words: a total, then one line per conversation. None
 * when nothing waits. `where: false` leaves out where each is open, for a view that says it already.
 */
export function requestLines(queues: readonly RequestQueue[], now: number, opts: { where?: boolean } = {}): string[] {
	if (!queues.length) return [];
	const total = queues.reduce((n, q) => n + q.count, 0);
	const dead = queues.reduce((n, q) => n + q.dead, 0);
	const undelivered = (n: number) => `${n} could not be delivered`;
	const where = (q: RequestQueue) => (q.holder.kind === "terminal" ? `open in pid ${line(q.holder.pid)}` : q.holder.kind === "host" ? "in the background" : "closed");
	const head = `  ${plural(total, "message")} waiting for ${plural(queues.length, "conversation")}${dead ? `, ${undelivered(dead)}` : ""}`;
	return [head, ...queues.map((q) => `    ${shortSessionId(line(q.sessionId))}: ${line(q.count)} waiting · oldest ${formatWait(now - Date.parse(q.oldest))}${q.dead ? ` · ${undelivered(q.dead)}` : ""}${opts.where === false ? "" : ` · ${where(q)}`}`)];
}

/** A warning from the background process: a job disabled or parked, a state write that failed, the budget reached. */
export interface Notice {
	seq: number;
	at: string;
	text: string;
	/** The project it is about; none for the machine's (the budget, the store). */
	cwd?: string;
}

/** How many warnings the background process keeps, and how long a repeat of one stays quiet. */
export const NOTICES_KEPT = 50;
const NOTICE_REPEAT_MS = 60 * 60 * 1000;
/** On a window's first look, warnings this recent are still news (one parked at startup, say). */
const NOTICE_RECENT_MS = 10 * 60 * 1000;

/**
 * Keep a warning for windows to fetch, redacted, and return the next sequence number. The same text
 * within the hour is kept once: a store that cannot be read says so on every tick.
 */
export function keepNotice(kept: Notice[], seq: number, text: string, cwd: string | undefined, now: number): number {
	const clean = redact(text);
	if (kept.some((n) => n.text === clean && n.cwd === cwd && now - Date.parse(n.at) < NOTICE_REPEAT_MS)) return seq;
	kept.push({ seq: seq + 1, at: stamp(now), text: clean, ...(cwd ? { cwd } : {}) });
	while (kept.length > NOTICES_KEPT) kept.shift();
	return seq + 1;
}

/**
 * Which of the background process's warnings a window shows: its own project's and the machine's,
 * each once. On its first look, only the recent ones: a window opened after something was said
 * still hears it, and one opened a day later is not handed a backlog.
 */
export function noticesToShow(notices: Notice[], seen: { pid: number; seq: number } | undefined, pid: number, cwd: string, sameProject: (a: string, b: string) => boolean, now: number = Date.now()): { show: Notice[]; seen: { pid: number; seq: number } } {
	const last = notices.reduce((max, n) => Math.max(max, n.seq), 0);
	const mine = (n: Notice) => !n.cwd || sameProject(n.cwd, cwd);
	if (!seen) return { show: notices.filter((n) => mine(n) && now - Date.parse(n.at) < NOTICE_RECENT_MS), seen: { pid, seq: last } };
	const after = seen.pid === pid ? seen.seq : 0;
	return { show: notices.filter((n) => n.seq > after && mine(n)), seen: { pid, seq: Math.max(after, last) } };
}

/**
 * `stop` carries why: `restart` and `upgrade` wait for the page's turns to finish (src/host.ts), a
 * plain `stop` does not; one without a reason is a plain stop, as every sender before 0.24 sends it.
 * `upgrade` comes from a window running a newer pi-loops: the host leaves, and that window starts the
 * new code. `ring` is the doorbell: a producer wrote a row for a conversation it does not hold
 * (`request:<session>`), or gave a conversation back (`lease:<session>`), and the host delivers
 * without waiting for its tick. It is answered before the delivery runs, and ignored when lost.
 * `handover` comes from an installer that has finished (`pi-loops upgrade`): the process looks at
 * its own copy on disk now and, when that is newer, starts it to take over (src/handover.ts).
 */
export type HostRequest =
	| { op: "status" }
	| { op: "abort"; runId?: string; traceId?: string }
	| { op: "stop"; reason?: StopReason }
	| { op: "upgrade" }
	| { op: "handover" }
	| { op: "run"; jobId: string; requestedBy?: RunRequester }
	| { op: "ring"; note: string }
	| PageOpenRequest
	| { op: "pair" };
/**
 * Open a conversation in the browser page: `sessionId` and `sessionFile` for one that exists, neither
 * for a new one in `cwd`. `piArgs` go to that conversation's pi when it is started for this.
 */
export type PageOpenRequest = { op: "page-open"; cwd: string; sessionId?: string; sessionFile?: string; piArgs: string[]; openFile?: boolean; copyKey?: boolean };
/** How long the one-use key `pi-loops` prints for another browser (`copyKey`) works: long enough to copy it there. */
export const COPY_KEY_MS = 10 * 60_000;
/** Why the process is asked to leave. */
export type StopReason = "stop" | "restart" | "upgrade";

/**
 * What `handover` answers. `go`: the copy on disk is newer and was started to take over. `none`: it
 * is not newer, this process does not follow its copy (a checkout), or it is leaving already. `under way`: a copy started earlier has not
 * taken over or failed yet. `waiting`: the copy on disk is newer, and runs in flight end first.
 */
export type HandoverAnswer = "go" | "none" | "under way" | "waiting";

/**
 * What a second stop or upgrade is told while the first one is still leaving: it is not started
 * again. A plain stop that arrives while a restart or an upgrade waits ends that wait instead.
 */
export const ALREADY_LEAVING = "already leaving";
/** What a stop or upgrade is told when the process refuses it and stays (`HostChannelHandlers.leaves`). */
export const NOT_LEAVING = "not leaving";

/**
 * `ran` is `true`, or why the loop did not start (the same refusal `/cron run` prints). `page-open`
 * answers `url` (the conversation's page, no token), `sessionId` and `openKey` (one load, a minute),
 * and with `openFile` the path of a 0600 file that sends a browser to the keyed page; with `copyKey`
 * a second one-use key, good for `COPY_KEY_MS`, for the address the launcher prints;
 * `reused` when the page already had it open, and `ignoredArgs`, the pi arguments that open pi never
 * saw. `pair` answers `code` and `addresses`, the page's addresses on
 * the machine's networks (none while it listens on loopback only).
 */
export type HostResponse =
	| { ok: true; note?: typeof ALREADY_LEAVING | typeof NOT_LEAVING; handover?: HandoverAnswer; snapshot?: HostSnapshot; aborted?: boolean; stopping?: "run" | "row"; ran?: true | string; url?: string; sessionId?: string; openKey?: string; openFile?: string; copyKey?: string; reused?: true; ignoredArgs?: string[]; code?: string; addresses?: string[] }
	| { ok: false; error: string };
/** What the page answers to `page-open`: everything but `ok`, or why not. */
export type PageOpened = { url: string; sessionId: string; openKey: string; openFile?: string; copyKey?: string; reused?: true; ignoredArgs?: string[] } | { error: string };

/**
 * What `page-open` says to `--api-key`. A page's pi arguments are kept in `pages/` so the
 * conversation reopens the same way after an idle stop or a restart; a key there is a secret on disk.
 */
export const API_KEY_REFUSAL = "--api-key would be kept on disk with the page's pi arguments; set the provider's environment variable (for example ANTHROPIC_API_KEY or OPENAI_API_KEY) before pi-loops starts, or log in with pi's /login in a terminal";

/** pi arguments that would make a page's pi something other than a window: never passed through. */
const NOT_A_WINDOW = ["--mode", "-p", "--print", "--session-dir"];

/** Why one of pi's arguments keeps the child from being a window, or undefined. */
function piArgRefusal(piArgs: string[]): string | undefined {
	for (const arg of piArgs) {
		if (arg === "--api-key" || arg.startsWith("--api-key=")) return API_KEY_REFUSAL;
		const flag = NOT_A_WINDOW.find((f) => arg === f || arg.startsWith(`${f}=`));
		if (flag) return `${flag} would make the child something other than a window`;
	}
	return undefined;
}

/** Why one of the boolean fields is mistyped, or undefined. */
function booleanRefusal(req: Partial<PageOpenRequest>): string | undefined {
	for (const field of ["openFile", "copyKey"] as const) if (req[field] !== undefined && typeof req[field] !== "boolean") return `page-open: ${field} must be true or false`;
	return undefined;
}

/**
 * What `page-open` refuses before anything is started, or undefined. The request came over the
 * socket: `cwd` has to be a directory that exists, named absolutely, and every pi argument a string.
 */
export function pageOpenRefusal(req: Partial<PageOpenRequest>): string | undefined {
	if (typeof req.cwd !== "string" || !path.isAbsolute(req.cwd) || !isDirectory(req.cwd)) return "page-open needs cwd, an absolute path to a directory";
	if (!Array.isArray(req.piArgs) || !req.piArgs.every((a) => typeof a === "string")) return "page-open needs piArgs, a list of strings";
	const argRefusal = piArgRefusal(req.piArgs);
	if (argRefusal) return argRefusal;
	if (req.sessionId !== undefined && typeof req.sessionId !== "string") return "page-open: sessionId must be a string";
	if (req.sessionFile !== undefined && (typeof req.sessionFile !== "string" || !path.isAbsolute(req.sessionFile))) return "page-open: sessionFile must be an absolute path";
	return booleanRefusal(req);
}

function isDirectory(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false; // not there, or not ours to look at: not a directory to start pi in
	}
}

/** What a stop asked of pi-loops in the background came to: the run is being stopped, its conversation's queue has the stop, or nothing was running. */
export type StopAnswer = { stopping: "run" | "row" } | { finished: true };

export interface StopDeps {
	/** The runs in flight here (`RunList.all()`). */
	runs: () => ReadonlyArray<{ runId: string }>;
	/** The closed conversation this process holds for `runId`'s turn, when the run is a held turn. */
	heldSession: (runId: string) => string | undefined;
	/** Abort a loop run as a person asked (`RunList.stop`, STOPPED_BY_PERSON). */
	abortRun: (runId: string) => boolean;
	/** Append a stop row for `runId` to the conversation's queue and ring it. */
	stopThroughRow: (sessionId: string, runId: string) => void;
}

/**
 * The one stop decision, for the control socket's `abort` and the page's Stop this run. A held turn
 * in a closed conversation is stopped through a stop row in its queue, which is what leaves the
 * `request` audit row saying so; a loop run is aborted at once. `prefix` lets a typed id be the
 * shortened one the status lines show; the page sends whole ids only.
 */
export function stopRun(ref: string, deps: StopDeps, opts: { prefix: boolean }): StopAnswer {
	const runs = deps.runs();
	const match = runs.find((r) => r.runId === ref) ?? (opts.prefix && ref ? runs.find((r) => r.runId.startsWith(ref)) : undefined);
	if (!match) return { finished: true };
	const sessionId = deps.heldSession(match.runId);
	if (sessionId) {
		deps.stopThroughRow(sessionId, match.runId);
		return { stopping: "row" };
	}
	return deps.abortRun(match.runId) ? { stopping: "run" } : { finished: true };
}

/** What `stopRunFrom` needs of the background process: its runs, its held turns, its leases and its queue. */
export interface StopHost {
	/** The process-wide runs, which also owns person-requested stop metadata. */
	runs: Pick<RunList, "all" | "stop" | "noteStopFrom">;
	heldTurn(sessionId: string): { runId: string } | undefined;
	ring(sessionId: string): void;
	leases: () => Parameters<typeof heldTurnFor>[0];
	append: (row: UnclaimedRow) => void;
	createdBy: () => Row["created_by"];
}

/**
 * The one stop the background process offers, wired: the socket's `abort` (`source` "cli", a typed
 * prefix allowed) and the page's Stop this run and the waiting page's Stop it (`source` "person",
 * the whole id). A held turn gets a stop row in its conversation's queue, rung at once, and its
 * holder's drain aborts the turn; the record says where the stop came from either way.
 */
export function stopRunFrom(source: "cli" | "person", prefix: boolean, host: StopHost): (runId: string) => StopAnswer {
	const from = source === "person" ? "page" : "cli";
	return (runId) =>
		stopRun(runId, {
			runs: () => host.runs.all(),
			heldSession: (id) => {
				const turn = heldTurnFor(host.leases(), id);
				return turn?.kind === "turn" && turn.runId === id && host.heldTurn(turn.sessionId)?.runId === id ? turn.sessionId : undefined;
			},
			abortRun: (id) => host.runs.stop(id, from),
			stopThroughRow: (sessionId, id) => {
				host.runs.noteStopFrom(id, from);
				host.append(stopRow(sessionId, { id }, source, host.createdBy()));
				host.ring(sessionId);
			},
		}, { prefix });
}

export interface HostChannelHandlers {
	status: () => HostSnapshot;
	/** `abort` with a run id (stopRun, through stopRunFrom above). */
	stopRun: (runId: string) => StopAnswer;
	abortCheck: (traceId: string) => boolean;
	/**
	 * Called once per leave, and once more with `stop` when a plain stop cuts short the wait of a
	 * restart or an upgrade. Every stop or upgrade after the first is answered `ALREADY_LEAVING`.
	 */
	stop: (reason: StopReason) => void;
	/**
	 * Asked when a stop or an upgrade that `stop` would be called for arrives, before it is answered.
	 * False: the process stays, `stop` is not called, and the answer is `NOT_LEAVING`. True: it leaves,
	 * and it knows so from the request on, not only when `stop` runs 50 ms later. Without it, no
	 * request is refused.
	 */
	leaves?: (reason: StopReason) => boolean;
	/** Look at this process's own copy on disk now, as an installer that has finished asks. Without it, `handover` is an unknown op, as it is to a pi-loops that has no such op. */
	handover?: () => HandoverAnswer;
	/** `requestedBy` is the conversation a person asked from; absent from an older window, and then the run is as before. */
	run: (jobId: string, requestedBy?: RunRequester) => Promise<true | string>;
	/** Deliver what is queued for the session, now; returns at once. */
	ring: (sessionId: string) => void;
	/** An answer row landed in another process: the automation queue drains now, not on the next tick. */
	wake: () => void;
	/** Open a conversation in the browser page; the request has passed `pageOpenRefusal`. */
	pageOpen: (req: Omit<PageOpenRequest, "op">) => Promise<PageOpened>;
	/** A pairing code for another device and the addresses it can open, or why there is none. */
	pair: () => { code: string; addresses: string[] } | { error: string };
}

/** What a doorbell note may say: which store changed, and for which session. `answer` names no session: the automation queue's wake is undifferentiated. */
export type RingNote = { kind: "request" | "lease"; sessionId: ConversationId } | { kind: "answer" };
const MAX_RING_NOTE = 200;

/**
 * A note arrives over the socket, or is a file name a watcher saw: the session id in it becomes a
 * path under the loops directory, so anything that is no session id (src/lane.ts) is refused here, and the
 * note never reaches the stores.
 */
export function parseRingNote(note: unknown): RingNote | undefined {
	if (typeof note !== "string" || note.length > MAX_RING_NOTE) return undefined;
	// `answer` carries nothing: no path is built from it, so there is nothing in it to refuse.
	if (note === "answer") return { kind: "answer" };
	const m = /^(request|lease):(.+)$/s.exec(note);
	if (!m) return undefined;
	// Not a session id (a path, an empty name, a lane of another kind): no note.
	const lane = parseLane(m[2]);
	return lane?.kind === "conversation" ? { kind: m[1] as RingNote["kind"], sessionId: lane.id } : undefined;
}

/**
 * How long a connection may stay open, by op. `page-open` may wait 15 s for an orphaned pi to stop
 * and as long again for the new one to name its conversation; nothing else waits on pi.
 */
export const CONTROL_TIMEOUT_MS = { "page-open": 30_000, other: 10_000 } as const;
export type ControlTimeouts = { [op in keyof typeof CONTROL_TIMEOUT_MS]: number };

/** One newline-delimited JSON request per connection, answered and closed. */
export function serveHostChannel(dir: string, handlers: HostChannelHandlers, log?: (message: string) => void, timeouts: ControlTimeouts = CONTROL_TIMEOUT_MS): net.Server {
	const socketPath = hostSocketPath(dir);
	if (!prepareSocketDir(socketPath, log)) return net.createServer();
	// The directory holds prompts, findings, transcripts and (on POSIX) a control socket file: it is
	// the owner's alone. `listen()` creates the socket with the process umask (0775 under umask 002)
	// and only chmods afterwards, so the directory mode is what closes that window. A named pipe has
	// no file to clean up and no mode to set.
	if (process.platform !== "win32") {
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		try {
			fs.chmodSync(dir, 0o700);
		} catch (err: any) {
			log?.(`could not restrict ${dir} to this user: ${errorText(err)}`);
		}
		try {
			// `force` only swallows ENOENT: in a sticky temp directory this can be EPERM, and an
			// unhandled throw here would take the whole host down at startup.
			if (ownedSocket(socketPath)) fs.rmSync(socketPath, { force: true }); // left by a crashed host
			else if (fs.existsSync(socketPath)) throw new Error(`${socketPath} exists and is not ours`);
		} catch (err: any) {
			log?.(`control channel: ${errorText(err)}`);
			return net.createServer(); // an unbound server: the host runs, `host status` falls back to the pid
		}
	}
	// One leave per process: a window that finds an older version keeps asking it to make way every
	// tick, and none of those may start the wait for the page's turns again. A person's plain stop
	// may still end that wait, once: it must not sit out two minutes and then meet the CLI's SIGKILL.
	let leaving: StopReason | undefined;
	const server = net.createServer((socket) => {
		socket.setEncoding("utf8");
		let buf = "";
		socket.on("data", (chunk) => {
			buf += chunk;
			const nl = buf.indexOf("\n");
			if (nl < 0) {
				if (buf.length > 4096) socket.destroy();
				return;
			}
			const raw = buf.slice(0, nl);
			buf = "";
			socket.removeAllListeners("data"); // one request per connection, never replayed
			const answer = async (): Promise<HostResponse> => {
				const req = JSON.parse(raw) as HostRequest;
				if (req.op === "page-open") socket.setTimeout(timeouts["page-open"]);
				// A run's stop by its id, or a check's by its trace, when there is no run id.
				const answerAbort = (req: Extract<HostRequest, { op: "abort" }>): HostResponse => {
					if (req.runId) {
						const answer = handlers.stopRun(req.runId);
						return "stopping" in answer ? { ok: true, aborted: true, stopping: answer.stopping } : { ok: true, aborted: false };
					}
					return { ok: true, aborted: req.traceId ? handlers.abortCheck(req.traceId) : false };
				};
				// Who asked decides the run's shape: a bare ask runs plainly, a named session's run comes back to it.
				const answerRun = async (req: Extract<HostRequest, { op: "run" }>): Promise<HostResponse> => {
					if (typeof req.jobId !== "string") return { ok: false, error: "run needs a jobId" };
					const by: unknown = req.requestedBy;
					if (by === undefined) return { ok: true, ran: await handlers.run(req.jobId) };
					const sessionId = by && typeof by === "object" ? (by as { sessionId?: unknown }).sessionId : undefined;
					if (typeof sessionId !== "string" || !sessionId) return { ok: false, error: "run's requestedBy needs a sessionId" };
					return { ok: true, ran: await handlers.run(req.jobId, { sessionId }) };
				};
				const answerRing = (req: Extract<HostRequest, { op: "ring" }>): HostResponse => {
					const note = parseRingNote(req.note);
					if (!note) return { ok: false, error: "ring needs a note of the form request:<session> or lease:<session>, or the word answer" };
					if (note.kind === "answer") handlers.wake();
					else handlers.ring(note.sessionId);
					return { ok: true };
				};
				const answerPageOpen = async (req: PageOpenRequest): Promise<HostResponse> => {
					const refused = pageOpenRefusal(req);
					if (refused) return { ok: false, error: refused };
					const opened = await handlers.pageOpen({ cwd: req.cwd, sessionId: req.sessionId, sessionFile: req.sessionFile, piArgs: req.piArgs, ...(req.openFile ? { openFile: true } : {}), ...(req.copyKey ? { copyKey: true } : {}) });
					return "error" in opened ? { ok: false, error: opened.error } : { ok: true, ...opened };
				};
				const answerPair = (): HostResponse => {
					const paired = handlers.pair();
					return "error" in paired ? { ok: false, error: paired.error } : { ok: true, code: paired.code, addresses: paired.addresses };
				};
				// One leave per process: the first stop or upgrade wins; a later plain stop may still
				// end the wait once, so two windows asking at once never restart it.
				const answerStop = (req: Extract<HostRequest, { op: "stop" } | { op: "upgrade" }>): HostResponse => {
					const reason: StopReason = req.op === "upgrade" ? "upgrade" : req.reason === "restart" || req.reason === "upgrade" ? req.reason : "stop";
					const first = !leaving;
					if (!first && !(reason === "stop" && leaving !== "stop")) return { ok: true, note: ALREADY_LEAVING };
					if (handlers.leaves && !handlers.leaves(reason)) return { ok: true, note: NOT_LEAVING };
					leaving = reason;
					setTimeout(() => handlers.stop(reason), 50).unref?.();
					return first ? { ok: true } : { ok: true, note: ALREADY_LEAVING };
				};
				if (req.op === "status") return { ok: true, snapshot: handlers.status() };
				if (req.op === "abort") return answerAbort(req);
				if (req.op === "run") return await answerRun(req);
				if (req.op === "ring") return answerRing(req);
				if (req.op === "page-open") return await answerPageOpen(req);
				if (req.op === "pair") return answerPair();
				if (req.op === "stop" || req.op === "upgrade") return answerStop(req);
				if (req.op === "handover" && handlers.handover) return { ok: true, handover: handlers.handover() };
				return { ok: false, error: `unknown op ${JSON.stringify((req as any).op)}` };
			};
			answer()
				.catch((err: any): HostResponse => ({ ok: false, error: errorText(err) }))
				.then((response) => socket.end(`${JSON.stringify(response)}\n`, () => socket.destroy()))
				.catch(() => socket.destroy());
		});
		socket.on("error", () => socket.destroy());
		socket.setTimeout(timeouts.other, () => socket.destroy());
	});
	server.on("error", (err: any) => log?.(`control channel: ${errorText(err)}`));
	server.listen(socketPath, () => {
		// A named pipe's DACL already limits who may connect; there is no file mode to set.
		if (process.platform === "win32") return;
		try {
			fs.chmodSync(socketPath, 0o600);
		} catch (err: any) {
			// Never leave a reachable control socket behind because a chmod failed.
			log?.(`could not restrict the control socket; closing it: ${errorText(err)}`);
			server.close();
		}
	});
	server.unref();
	return server;
}

/**
 * The tick's check of the control channel: returns the server to keep. A socket file removed while
 * the host runs (an OS temp cleaner, a manual cleanup) leaves the server listening on the deleted
 * inode, where no control op reaches it. That server is closed and the startup bind runs again.
 * "re-bound" is said only when the new server listens. A bind that fails says why once: the
 * retries of a server that does not listen are silent. A path that now holds something that is
 * not a socket is left as it is.
 */
export function healHostChannel(dir: string, current: net.Server | undefined, handlers: HostChannelHandlers, log: (message: string) => void): net.Server | undefined {
	// A named pipe is not a file and disappears with its process: there is nothing to notice or rebind.
	if (process.platform === "win32") return current;
	const socketPath = hostSocketPath(dir);
	let present = false;
	try {
		present = fs.lstatSync(socketPath).isSocket();
		// Not a socket, so not ours to replace: closing the old server would unlink it.
		if (!present) return current;
	} catch {
		/* removed */
	}
	const listening = current?.listening ?? false;
	if (!channelNeedsRebind({ present, ours: ownedSocket(socketPath), listening })) return current;
	if (listening) current!.close();
	const next = serveHostChannel(dir, handlers, listening ? log : undefined);
	next.once("listening", () => log("control socket was removed or stale; re-bound"));
	return next;
}

/** Ask a running host something. Returns undefined when no host is listening. */
export function askHost(dir: string, request: HostRequest, timeoutMs = 2000): Promise<HostResponse | undefined> {
	const socketPath = hostSocketPath(dir);
	return new Promise((resolve) => {
		// Not just "does it exist": whoever is listening there gets to answer for the host, and this
		// answer decides whether `host stop` sends a signal. Someone else's socket is no host at all.
		if (!ownedSocket(socketPath)) return resolve(undefined);
		const socket = net.createConnection(socketPath);
		let buf = "";
		let timer: NodeJS.Timeout | undefined;
		const done = (value: HostResponse | undefined) => {
			clearTimeout(timer);
			socket.destroy();
			resolve(value);
		};
		timer = setTimeout(() => done(undefined), timeoutMs);
		// `pi-loops` has nothing else to wait on during a page-open: with the timer unref'd, Node would
		// exit mid-wait with "unsettled top-level await". A window's asks must not hold pi open.
		if (request.op !== "page-open") timer.unref?.();
		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
		socket.on("data", (chunk) => {
			buf += chunk;
			const nl = buf.indexOf("\n");
			if (nl < 0) return;
			try {
				done(JSON.parse(buf.slice(0, nl)) as HostResponse);
			} catch {
				done(undefined);
			}
		});
		socket.on("error", () => done(undefined));
		// Closed with no answer (it gave up on the request): no answer, now, not at our own timeout.
		socket.on("close", () => done(undefined));
	});
}

/**
 * Ring the host's doorbell, if one is listening: the row is in the file already, so the answer and
 * every failure are ignored, and the caller never waits longer than `askHost`'s timeout. The tick
 * is the floor for a ring that is lost.
 */
export function ringHost(dir: string, note: string): Promise<void> {
	return askHost(dir, { op: "ring", note }).then(
		() => undefined,
		() => undefined,
	);
}

/**
 * Everything here arrived over a socket and is printed to a terminal. Even with the socket
 * ownership-checked, a snapshot is data from another process: escape sequences would repaint the
 * lines around it, and a number that is not a number would throw out of `toFixed`.
 */
function line(text: unknown): string {
	return String(text ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
}
/** A stamp in the one local format every terminal line uses; the text itself when it is not a time. */
function localTime(text: unknown): string {
	const ms = Date.parse(String(text ?? ""));
	return Number.isNaN(ms) ? line(text) : formatLocal(ms);
}
function money(n: unknown, digits: number): string {
	return Number.isFinite(Number(n)) ? Number(n).toFixed(digits) : "?";
}

export function openConversations(n: number): string {
	return n === 0 ? "no conversation open" : n === 1 ? "1 open conversation" : `${n} open conversations`;
}

function snapshotHeaderLines(s: HostSnapshot): string[] {
	return [
		`  pid ${line(s.pid)} on ${line(s.host)}, started ${localTime(s.startedAt)}${s.model ? `, model ${line(s.model)}` : ""}`,
		`  ${s.version ? `pi-loops ${line(s.version)} · ` : ""}${line(s.jobs?.enabled)}/${line(s.jobs?.total)} loops, ${line(s.rules?.enabled)}/${line(s.rules?.total)} rules enabled · inbox: ${line(s.inboxNew)} new`,
		...(s.handover ? [`  ${s.handover.failed ? "! " : ""}${line(s.handover.line)}`] : []),
		...(s.startedBy ? [`  started by ${line(s.startedBy)}`] : []),
	];
}

function snapshotSessionLines(s: HostSnapshot): string[] {
	return (s.sessions ?? []).map((h) => {
		const which = line(conversationLabel(String(h.sessionId ?? ""), typeof h.title === "string" ? h.title : undefined));
		if (h.page) return `  conversation ${which} open in the page (pid ${line(h.pid)}, ${line(h.page.tabs)} ${Number(h.page.tabs) === 1 ? "tab" : "tabs"}, idle ${formatWait(Number(h.page.idleMs))})`;
		return `  conversation ${which} open in pid ${line(h.pid)}${h.mode ? ` (${line(h.mode)})` : ""}`;
	});
}

function snapshotActivityLines(s: HostSnapshot): string[] {
	return [
		...(s.runs ?? []).map((r) => `  running ${line(r.label)} (${line(r.runId).slice(0, 12)}) since ${localTime(r.startedAt)}: ${line(r.promptPreview)}`),
		...(s.checks ?? []).map((c) => `  checking ${line(c.sourceLabel)}/${line(c.eventLabel)} (${line(c.traceId).slice(0, 8)}) in ${line(c.cwd)}`),
		...(s.mcp ?? []).map((m) => `  mcp ${line(m.name)}: ${line(m.state)}${m.lastError ? ` — ${line(m.lastError)}` : ""}`),
	];
}

function snapshotQueueLines(s: HostSnapshot): string[] {
	if (s.runQueueUnavailable) return ["  Automation queue unavailable · automation dispatch is paused"];
	if (!s.runQueue) return [];
	return [`  Automation queue ${line(s.runQueue.active)}/${line(s.runQueue.limit)} running · ${line(s.runQueue.queued)} waiting${s.runQueue.paused ? " · dispatch paused" : ""}`];
}

function snapshotIdleLines(s: HostSnapshot): string[] {
	if (s.runs?.length || s.checks?.length || (s.runQueue?.active ?? 0) > 0) return [];
	return [`  nothing running right now${s.nextDue ? ` · next due ${localTime(s.nextDue)}` : ""}`];
}

function snapshotBudgetLines(s: HostSnapshot): string[] {
	if (!s.budget || !(Number(s.budget.cap) > 0)) return [];
	return [`  spent today: $${money(s.budget.spent, 2)} of $${money(s.budget.cap, 2)}${Number(s.budget.spent) >= Number(s.budget.cap) ? " — dispatching is paused" : ""}`];
}

function snapshotPageLines(s: HostSnapshot): string[] {
	if (s.page) return [`  page: ${line(s.page)}${s.pageOpen === undefined ? "" : ` · ${openConversations(Number(s.pageOpen) || 0)}`}`];
	if (s.pageWaiting) return [`  page: ${line(s.pageWaiting)}`];
	return [];
}

function snapshotStateLines(s: HostSnapshot): string[] {
	return [
		...snapshotIdleLines(s),
		...snapshotBudgetLines(s),
		...(s.failing ?? []).map((f) => `  ! ${line(snapshotLoopLabel(String(f.job ?? "")))}: ${line(f.error)}`),
		...snapshotPageLines(s),
	];
}

function snapshotRecentLines(s: HostSnapshot): string[] {
	// A stopped run is neither ok nor a failure.
	return (s.recent ?? []).map((r) => `  ${r.ok ? "ok  " : r.stopped ? "stop" : "FAIL"} ${localTime(r.at)}  ${line(snapshotLoopLabel(String(r.job ?? "")))}${r.cost ? ` · $${money(r.cost, 3)}` : ""}${r.byPerson ? " — stopped by you" : r.error ? ` — ${line(r.error)}` : ""}`);
}

/** The lines `/cron host` shows for a live host. `now` is for the ages of the queued requests. */
export function renderHostSnapshot(s: HostSnapshot, now = Date.now()): string[] {
	return [
		...snapshotHeaderLines(s),
		...snapshotSessionLines(s),
		...snapshotActivityLines(s),
		...snapshotQueueLines(s),
		...snapshotStateLines(s),
		...snapshotRecentLines(s),
		...requestLines(s.requests ?? [], now),
	];
}
