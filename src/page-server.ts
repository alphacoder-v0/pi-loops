/**
 * The HTTP server in front of the browser page: the token, the Host and cross-site checks, pairing,
 * and every route. What belongs to the conversation itself (pi's process, its events, its catalog,
 * its session file) is the `PageChild` of src/page-children.ts that `child()` returns.
 *
 * The automation panel reads pi-loops' own files (jobs.json, triggers.json, inbox.jsonl) rather
 * than scraping command output: they are on this machine, they are JSON, and text meant for a
 * human is a bad wire format.
 */
import { holdLine, olderPids, olderRunningLine, resumeUpgrade, upgradeHeld } from "./upgrade-hold.ts";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { ConversationIndex, holderOf, plainText, projectArgs, type RowReaders } from "./conversation-rows.ts";
import { cancelRow, formatWait, jobClaim, NO_TURN_WHY, personRow, queueOrder, requestFingerprint, claimAlive } from "./engine.ts";
import { type HostServiceRecord, liveHostService } from "./host-control.ts";
import { COPY_KEY_MS, type HostSnapshot, type PageOpened, type PageOpenRequest, type RecentRun, requestLines, type StopAnswer } from "./host-control-channel.ts";
import { buildSessionProjection, migrateSessionEntries, parseSessionEntries, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { DELIVERY_JOB_ID, holderAlive, holderDelivers, holderKind, type LeaseHolder, LeaseStore, procStart, type SessionLease, sessionFileName, shouldReadAgain, hostMayHold } from "./lease.ts";
import { ACTIVITY_WINDOW_MS, activityFrom, attentionFrom, machineWide } from "./activity.ts";
import { formatSchedule, scheduleWords, stamp } from "./schedule.ts";
import { type PathState, gateOf, gateShown, lookLine } from "./gate.ts";
import { failingJobs } from "./job-health.ts";
import { type JobHistory, type ListedJob, listedJob, listedNextRun } from "./job-status.ts";
import { type ClockFile, clockStore } from "./clock.ts";
import { historyOf, switchJob } from "./stores.ts";
import { loopLane, parseLane } from "./lane.ts";
import { loopSignal, type LoopSignal, SIGNAL_WINDOW_MS } from "./job-signal.ts";
import { applyTune, rowSignal, scheduleAudit, suggestTune } from "./job-tune.ts";
import { HELD_READ_MAX_BYTES } from "./held-read.ts";
import { Inbox, type InboxEntry, belongsToProject, inProject, isListed } from "./inbox.ts";
import { type AnswerReads, type InboxCard, CANCELLED_LINE, DECISION_CHIPS, DISMISS_CHIPS, clearPageLine, findingTranscript, answerLineFrom, answerWho, cancelRefusal, cardsOf, dismissLine, newestCards, dismissOutcome, noQuestionLine, questionWindowOpen, yesPageLine } from "./inbox-card.ts";
import { type PersonAnswers, personAnswers } from "./answers.ts";
import type { StepRefusal } from "./ask.ts";
import { INBOX_TEXT_MAX_CHARS } from "./protocol.ts";
import { isId } from "./id.ts";
import { fitChars, plainLine, redact, screenText } from "./redact.ts";
import { readSessionHead, shortSessionId } from "./session-head.ts";
import { JobStore, type LoopJob, MAX_PROMPT_BYTES } from "./store.ts";
import { summarizeSessionFile } from "./transcript.ts";
import { conversationLabel } from "./session-head.ts";
import { withFileLockSync } from "./lock.ts";
import { asleepNote, type OwnerView, runsSomewhere, whereRuns } from "./job-owner.ts";
import { loopLabel, queueSourceLabel, snapshotLoopLabel } from "./job-lines.ts";
import { plural } from "./plural.ts";
import {
	type ChildPool,
	type ChildView,
	COMMANDS_TTL_MS,
	DELIVERY_LABEL,
	decideOpen,
	guard,
	isDialog,
	maskSecrets,
	NO_PI_LOOPS,
	PAGE_CRASH_BUDGET,
	PAGE_STREAMS_PER_CHILD,
	PAGE_STREAMS_TOTAL,
	type PageChild,
} from "./page-children.ts";
import { removeOpenFile, sweepOpenFiles, writeOpenFile } from "./open-file.ts";
import { DEVICE_COOKIE, DEVICE_STORAGE_KEY, DeviceStore, KEY_KINDS, type KeyKind, UrlKeys, sameSecret } from "./page-devices.ts";
import { isInsideDir, realpathish, sameProject } from "./paths.ts";
import { RequestStore, type Row, requestedHere } from "./requests.ts";
import { awayIn, markProjectSeen, type ProjectSince } from "./seen.ts";
import { listRecipes, type Starter, starters } from "./recipe.ts";
import { type DynamicTriggerRule, newTraceId, TriggerStore } from "./triggers.ts";
import { type Proposal, answerProposal, answerRefusal, proposalCard, watchChoice } from "./watch-plan.ts";
import { loadConfig, pageLocalUrl, pageOnLoopback } from "./config.ts";
import { writeUiPref } from "./ui-prefs.ts";
import { ICON, PAGE, readPage, renderDoor, THEME_SCRIPT } from "./web.mjs";
import { RunQueueStore, cancelAutomation, conversationRows, runQueueSnapshot } from "./run-queue.ts";
import { producerAlive } from "./window-executor.ts";
import { errorText } from "./error-text.ts";

export interface PageServerOptions {
	dir: string;
	bind: { host: string; port: number };
	allowHosts: string[];
	token: string;
	version: string;
	pool: ChildPool;
	/** How a session id from HTTP is checked, and how its pi is started: the lease store's `read`. */
	sessions: { known: (sessionId: string) => Partial<Pick<SessionLease, "sessionFile" | "cwd" | "holder">> | undefined };
	/** The turn pi-loops is running in this conversation, if any: opening it waits for that turn. */
	heldTurn?: (sessionId: string) => { runId: string; label: string } | undefined;
	/** Stop this run (src/host-control-channel.ts stopRun), on a loop row and on the waiting page: the whole run id, never a prefix. */
	stopRun: (runId: string) => StopAnswer;
	/** A rule that waits for a path: its last look in the process that checks rules, and when the next one is. */
	ruleLook?: (ruleId: string) => { look: PathState; nextAt: number } | undefined;
	/**
	 * pi's sessions directory, which the conversation list reads (src/conversation-rows.ts). Without it
	 * the list reads only the directories of the session files leases name, so a server built in a
	 * test never reads the person's own.
	 */
	sessionsRoot?: string;
	/** The conversation `GET /` opens. */
	lastPage?: () => string | undefined;
	rememberPage?: (sessionId: string) => void;
	/** What pi-loops in the background is doing: the Background view. Without it there is none. */
	background?: () => HostStatus;
	/** Today's automation spend against the daily cap, for `GET /activity`'s attention block. */
	budget?: () => { spent: number; cap: number; over: boolean };
	/**
	 * The automation queue's doorbell, rung when a yes lands an answer row: the server is in the host's
	 * process, and without the ring the row waits for the next tick — up to a tick's length of nothing
	 * happening after the person said yes. A terminal's yes still waits (docs/design.md).
	 */
	wakeAutomation?: () => void;
	log: (line: string) => void;
	onListenError: (err: NodeJS.ErrnoException) => void;
}

export interface PageServer {
	url(): string;
	port(): number;
	newPairCode(): string;
	/** A one-shot key, good for one load within a minute (or `ttlMs`), that opens this conversation's page. */
	openKeyFor(sessionId: string, ttlMs?: number): string;
	/**
	 * The same key, kept in a file only this user can read that sends a browser to the keyed page:
	 * what `pi-loops` opens, so the key is in no command line. The file goes with the key.
	 */
	openFileFor(sessionId: string): { openKey: string; openFile: string };
	/** Event streams open across every child. */
	clients(): number;
	close(): void;
}

/**
 * The token is kept in a file rather than made fresh each launch, so the address stays the same
 * one every time: bookmark http://127.0.0.1:4173/ and it works tomorrow. It is a boring secret —
 * 0600 in the loops directory, next to the jobs it lets you run — and it exists because anything
 * that reaches /rpc gets the whole session, including any *website* you happen to have open (a
 * page cannot read this server's answers, but without a check it could still tell your agent what
 * to do). You will not have to type it: a browser is remembered after its first visit.
 */
export function webToken(dir: string, fail: (message: string) => never): string {
	fs.mkdirSync(dir, { recursive: true });
	// Two windows opening together may both start pi-loops, and both get here before either claims
	// the service: under the lock, the second reads the token the first wrote instead of replacing it.
	// `fail` is called after the lock is released: the host's `fail` exits, and a lock left behind
	// would hold the next start for its whole stale window.
	try {
		return withFileLockSync(path.join(dir, "web-token.lock"), () =>
			readOrMakeToken(dir, (message) => {
				throw new TokenRefused(message);
			}),
		);
	} catch (err: any) {
		return fail(err instanceof TokenRefused ? err.message : `pi-loops web: ${errorText(err)}`);
	}
}

class TokenRefused extends Error {}

function readOrMakeToken(dir: string, fail: (message: string) => never): string {
	const file = path.join(dir, "web-token");
	// 0.22.8 kept its token in a cookie that every port on 127.0.0.1 receives for a year, so the
	// first 0.24 start replaces a token it finds without this marker, once. A token written after
	// the marker is the person's own and is kept.
	const marker = path.join(dir, "web-token.v024");
	// lstat, as for the token file: a dangling symlink here is not "not rotated yet", and reading
	// it as that rotated the token on every start and then failed on the marker.
	let markerStat: fs.Stats | undefined;
	try {
		markerStat = fs.lstatSync(marker);
	} catch (err: any) {
		if (err?.code !== "ENOENT") fail(`pi-loops web: ${errorText(err)}`);
	}
	if (markerStat && !markerStat.isFile()) fail(`pi-loops web: ${marker} is not a regular file`);
	const rotated = !!markerStat;
	try {
		// lstat, not stat: a symlink here is not a token file, it is someone else choosing where
		// this process reads and writes. LOOPS_DIR can be pointed anywhere with --loops-dir.
		const st = fs.lstatSync(file);
		if (!st.isFile()) throw new Error(`${file} is not a regular file`);
		if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`${file} belongs to another user`);
		// The mode is only applied when the file is created, so a backup restored at 0644 would
		// otherwise stay that way for ever, readable by every account on the machine.
		if (st.mode & 0o077) fs.chmodSync(file, 0o600);
		const found = fs.readFileSync(file, "utf8").trim();
		if (rotated && /^[A-Za-z0-9_-]{8,}$/.test(found)) return found;
	} catch (err: any) {
		if (err?.code !== "ENOENT") {
			// Anything other than "not there yet" is a thing to say out loud rather than paper over
			// by writing a new token: it means the path is not what this expects it to be.
			fail(`pi-loops web: ${errorText(err)}`);
		}
	}
	const made = randomBytes(16).toString("hex");
	fs.writeFileSync(file, `${made}\n`, { mode: 0o600, flag: "w" });
	fs.chmodSync(file, 0o600);
	if (!rotated) {
		// `wx`: a marker that is not there yet is created, never followed. A dangling symlink in its
		// place is someone else choosing where this writes, as with the token file above.
		try {
			fs.writeFileSync(marker, "", { mode: 0o600, flag: "wx" });
		} catch (err: any) {
			fail(`pi-loops web: could not write ${marker}: ${errorText(err)}`);
		}
	}
	return made;
}


/** How much of what a terminal added the page reads to tell whether it holds a message. */
const ADDED_READ_MAX_BYTES = 256 * 1024;

/** A run card in a `/history` answer (docs/loops.md "Run cards"): a `pi-loops:view` entry, where it stands among the messages. */
export interface HistoryCard {
	role: "pi-loops:view";
	/** The entry's id: the page draws an entry once, whether it came in the transcript or as it landed. */
	id?: string;
	title: string;
	lines: string[];
}

/** The most text of one view the page is given: a terminal's `/cron trace` can be long. */
const VIEW_TEXT_MAX_CHARS = 4000;

/**
 * A `pi-loops:view` entry as the page is given it: redacted as `/inbox/run` redacts a transcript,
 * and its title and lines together at most `VIEW_TEXT_MAX_CHARS`. A terminal's views print run
 * errors, summaries and loop state as they are.
 */
function viewCard(id: unknown, data: { title?: unknown; lines?: unknown } | undefined): HistoryCard {
	const lines = Array.isArray(data?.lines) ? data.lines.filter((l): l is string => typeof l === "string") : [];
	const text = redact([typeof data?.title === "string" ? data.title : "", ...lines].join("\n"));
	const [title = "", ...rest] = fitChars(text, VIEW_TEXT_MAX_CHARS).split("\n");
	return { role: VIEW_ENTRY, ...(typeof id === "string" ? { id } : {}), title, lines: rest };
}

/**
 * A conversation's messages with its `pi-loops:view` entries put back among them: pi's context has
 * no place for a custom entry, and the page draws a run card where it was written. `entries` are the
 * session's, `leafId` its branch; `messages` are what the page's pi answers (they can run ahead of
 * its entries mid-turn), and pi's own projection of the entries when none are given.
 */
export function historyWithCards(entries: readonly unknown[], leafId?: string | null, messages?: readonly unknown[]): unknown[] {
	const projected = buildSessionProjection(entries.filter((e): e is SessionEntry => !!e && typeof e === "object" && (e as { type?: unknown }).type !== "session"), leafId ?? undefined).entries;
	const cards: Array<{ at: number; card: HistoryCard }> = [];
	let count = 0;
	for (const { sourceEntry, messages: own } of projected) {
		count += own.length;
		if (sourceEntry.type !== "custom" || sourceEntry.customType !== VIEW_ENTRY) continue;
		cards.push({ at: count, card: viewCard(sourceEntry.id, sourceEntry.data as { title?: unknown; lines?: unknown } | undefined) });
	}
	const base = messages ?? projected.flatMap((p) => p.messages);
	if (!cards.length) return [...base];
	const out: unknown[] = [];
	let next = 0;
	base.forEach((m, i) => {
		for (; next < cards.length && cards[next].at <= i; next++) out.push(cards[next].card);
		out.push(m);
	});
	for (; next < cards.length; next++) out.push(cards[next].card);
	return out;
}
/** The custom entry type pi-loops writes its views and run cards as (src/pi-loops.ts). */
const VIEW_ENTRY = "pi-loops:view";

/**
 * A conversation a terminal holds, as the page shows it: read from its file with pi's own parse,
 * migration and projection functions, so the page's pi is never switched to it (a switch while the
 * page asks for messages answered from either session, and changed the epoch under the page).
 * Read only: pi's `SessionManager.open` would rewrite an old file on migration. The mark is the
 * open file's size and mtime, and only that many bytes are read, so a write during the read is read
 * the next time. A file over `HELD_READ_MAX_BYTES` is not read here: the read would hold up every page.
 */
export function readHeldConversation(file: string, fstatSync: typeof fs.fstatSync = fs.fstatSync): { messages: unknown[]; mark: { size: number; mtimeMs: number } } | undefined {
	try {
		const fd = fs.openSync(file, "r");
		try {
			const st = fstatSync(fd);
			if (!st || st.size > HELD_READ_MAX_BYTES) return undefined;
			const buf = Buffer.alloc(st.size);
			const got = fs.readSync(fd, buf, 0, st.size, 0);
			const entries = parseSessionEntries(buf.toString("utf8", 0, got));
			migrateSessionEntries(entries);
			return { messages: historyWithCards(entries), mark: { size: st.size, mtimeMs: st.mtimeMs } };
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return undefined; // gone or unreadable: the page's pi answers as before
	}
}

/** Whether the bytes of `file` from `from` to `to` hold an entry a person reads: a message, a result put in it, a compaction. The first and the last `ADDED_READ_MAX_BYTES` are read; more than both is taken to hold one. */
export function addedMessage(file: string, from: number, to: number): boolean {
	if (to < from) return true; // the file was rewritten: read it all again
	if (to - from > 2 * ADDED_READ_MAX_BYTES) return true; // a short message between two large entries is in neither window
	try {
		const fd = fs.openSync(file, "r");
		try {
			// The start and the end of what was added: a message's own line can be longer than the window
			// (a large tool result), and its type is at its start.
			const read = (at: number, len: number) => {
				const buf = Buffer.alloc(len);
				return buf.toString("utf8", 0, fs.readSync(fd, buf, 0, len, at));
			};
			const len = Math.min(to - from, ADDED_READ_MAX_BYTES);
			const said = /"type":"(message|custom_message|compaction|branch_summary)"/;
			return said.test(read(from, len)) || (to - from > len && said.test(read(to - len, len)));
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return false; // gone: nothing to read again
	}
}


/**
 * The commands the page runs itself, rather than sending to the model as text.
 *
 * These are the ones you reach for between turns rather than during them — the context is full, or
 * the job is finished and the next one should not inherit it. Typing the command is the way that
 * habit is expressed, so they are completed like any other command and answered by the page; the
 * buttons in the header are the same three actions for anyone who did not grow the habit.
 */
const PAGE_COMMANDS = [
	{ name: "clear", description: "start a new session — this one stays on disk, /resume brings it back" },
	{ name: "new", description: "start a new session — this one stays on disk, /resume brings it back" },
	{ name: "resume", description: "go back to an earlier session in this project" },
	{ name: "sessions", description: "list this project's sessions: id, when, what was first said" },
	{ name: "session", description: "export [path] | import <path> — the .pisession archive commands" },
	{ name: "compact", description: "compact the context; anything after it steers the summary" },
];

/** Commands this front end answers some other way, so typing one is not sent to the model as text. */
const UI_COMMANDS: Record<string, string> = {
	model: "use the model picker in the header",
	thinking: "use the thinking picker in the header",
	abort: "use the stop button",
	cost: "shown in the header, next to the buttons",
	find: "use the find button",
	history: "press ↑ in the composer",
	undo: "use the undo button",
	save: "use the save button",
	export: "use the save button",
	"session-share": "use the share button",
	quit: "close the tab; pi keeps running until you stop this process",
	login: "log in once from a terminal (`pi`), then restart this front end — oauth has no rpc command",
};

/**
 * The commands pi-loops itself registers, in the spelling src/pi-loops.ts gives pi.registerCommand
 * (test/command-names.test.ts holds this list to that one). When the extension is not loaded in
 * the session these are missing for its own reason, and the built-in answer below names the wrong
 * cause: `/recipe` was never one of pi's terminal commands.
 */
export const PI_LOOPS_COMMANDS = ["cron", "crontab", "loop", "goal", "inbox", "triggers", "pi-loops", "recipe", "session-share", "session-export", "session-import", "new-trigger"];

/**
 * pi's *built-in* slash commands do not exist in rpc mode — `get_commands` returns only extension
 * commands and skills, and anything else is delivered to the model as literal text. Sending
 * `/help` and getting a paragraph of prose back is worse than being told it is not here.
 */
export function commandRefusal(text: string, child: PageChild) {
	const trimmed = text.trim();
	if (!trimmed.startsWith("/")) return undefined;
	// Lowercased, as the page lowercases it before deciding which commands it runs itself. Without
	// this a stale tab sending `/CLEAR` was told it is not a command at all, rather than told to
	// reload — the one thing that would have fixed it.
	const name = trimmed.slice(1).split(/\s/)[0].toLowerCase();
	if (!name) return undefined;
	if (child.catalog.commandList.some((c) => c.name.toLowerCase() === name)) return undefined;
	// A page old enough not to know these sends them here. Say which half is out of date, rather
	// than "not a command" about something this server does implement.
	if (PAGE_COMMANDS.some((c) => c.name === name)) {
		return { success: false, error: `/${name} is run by the page — reload this tab to get the version that does it` };
	}
	if (child.catalog.piLoopsLoaded === false && PI_LOOPS_COMMANDS.includes(name)) {
		return { success: false, error: `/${name} — ${NO_PI_LOOPS}` };
	}
	const hint = UI_COMMANDS[name];
	return {
		success: false,
		error: hint ? `/${name} — ${hint}` : `/${name} is not a command in this session (pi's terminal commands are not available over rpc)`,
	};
}

/**
 * Expand `@path` the way the terminal does before submitting. In rpc mode nothing expands it —
 * verified: the mention arrives at the model as the literal five characters — so the front end
 * that offers the completion has to be the one that honours it.
 */
function expandMentions(text: string, cwd: string) {
	const seen = new Set();
	const blocks = [];
	for (const m of text.matchAll(/(^|\s)@([^\s]+)/g)) {
		const rel = m[2].replace(/[.,;:)\]]+$/, "");
		if (seen.has(rel)) continue;
		seen.add(rel);
		const file = path.resolve(cwd, rel);
		// A mention must not read outside the project, and a huge file is a mistake, not a mention.
		if (!isInsideDir(cwd, file)) continue;
		let stat;
		try {
			stat = fs.statSync(file);
		} catch {
			continue;
		}
		if (!stat.isFile() || stat.size > 256 * 1024) continue;
		let content;
		try {
			content = fs.readFileSync(file, "utf8");
		} catch {
			continue;
		}
		if (content.includes("\u0000")) continue; // binary: the path alone is more use than bytes
		blocks.push(`\n\n<file path="${rel}">\n${content}\n</file>`);
	}
	return text + blocks.join("");
}


/**
 * A person row is signed by the child it is rung to, not by this process: a row is sent only while
 * its producer lives (docs/design.md decision 23), and this process outlives every child. Signed by
 * the child, a row whose pi died unsent is offered by the next page instead of run by it.
 */
const createdBy = (child: PageChild, version: string) => ({ pid: child.pid, instance: child.instance, procStart: child.procStart, version });
const mine = (row: any, child: PageChild) => row.created_by.pid === child.pid && row.created_by.instance === child.instance;

/** The person rows `child` signed that no holder has taken yet: while there are any, it is not idle. */
export function unsentPersonRows(requests: RequestStore, child: PageChild): number {
	if (!child.sessionId) return 0;
	try {
		return requests.list(child.sessionId).filter((row) => row.kind === "input" && row.source === "person" && row.handed_at === undefined && mine(row, child)).length;
	} catch {
		return 0; // an id the store refuses has no rows
	}
}
/** An id the page sends back (a row's UUID, a job's id, a pi-loops id): letters, digits, `_` and `-`, at most 80. Checked before it is compared or reaches a file. */
const PAGE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const TEXT_PREVIEW = 200;

/**
 * The doorbell: `/pi-loops ring` typed into the pi behind this page, which drains the session's
 * requests at once. With a row's id and fingerprint, the extension first records that row as this
 * page's, which is how a chat message runs as the person's own turn and not capped: this stdin is a
 * channel no model tool can write to. pi answers once the command has run.
 */
export function ring(child: PageChild, id?: string, fingerprint?: string): Promise<any> {
	// With no extension to answer it, the bell would be a prompt for the model.
	if (child.catalog.piLoopsLoaded === false) return Promise.resolve({ success: false, error: NO_PI_LOOPS });
	const message = id === undefined ? "/pi-loops ring" : `/pi-loops ring ${id} ${fingerprint}`;
	return child.rpc({ type: "prompt", message }, 15_000).then((r) => {
		if (!r?.success) child.log(`pi-loops web: ring: ${r?.error ?? "no answer"}`);
		return r;
	});
}

/**
 * How long a message of this page may wait untaken, with pi idle, before the page says so and offers
 * to send it over rpc instead. Past the ten-second grace a refused hand-over is judged by, plus the
 * follow-up ring's half second, so a send pi refused comes back as "not sent" first and never as
 * both; short of the thirty-second tick a viewer retries its lease on, so a dead chat is not looked
 * at for half a minute.
 */
const UNTAKEN_MS = 15_000;

/** How often a page's pi that stands aside tries to read its conversation again (`catchUp`). */
const CATCH_UP_EVERY_MS = 30_000;

/**
 * What the queue row of a message of this page says once it has waited `UNTAKEN_MS` with this page's
 * pi idle and nobody has handed it over; undefined otherwise. `line` is the whole label, `button`
 * the offer to send it over rpc instead, when there is one: none when this page's own pi stands
 * aside, since anything written then branches the conversation off an old entry, and /resume is the
 * way out. A holder that delivers may be in a turn this page cannot see, so it is not called "not
 * answering"; answering here forks the conversation under it, which the button says, so a terminal
 * suspended with Ctrl-Z still leaves a way out, chosen knowingly.
 */
function untaken(row: any, holder: any, now: number, idle: boolean, child: PageChild) {
	if (row.source !== "person" || !mine(row, child) || row.handed_at !== undefined || !idle) return undefined;
	if (now - Date.parse(row.created_at) < UNTAKEN_MS) return undefined;
	const pid = holder?.pid ?? child.pid;
	const notTaken = (why: string) => `not taken (${why})`;
	const sendHere = "send it here instead";
	if (!holder) return { pid, line: notTaken("nobody holds this conversation"), button: sendHere };
	if (holder.mine && holder.aside) return { pid, line: notTaken("this page's pi shows an older copy of this conversation and reads it again once it is idle") };
	if (holder.aside) return { pid, line: notTaken("shows an older copy of this conversation"), button: sendHere };
	if (!holder.delivers) return { pid, line: notTaken("a non-interactive pi"), button: sendHere };
	if (holder.mine) return { pid, line: notTaken("this page's pi did not take it"), button: sendHere };
	return { pid, line: "another pi holds this conversation and has not taken it yet (it may be busy)", button: "answer here instead (a branch the other pi will not see)" };
}


/**
 * The conversation a Loops panel is read for: its plain jobs run here or aside, and its runtime says
 * why things pause.
 */
interface ConversationFacts {
	sessionId?: string;
	sessionFile?: string;
	pid?: number;
	runtimePaused?: string;
}

/** What `checkRequest` judges, read off one request by `requestFacts`. */
export interface RequestFacts {
	method: string;
	path: string;
	host?: string;
	origin?: string;
	secFetchSite?: string;
	secFetchMode?: string;
	secFetchDest?: string;
	/** The socket's peer address, for the tailnet rule. */
	remote?: string;
	queryToken?: string;
	headerToken?: string;
	/** The value of the `pi_web_device` cookie, not the whole Cookie header. It is never a credential here. */
	device?: string;
	/** Whether the browser still sends 0.22.8's `pi_web_token` cookie, which holds the live token. */
	legacyCookie?: boolean;
}

export interface CheckOptions {
	token: string;
	/** Names you put in front of this yourself: a reverse proxy, a hostname on your own network. */
	allowHosts: readonly string[];
	/** Bound to loopback, so a bare IP in Host is not a name anyone was meant to use. */
	loopback: boolean;
}

export type Verdict = { ok: true; via: "query" | "header" } | { status: 401 | 403; why: string };

/** A Host that is an address rather than a name: nothing to re-resolve, so nothing to rebind. */
const IP_LITERAL = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9A-Fa-f:.]+\])$/;
/**
 * Where the connection actually came from, for the tailnet case. `tailscale serve` proxies to
 * loopback, so a genuine one arrives on a local socket; a direct connection to the tailnet address
 * arrives from 100.64/10, which is the range Tailscale hands out. A `.ts.net` Host from anywhere
 * else is a name pointed at this machine by someone, which is the thing the check is for.
 */
function fromTailnet(remote: string | undefined) {
	const from = String(remote ?? "").replace(/^::ffff:/, "");
	if (from === "127.0.0.1" || from === "::1") return true;
	const octets = from.split(".").map(Number);
	return octets.length === 4 && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

/**
 * Whether this request may be answered at all, judged by the name it arrived under.
 *
 * Without a Host check, a page on any site could point a hostname of its own at 127.0.0.1 and talk
 * to this server from the browser; the token is what actually stops that, and this is the second
 * lock. It is *not* "only this machine": loopback always passes, and so do a bare address on the
 * network this was deliberately bound to, a `.ts.net` name arriving from a tailnet, and every name
 * given to `--allow-host` — which is a promise the person who started this made about what sits in
 * front of it, not a resolution anything here could check.
 */
function hostAllowed(req: RequestFacts, opts: CheckOptions) {
	const host = String(req.host ?? "").replace(/:\d+$/, "");
	if (host === "127.0.0.1" || host === "localhost" || host === "[::1]") return true;
	// Bound to the network on purpose: the phone reaches this by IP, so a bare IP address has to be
	// allowed. An address cannot be rebound — there is no name to re-resolve — which is the whole
	// reason the rule is shaped this way.
	if (!opts.loopback && IP_LITERAL.test(host)) return true;
	// Tailscale's MagicDNS names. `tailscale serve` is the good way to reach this from a phone: it
	// terminates TLS on the tailnet and proxies to loopback here, so the request arrives looking
	// local but carrying the tailnet name as its Host. That zone belongs to Tailscale and its names
	// resolve to tailnet devices, so it is not a name an attacker can point at this machine.
	if (host.endsWith(".ts.net") && fromTailnet(req.remote)) return true;
	return opts.allowHosts.some((h) => h.trim() !== "" && h.trim().toLowerCase() === host.toLowerCase());
}

/** The host an Origin names, or undefined for one that is not a URL. */
function originHost(origin: string) {
	try {
		return new URL(origin).host;
	} catch {
		return undefined; // an Origin that is not a URL is not one this server put there
	}
}

/**
 * The browser says who started the request, and it is not something a page can lie about. Absent
 * from curl and from older browsers, so its absence cannot be treated as a failure.
 */
function crossSite(req: RequestFacts) {
	// Asked before Origin. The waiting page sends `referrer-policy: no-referrer`, so Chrome sends its
	// Stop it post with Origin "null"; the same request says same-origin here. A sandboxed preview is
	// an opaque origin, which a browser never calls same-origin, so this does not let it back in.
	if (req.secFetchSite === "same-origin") return false;
	// "same-site" is not the same as "same origin": a cookie's SameSite is scoped to the site, and a
	// site ignores the port — http://localhost:5173, which is any Vite dev server on this machine,
	// is the same site as this one and its pages are handed our cookies. Those are the pages most
	// likely to exist and to be attacked, so same-site is a no, not a yes.
	if (req.secFetchSite === "cross-site" || req.secFetchSite === "same-site") return true;
	// A browser that does not send that header still sends Origin on anything that could do harm.
	// "null" is what an opaque origin sends — a sandboxed document, which is exactly what the file
	// previews are served as. Treating it as same-site would let one of them back in on a browser
	// that sends no Sec-Fetch-Site.
	if (req.origin === "null") return true;
	if (req.origin === undefined) return false;
	return originHost(req.origin) !== req.host;
}

/**
 * Whether a request is the browser opening this address as its page: a link followed or an address
 * typed, not a frame, a fetch or an image. The launch file is a `file:` page, which a browser calls
 * another site, so its hand-off arrives as a cross-site navigation. Only the open key may come in
 * that way: it is 16 random bytes that no other site can know, and a frame on another site is
 * `iframe`, not `document`. The six-digit code is guessable and stays behind the cross-site lock.
 */
export function topLevelNavigation(req: RequestFacts): boolean {
	return req.method === "GET" && req.secFetchMode === "navigate" && req.secFetchDest === "document";
}

/** The Host and cross-site locks alone: what the door, the manifest and the icon answer to. */
function placeRefused(req: RequestFacts, opts: CheckOptions): { status: 403; why: string } | undefined {
	if (!hostAllowed(req, opts)) return { status: 403, why: "forbidden host" };
	if (crossSite(req)) return { status: 403, why: "cross-site request refused" };
	return undefined;
}

/** The page's token, compared in constant time (`sameSecret`). */
function sameToken(given: string | undefined, token: string) {
	return given !== undefined && sameSecret(given, token);
}

/**
 * Whether a request may reach a route, and if not, the status and the reason.
 *
 * Host and cross-site first, then the token: none at all is 401, a wrong one 403. It arrives in the
 * `x-pi-web-token` header, which no other site can set without a preflight this server never
 * answers, or on a GET in `?token=`. A POST never takes it from its URL, where a proxy log or a
 * Referer would keep it. No cookie is a credential: a cookie goes to every port on this host.
 */
export function checkRequest(req: RequestFacts, opts: CheckOptions): Verdict {
	const refused = placeRefused(req, opts);
	if (refused) return refused;
	if (req.method === "POST" && req.queryToken !== undefined) return { status: 403, why: "token in the query string is refused on POST" };
	if (req.queryToken === undefined && req.headerToken === undefined) return { status: 401, why: "no token" };
	const via = sameToken(req.queryToken, opts.token) ? "query" : sameToken(req.headerToken, opts.token) ? "header" : undefined;
	if (!via) return { status: 403, why: "bad token" };
	return { ok: true, via };
}

/** The cookie 0.22.8 kept the token in, and the header that makes a browser forget it (it was host-only, `Path=/`). */
const LEGACY_TOKEN_COOKIE = "pi_web_token";
const LEGACY_TOKEN_CLEAR = `${LEGACY_TOKEN_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`;

/**
 * The one place a request's headers are read for `checkRequest`. The device cookie is the one a
 * browser was given on its first visit (src/page-devices.ts); `SameSite=Strict` keeps a browser from
 * attaching it to anything another site initiated, and it opens nothing by itself in any case.
 */
function requestFacts(req: http.IncomingMessage, url: URL): RequestFacts {
	const one = (v: string | string[] | undefined) => (typeof v === "string" ? v : undefined);
	let device: string | undefined;
	let legacyCookie = false;
	for (const part of String(req.headers.cookie ?? "").split(";")) {
		const cut = part.indexOf("=");
		const name = cut > 0 ? part.slice(0, cut).trim() : "";
		if (name === DEVICE_COOKIE && device === undefined) device = part.slice(cut + 1).trim();
		if (name === LEGACY_TOKEN_COOKIE) legacyCookie = true;
	}
	return {
		method: req.method ?? "GET",
		path: url.pathname,
		host: one(req.headers.host),
		origin: one(req.headers.origin),
		secFetchSite: one(req.headers["sec-fetch-site"]),
		secFetchMode: one(req.headers["sec-fetch-mode"]),
		secFetchDest: one(req.headers["sec-fetch-dest"]),
		remote: req.socket?.remoteAddress,
		queryToken: url.searchParams.get("token") ?? undefined,
		headerToken: one(req.headers["x-pi-web-token"]),
		device,
		legacyCookie,
	};
}

const PAIR_MAX_TRIES = 20;
/** Long enough to find your phone and point it at the screen; not long enough to forget about. */
const PAIR_TTL_MS = 10 * 60 * 1000;

/** A request's JSON body. Images arrive here as base64, so the default cap is generous — but it is a cap; a route that takes a few fields passes its own. */
async function body(req: http.IncomingMessage, max = 32 * 1024 * 1024): Promise<any> {
	const chunks = [];
	let size = 0;
	for await (const c of req) {
		size += c.length;
		if (size > max) throw Object.assign(new Error("request too large"), { status: 413 });
		chunks.push(c);
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

/** The most an inbox action's body may carry: an id and a reason of at most 500 characters fit many times over. */
const INBOX_BODY_MAX = 4096;
/** `POST /inbox/seen`: a project and a time, nothing else. */
const SEEN_BODY_MAX = 512;
/** How far ahead of this clock a page's `at` may be: its asOf came from this clock. */
const SEEN_AHEAD_MS = 5000;
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/;
/** The most a loop row's Stop or suggestion answer may carry: two ids and a word. */
const LOOPS_BODY_MAX = 1024;
/** A suggestion's key (src/job-tune.ts): kind, job id and the schedule's text. */
const TUNE_KEY_MAX = 300;
/** The cards one `GET /inbox` answers with; past it, `more` counts the rest. */
const INBOX_CARDS_MAX = 50;

const json = (res: http.ServerResponse, data: unknown, code = 200) => {
	// Some of these carry a session, a transcript, or a live pairing code; none are worth caching.
	res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
	res.end(JSON.stringify(data));
};

/** Slash commands at the start of the line, and `@`-paths anywhere. */
function complete(text: any, cwd: string, child: PageChild) {
	const trimmed = text ?? "";
	if (trimmed.startsWith("/") && !trimmed.includes(" ")) {
		const q = trimmed.slice(1).toLowerCase();
		// The page's own first, and only once: an extension is free to register a command of one of
		// these names, but the page intercepts the line before it is sent, so that is the one that
		// would run and offering both would be offering a choice that does not exist.
		return [...PAGE_COMMANDS, ...child.catalog.commandList.filter((c) => !PAGE_COMMANDS.some((p) => p.name === c.name))]
			.filter((c) => c.name.toLowerCase().startsWith(q))
			.slice(0, 20)
			.map((c) => ({ value: `/${c.name}`, hint: c.description ?? "" }));
	}
	const at = trimmed.lastIndexOf("@");
	if (at === -1) return [];
	const partial = trimmed.slice(at + 1);
	if (/\s/.test(partial)) return [];
	const dir = path.resolve(cwd, partial.endsWith("/") ? partial : path.dirname(partial));
	// Completion must not become a file browser for the whole disk.
	if (!isInsideDir(cwd, dir)) return [];
	const leaf = partial.endsWith("/") ? "" : path.basename(partial);
	let entries;
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	return entries
		.filter((e) => !e.name.startsWith(".") && e.name.toLowerCase().startsWith(leaf.toLowerCase()))
		.slice(0, 20)
		.map((e) => {
			const rel = path.relative(cwd, path.join(dir, e.name));
			return { value: `@${rel}${e.isDirectory() ? "/" : ""}`, hint: e.isDirectory() ? "dir" : "file", replaceFrom: at };
		});
}

/**
 * Commands with a route of their own, which `/rpc` therefore refuses.
 *
 * `/rpc` passes a body straight to pi, which is what makes it useful — anything in the protocol this
 * front end has not grown a button for is reachable. It also made every guard on every route
 * optional: `{"type":"switch_session"}` posted here skipped the mid-turn refusal, the same-session
 * check, the "one of this project's sessions" allowlist, and the epoch, backlog and pending-dialog
 * reset a swap owes the attached browsers. A route that exists is the route that runs.
 */
const OWN_ROUTES = new Set(["switch_session", "extension_ui_response", "prompt", "steer", "follow_up", "compact", "fork", "abort", "cycle_model", "cycle_thinking_level"]);

/**
 * And the two commands no route here should offer at all. Both replace the session the attached
 * browsers are watching: no new `EPOCH` is minted, the backlog and pending dialogs of the old
 * session are never cleared, the model catalog is never refreshed, and every page goes on rendering
 * a session that is no longer the one pi is in — with no way to notice. Opening a fresh session is
 * `/switch_session`-shaped work, and that route already exists.
 */
const NO_ROUTE_AT_ALL = new Set(["new_session", "clone"]);


/**
 * The addresses another device on your networks could actually use.
 *
 * `internal` in Node means loopback and nothing else, so the raw list also contains every virtual
 * bridge this machine happens to run — docker0, libvirt, VirtualBox. Those are addresses that
 * belong to something else on the phone's network, and sending a live pairing code to one hands a
 * secret to a stranger. Named ones are dropped; the rest are ordered by how likely they are to be
 * the one that works, tailnet first.
 *
 * Each comes back as the whole address to open and the interface it belongs to — `{ url, via }`,
 * the shape the page and the pairing dialog both already used, under the names they used. Handing
 * back a bare address and an interface name left two call sites assembling the same URL and calling
 * the same field two different things.
 */
const VIRTUAL = /^(docker|virbr|br-|veth|vmnet|vboxnet|lxcbr|podman|cni|flannel|kube)/i;

/** One interface's address as a row, or undefined when it is not one a browser elsewhere can use. */
function lanRow(ni: os.NetworkInterfaceInfo, port: number, via: string): { url: string; via: string; rank: number } | undefined {
	if (ni.family !== "IPv4" || ni.internal) return undefined;
	const [a, b] = ni.address.split(".").map(Number);
	// 100.64/10 is the range Tailscale hands out: if there is one, it is the answer.
	const rank = a === 100 && b >= 64 && b <= 127 ? 0 : a === 192 && b === 168 ? 1 : a === 10 ? 2 : 3;
	return { url: `http://${ni.address}:${port}/`, via, rank };
}

export function lanAddresses(port: number) {
	const out = [];
	for (const [name, list] of Object.entries(os.networkInterfaces())) {
		if (VIRTUAL.test(name)) continue;
		for (const ni of list ?? []) {
			const row = lanRow(ni, port, name);
			if (row) out.push(row);
		}
	}
	return out.sort((x, y) => x.rank - y.rank).map(({ url, via }) => ({ url, via }));
}

/**
 * Where a preview may read from.
 *
 * The session's own directory first — that is where the work is. But an agent asked to make
 * something for a person puts it where a person keeps things, which is usually the home directory,
 * and refusing to show you your own `~/Downloads/report.html` because the session started in
 * `~/code` is a rule serving nobody. The home directory is therefore also a root, minus every dot
 * segment and minus the directory holding the token. Nothing here is a capability the session did
 * not already have: it can read those files, and print them.
 */
function previewRoot(file: string, child: PageChild) {
	if (isInsideDir(child.sessionCwd, file)) return child.sessionCwd;
	const home = os.homedir();
	// A container with HOME=/ would make the whole disk a preview root, which is not a home
	// directory in any sense this rule means.
	if (home && home !== "/" && isInsideDir(home, file)) return home;
	return undefined;
}

/** What is worth *looking* at, as opposed to reading: the list that applies outside the project. */
const VISUAL_TYPES = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".svg", ".pdf", ".html", ".htm"]);

/** What a preview will serve, and nothing else: an extension not on this list is not previewed. */
const PREVIEW_TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".avif": "image/avif",
	".svg": "image/svg+xml",
	".pdf": "application/pdf",
	".html": "text/html; charset=utf-8",
	".htm": "text/html; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".md": "text/plain; charset=utf-8",
	".csv": "text/plain; charset=utf-8",
	".json": "application/json; charset=utf-8",
};
const PREVIEW_MAX_BYTES = 25 * 1024 * 1024;
/** Eight, because a preview is a tab you have open right now, and nobody has more of those than that. */
const PREVIEW_KEEP = 8;
/** Half an hour: long enough that a tab left open over lunch still reloads, short enough to forget. */
const PREVIEW_TTL_MS = 30 * 60_000;


export type SessionHolderView =
	| { kind: "terminal"; pid: number; mode?: string; since: string; pushServers: string[] }
	| { kind: "page"; pid: number; since: string }
	| { kind: "host"; busy?: string; since: string }
	| { kind: "nobody" };

export interface SessionRow {
	sessionId: string;
	/** The conversation's name or first message, when its file says. */
	title?: string;
	cwd?: string;
	file?: string;
	holder: SessionHolderView;
	plainJobs: number;
	rules: number;
	mailbox: number;
}

/** A loop as the Background view lists it: every project's, with its next and newest run. */
export interface LoopRow {
	id: string;
	/** Its name, else the start of its id (src/job-lines.ts loopLabel). */
	label: string;
	cwd: string;
	/** The words the Loops pane uses (src/schedule.ts scheduleWords). */
	schedule: string;
	enabled: boolean;
	/** A watch that waits for the person's yes: not a paused loop (design 2.5). */
	proposed: boolean;
	next?: string;
	last?: RecentRun;
}

/** A rule as the Background view lists it: every project's, redacted where the row is built. */
export interface RuleRow {
	id: string;
	/** What it watches for and what it runs, already redacted (src/redact.ts). */
	condition: string;
	action: string;
	cwd: string;
	enabled: boolean;
	/** A rule that waits for the person's yes. */
	proposed: boolean;
	fireOnce: boolean;
	/** When a fire-once rule fired and spent itself. */
	firedAt?: string;
}

export interface HostStatus {
	snapshot: HostSnapshot;
	managed: HostServiceRecord["managed"];
	sessions: SessionRow[];
	loops: LoopRow[];
	rules: RuleRow[];
	sinceYouLooked: ProjectSince[];
}

export interface SessionRowsInput {
	leases: readonly SessionLease[];
	plainJobSessions: readonly string[];
	ruleSessions: readonly string[];
	mailbox: ReadonlyMap<string, number>;
	alive: (holder: LeaseHolder) => boolean;
	/** A session file's title (src/session-head.ts sessionTitle). */
	title: (sessionFile: string) => string | undefined;
	/** A job's name, when it has one. */
	jobName: (jobId: string) => string | undefined;
}

/** Where a session is open as the rows draw it. The host's busy is named the way the page's waiting
 * line names it: a job's id is 32 characters no person typed. */
function holderView(holder: LeaseHolder | null | undefined, input: SessionRowsInput): SessionHolderView {
	if (!holder || !input.alive(holder)) return { kind: "nobody" };
	const kind = holderKind(holder);
	if (kind === "page") return { kind: "page", pid: holder.pid, since: holder.acquiredAt };
	if (kind === "terminal") return { kind: "terminal", pid: holder.pid, ...(holder.mode ? { mode: holder.mode } : {}), since: holder.acquiredAt, pushServers: holder.pushServers };
	return { kind: "host", ...(holder.busy ? { busy: (holder.busy.jobId && input.jobName(holder.busy.jobId)) || holder.busy.runId.slice(0, 12) } : {}), since: holder.acquiredAt };
}

/** Combines ownership and automation counts so an idle conversation remains visible. */
export function sessionRows(input: SessionRowsInput): SessionRow[] {
	const leases = new Map(input.leases.map((lease) => [lease.sessionId, lease]));
	const ids = new Set([...leases.keys(), ...input.plainJobSessions, ...input.ruleSessions, ...input.mailbox.keys()]);
	const counts = (sessions: readonly string[]) => {
		const out = new Map<string, number>();
		for (const id of sessions) out.set(id, (out.get(id) ?? 0) + 1);
		return out;
	};
	const jobs = counts(input.plainJobSessions);
	const rules = counts(input.ruleSessions);
	const rank = { terminal: 0, page: 1, host: 2, nobody: 3 };
	return [...ids].map((sessionId): SessionRow => {
		const lease = leases.get(sessionId);
		const view = holderView(lease?.holder, input);
		const title = lease?.sessionFile !== undefined ? input.title(lease.sessionFile) : undefined;
		return {
			sessionId,
			...(title !== undefined ? { title } : {}),
			...(lease?.cwd !== undefined ? { cwd: lease.cwd } : {}),
			...(lease?.sessionFile !== undefined ? { file: lease.sessionFile } : {}),
			holder: view,
			plainJobs: jobs.get(sessionId) ?? 0,
			rules: rules.get(sessionId) ?? 0,
			mailbox: input.mailbox.get(sessionId) ?? 0,
		};
	}).sort((a, b) => rank[a.holder.kind] - rank[b.holder.kind] || a.sessionId.localeCompare(b.sessionId));
}

/**
 * The page's token block (src/web/page.css, between its markers), comments left out: the Background view
 * is drawn in the same palette, both schemes, rather than in a second one of its own.
 */
const TOKENS = (() => {
	const from = PAGE.indexOf("/* tokens: */");
	const to = PAGE.indexOf("/* :tokens */");
	return from >= 0 && to > from ? PAGE.slice(from, to).replace(/\/\*[\s\S]*?\*\//g, "") : "";
})();


/** The page's clock (src/web/page.js, between its markers), writing every `<time>` of the Background view in this browser's format. */
const CLOCK_SCRIPT = (() => {
	const from = PAGE.indexOf("/* clock: */");
	const to = PAGE.indexOf("/* :clock */");
	const clock = from >= 0 && to > from ? PAGE.slice(from + "/* clock: */".length, to).trim() : "const clock = (iso) => iso;";
	return `${clock}\ndocument.addEventListener("DOMContentLoaded", () => { for (const t of document.querySelectorAll("time[datetime]")) t.textContent = clock(t.getAttribute("datetime")); });\n`;
})();

/**
 * Where the person had scrolled, kept across the view's 15-second refresh. A view opened from the
 * page's status bar has a one-load key in its address, so each refresh goes through the page that
 * trades it for a new key: a new navigation, which a browser starts at the top.
 */
const PLACE_SCRIPT = `const PLACE = "pi-loops-background-place";
addEventListener("pagehide", () => { try { sessionStorage.setItem(PLACE, JSON.stringify({ y: scrollY, at: Date.now() })); } catch (e) { /* no storage: the refresh starts at the top */ } });
document.addEventListener("DOMContentLoaded", () => { try { const p = JSON.parse(sessionStorage.getItem(PLACE) || "null"); sessionStorage.removeItem(PLACE); if (p && Date.now() - p.at < 5000) scrollTo(0, p.y); } catch (e) { /* no storage, or a torn value: start at the top */ } });
`;

function escapeHtml(value: unknown): string {
	return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** Where a conversation is open, in the page's words. */
function openIn(holder: SessionHolderView): string {
	switch (holder.kind) {
		case "terminal": return "a terminal";
		case "page": return "this page";
		case "host": return `the background${holder.busy ? `, running ${holder.busy}` : ""}`;
		case "nobody": return "closed";
	}
}

// A rule is not a loop, and a project that watches only by rules has no loops: without this table
// the view answered "what is pi-loops watching for?" with "No loops yet" and an unexplained count
// in the Conversations table. The words are the rail's: once/repeat, proposed/on/disabled. The rows
// are redacted where they are built (host.ts) and again here, as every preview is: redact is
// written idempotent, and a secret is the one thing a second pass cannot make worse.
function rulesSection(rules: readonly RuleRow[], grid: (heads: readonly string[], rows: readonly (readonly string[])[]) => string, project: (cwd: string | undefined) => string, time: (iso: unknown) => string, e: (v: unknown) => string): string {
	// No section at all when no rule exists: an empty table is noise, and most projects have no rules.
	if (!rules.length) return "";
	const rows = rules.map((rule) => [`<td title="${e(plainText(rule.id))}">${e(plainText(fitChars(redact(rule.condition), 80)))}</td>`, `<td>${e(plainText(fitChars(redact(rule.action), 80)))}</td>`, project(rule.cwd), `<td>${rule.proposed ? "proposed" : rule.enabled ? "on" : "disabled"}</td>`, `<td>${rule.fireOnce ? "once" : "repeat"}</td>`, `<td>${rule.firedAt ? time(rule.firedAt) : "—"}</td>`]);
	return `<section><h2>Rules</h2>${grid(["when", "action", "project", "state", "fires", "fired"], rows)}</section>`;
}

function automationQueueSection(snap: HostSnapshot, e: (value: unknown) => string): string {
	if (snap.runQueueUnavailable) return `<section><h2>Automation queue</h2><p>RunQueue unavailable · automation dispatch is paused</p></section>`;
	if (!snap.runQueue) return "";
	const items = snap.runQueue.items.map((item) => {
		const at = Date.parse(item.state === "running" ? item.startedAt ?? item.createdAt : item.createdAt);
		const age = Number.isFinite(at) ? ` · ${item.state === "running" ? "running" : "waiting"} ${e(formatWait(Math.max(0, Date.now() - at)))}` : "";
		const position = item.position ? ` #${e(item.position)}` : "";
		const count = item.collapsedCount ? ` · ${e(item.collapsedCount)} collapsed` : "";
		const label = `${e(item.label)} · ${e(item.kind)}`;
		return `<li>${e(item.state)}${position} ${label}${age} · ${e(item.runId.slice(0, 12))}${count}</li>`;
	}).join("");
	const paused = snap.runQueue.paused ? " · dispatch paused" : "";
	return `<section><h2>Automation queue</h2><p>${e(snap.runQueue.active)} running · ${e(snap.runQueue.queued)} waiting · limit ${e(snap.runQueue.limit)}${paused}</p>${items ? `<ul>${items}</ul>` : ""}</section>`;
}

/** Renders a static page; escaping each displayed status value keeps conversation and model text inert. */
export function renderHostPage(s: HostStatus): string {
	const e = escapeHtml;
	const snap = s.snapshot;
	/** A stamp as the page's clock writes it (CLOCK_SCRIPT); the stamp itself until then. */
	const time = (iso: unknown) => `<time datetime="${e(iso)}">${e(iso)}</time>`;
	// Per project, what ran while nobody looked, in the same window the inbox's New since you last
	// looked line and the session-start line count: the run count with its failures, and the new
	// findings marked, not counted (PRODUCT.md principle 6).
	const sinceLine = (p: ProjectSince) => {
		const parts: string[] = [];
		if (p.runs) parts.push(`${plural(p.runs, "run")}${p.failed ? ` (${p.failed} failed)` : ""}`);
		if (p.findings) parts.push("new findings");
		return parts.join(" · ");
	};
	// No line for a project with no activity, no section when none.
	const since = s.sinceYouLooked.length
		? `<section><h2>Since you last looked</h2><ul>${s.sinceYouLooked.map((p) => `<li title="${e(plainText(p.cwd))}">${e(`${path.basename(p.cwd) || p.cwd}: ${sinceLine(p)}`)}</li>`).join("")}</ul></section>`
		: "";
	// A title and a path are what someone typed or named: drawn as text, as the page's list draws them.
	// The cell names a conversation and a project; the whole id and path are a hover away.
	const project = (cwd: string | undefined) => (cwd === undefined ? "<td>—</td>" : `<td title="${e(plainText(cwd))}">${e(plainText(path.basename(cwd) || cwd))}</td>`);
	// Each cell carries its column's name: a phone stacks the rows and writes the name before the value.
	const grid = (heads: readonly string[], rows: readonly (readonly string[])[]) =>
		`<div class="scroll"><table><thead><tr>${heads.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.map((cells) => `<tr>${cells.map((cell, i) => cell.replace(/^<td/, `<td data-label="${heads[i]}"`)).join("")}</tr>`).join("")}</tbody></table></div>`;
	const table = grid(["conversation", "project", "where", "jobs", "rules", "waiting"], s.sessions.map((row) => [`<td title="${e(plainText(row.sessionId))}">${e(plainText(row.title ?? "") || plainText(conversationLabel(row.sessionId)))}</td>`, project(row.cwd), `<td>${e(openIn(row.holder))}</td>`, `<td>${e(row.plainJobs)}</td>`, `<td>${e(row.rules)}</td>`, `<td>${e(row.mailbox)}</td>`]));
	// How a run ended: the same words in the Loops table and in Recent runs.
	const ended = (item: RecentRun) => `${item.ok ? "ok" : item.stopped ? "stopped" : `<span class="bad">FAIL</span>`} ${time(item.at)}`;
	const endedWhy = (item: RecentRun) => (item.byPerson ? " — stopped by you" : item.error ? ` — ${e(item.error)}` : "");
	const loops = s.loops.length
		? grid(["loop", "project", "schedule", "state", "next run", "last run"], s.loops.map((loop) => [`<td title="${e(plainText(loop.id))}">${e(plainText(loop.label))}</td>`, project(loop.cwd), `<td>${e(loop.schedule)}</td>`, `<td>${loop.proposed ? "proposed" : loop.enabled ? "on" : "paused"}</td>`, `<td>${loop.enabled && loop.next ? time(loop.next) : "—"}</td>`, `<td>${loop.last ? `${ended(loop.last)}${endedWhy(loop.last)}` : "—"}</td>`]))
		: `<p>No loops yet.</p>`;
	const rules = rulesSection(s.rules, grid, project, time, e);
	const running = [...snap.runs.map((run) => `${e(run.label)} since ${time(run.startedAt)}: ${e(run.promptPreview)}`), ...snap.checks.map((check) => `check ${e(check.sourceLabel)}/${e(check.eventLabel)} since ${time(check.startedAt)}: ${e(check.cwd)}`)];
	const due = snap.nextDue ? `next run ${time(snap.nextDue)}` : "";
	// Nothing running is one line with the next run, as `pi-loops status` writes it.
	const runningHtml = running.length ? `<ul>${running.map((line) => `<li>${line}</li>`).join("")}</ul>${due ? `<p>${due}</p>` : ""}` : `<p>nothing running right now${due ? ` · ${due}` : ""}</p>`;
	const failing = snap.failing?.length ? `<section><h2>Failing</h2><ul>${snap.failing.map((item) => `<li>${e(snapshotLoopLabel(item.job))}: ${e(item.error)}</li>`).join("")}</ul></section>` : "";
	const recent = snap.recent?.length ? `<section><h2>Recent runs</h2><ul>${snap.recent.map((item) => `<li>${ended(item)} ${e(snapshotLoopLabel(item.job))}${item.cost ? ` · $${e(Number(item.cost).toFixed(3))}` : ""}${endedWhy(item)}</li>`).join("")}</ul></section>` : "";
	const queue = automationQueueSection(snap, e);
	const mcp = snap.mcp.length ? `<section><h2>MCP</h2><ul>${snap.mcp.map((item) => `<li>${e(item.name)}: ${e(item.state)}${item.lastError ? ` — ${e(item.lastError)}` : ""}</li>`).join("")}</ul></section>` : "";
	const budget = snap.budget ? `<section><h2>Budget</h2><p>$${e(Number(snap.budget.spent).toFixed(2))} of $${e(Number(snap.budget.cap).toFixed(2))} today</p></section>` : "";
	// A newer copy that waits to take over, or that did not start: the line `pi-loops status` prints.
	const handover = snap.handover ? `<p>${e(`${snap.handover.failed ? "! " : ""}${snap.handover.line}`)}</p>` : "";
	// The words `pi-loops status` uses; where each is open is the table's column.
	const waiting = snap.requests?.length ? `<section><h2>Waiting</h2><ul>${requestLines(snap.requests, Date.now(), { where: false }).map((item) => `<li>${e(item.trim())}</li>`).join("")}</ul></section>` : "";
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="15"><title>pi-loops in the background</title><style>
${TOKENS}
body{font:var(--fs-md)/1.5 var(--font-ui);max-width:1100px;margin:0 auto;padding:1rem;background:var(--bg);color:var(--fg);-webkit-font-smoothing:antialiased}h1{font-size:var(--fs-lg);font-weight:650;line-height:1.3}h2{font-size:var(--fs-md);font-weight:650}a{color:var(--brand)}:focus-visible{outline:2px solid var(--brand);outline-offset:2px}.bad{color:var(--bad)}section{margin:1.5rem 0}section>p{font-size:var(--fs-sm)}.scroll{overflow-x:auto;background:var(--panel);border-radius:12px}table{border-collapse:collapse;width:100%;font-size:var(--fs-sm);font-variant-numeric:tabular-nums}th,td{text-align:left;padding:.55rem;border-bottom:1px solid var(--line);vertical-align:top}th{white-space:nowrap;color:var(--dim);font-weight:500;font-size:var(--fs-xs)}tr:last-child td{border-bottom:0}ul{list-style:none;padding:0;font-size:var(--fs-sm);font-variant-numeric:tabular-nums}li{margin:.35rem 0}footer{margin-top:2rem}
@media (max-width:760px){thead{display:none}table,tbody,tr,td{display:block}tr{padding:.35rem 0;border-bottom:1px solid var(--line)}tr:last-child{border-bottom:0}td{border-bottom:0;padding:.2rem .55rem}td::before{content:attr(data-label) ": ";color:var(--dim);font-size:var(--fs-xs)}}
@media (max-width:760px), (pointer:coarse){header a,footer a{display:inline-flex;align-items:center;min-height:44px}}
</style></head><body>
<header><p><a href="/">← back to the page</a></p><h1>pi-loops in the background</h1><p>pi-loops ${e(snap.version ?? "—")} · started ${time(snap.startedAt)}${snap.model ? ` · model ${e(snap.model)}` : ""}</p>${handover}</header>
<section><h2>Loops</h2>${loops}</section>
${rules}<section><h2>Conversations</h2>${table}</section>
${since}
<section><h2>Running</h2>${runningHtml}</section>
${waiting}${queue}${budget}${failing}${recent}${mcp}
<footer><a href="/background.json">background.json</a></footer></body></html>`;
}

/**
 * `page-open` over the socket: the conversation's page, its pi started here when it is not open. A
 * new conversation is known by its pi's answer to `get_state`; until then it has no id to put in a
 * URL, so the answer waits for that, at most 15 seconds. `server` is the page once its bind settles,
 * undefined when it is not served: pi starts at once, and only the answer, which carries the
 * page's address, waits for the bind.
 */
export async function openForLaunch(
	req: Omit<PageOpenRequest, "op">,
	deps: {
		pool: ChildPool;
		server: Promise<PageServer | undefined>;
		notServed: () => string;
		heldTurn: (sessionId: string) => { runId: string; label: string } | undefined;
		lease: (sessionId: string) => Partial<Pick<SessionLease, "sessionFile" | "holder">> | undefined;
	},
): Promise<PageOpened> {
	const opened = await startForLaunch(req, deps);
	const server = await deps.server;
	if (!server) {
		// Nothing can reach a pi started for a page that is not served.
		if ("started" in opened) await deps.pool.stop(opened.sessionId, "the page is not served");
		return { error: deps.notServed() };
	}
	if ("error" in opened) return opened;
	const { sessionId, reused } = opened;
	return {
		url: `${server.url()}c/${encodeURIComponent(sessionId)}/`,
		sessionId,
		...(req.openFile ? server.openFileFor(sessionId) : { openKey: server.openKeyFor(sessionId) }),
		...(req.copyKey ? { copyKey: server.openKeyFor(sessionId, COPY_KEY_MS) } : {}),
		...(reused ? { reused: true as const } : {}),
		...(reused && req.piArgs.length ? { ignoredArgs: req.piArgs } : {}),
	};
}

/** This package's root: what an `-e` that loads pi-loops names. */
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Whether `args` carry `-e <path>`, `--extension <path>` or `--extension=<path>` naming this
 * package: its root, or its entry file `src/extension-entry.ts` (package.json `pi.extensions`). A
 * relative path is read from `base`.
 */
function loadsPiLoops(args: readonly string[], base: string): boolean {
	const ours = [PACKAGE_ROOT, path.join(PACKAGE_ROOT, "src", "extension-entry.ts")].map(realpathish);
	const names = (p: string) => ours.includes(realpathish(path.resolve(base, p)));
	for (let i = 0; i < args.length; i++) {
		if (args[i].startsWith("--extension=")) {
			if (names(args[i].slice("--extension=".length))) return true;
			continue;
		}
		if (args[i] !== "-e" && args[i] !== "--extension") continue;
		if (i + 1 < args.length && names(args[i + 1])) return true;
		i++;
	}
	return false;
}

/** The conversation `page-open` asks for, its pi started when it should be: `started` when this call started one. */
async function startForLaunch(
	req: Omit<PageOpenRequest, "op">,
	deps: Parameters<typeof openForLaunch>[1],
): Promise<{ sessionId: string; reused?: true; started?: true } | { error: string }> {
	const { pool } = deps;
	if (req.sessionId !== undefined) {
		const id = req.sessionId;
		if (pool.has(id)) return { sessionId: id, reused: true };
		// A turn pi-loops runs there, or a pi that keeps stopping: the conversation's page says which. A
		// pi started now would be a second writer, or a fourth crash.
		const lease = deps.lease(id);
		const file = req.sessionFile ?? lease?.sessionFile;
		if (decideOpen({ heldTurn: deps.heldTurn(id), lease, fileMissing: !!file && !fs.existsSync(file), crashes: pool.crashes(id), now: Date.now() }).kind !== "start") {
			// Whatever starts it later, the page after the wait or Start again, starts it as this launch asked.
			pool.recordArgs(id, req.piArgs);
			return { sessionId: id };
		}
		await pool.open({ sessionId: id, sessionFile: req.sessionFile ?? deps.lease(id)?.sessionFile, cwd: req.cwd, piArgs: req.piArgs });
		return { sessionId: id, started: true };
	}
	const fresh = await startConversation(pool, req.cwd, req.piArgs);
	return "error" in fresh ? fresh : { ...fresh, started: true };
}

/**
 * A new conversation in `cwd`, its pi started with `piArgs`: the id pi says it is in, which waits
 * for its answer to `get_state`, at most 15 seconds. What a launch and the page's `+ New` in another
 * project both start. Throws what `ChildPool.open` throws (the cap).
 */
async function startConversation(pool: ChildPool, cwd: string, piArgs: string[]): Promise<{ sessionId: string } | { error: string }> {
	const child = await pool.open({ cwd, piArgs });
	const key = await pool.named(child);
	if (key !== undefined && !key.startsWith("new-")) return { sessionId: key };
	const words = key === undefined ? pool.lastWords(`new-${child.pid}`) : child.recentStderr();
	return { error: `pi did not say which conversation it is in ${key === undefined ? "before it exited" : "within 15 s"}${words ? `: ${words}` : ""}` };
}

/**
 * A loop's or a rule's row for the page, cleaned at the sink: every string in it, at any depth, has
 * each line through `plainLine`, so no field beside a gate (a name, a prompt, an error, a wake note)
 * carries a control, bidi or invisible character, including a field added later. Line breaks stay.
 */
function cleanRow<T>(row: T): T {
	const clean = (v: unknown): unknown =>
		typeof v === "string" ? v.split("\n").map(plainLine).join("\n") : Array.isArray(v) ? v.map(clean) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)])) : v;
	return clean(row) as T;
}

export function startPageServer(opts: PageServerOptions): Promise<PageServer> {
	const LOOPS_DIR = opts.dir;
	const TOKEN = opts.token;
	const VERSION = opts.version;
	const HOST_BIND = opts.bind.host;
	const PORT = opts.bind.port;
	const LOOPBACK = pageOnLoopback(HOST_BIND);

	/**
	 * The run log and the inbox, read for the loop rows' signal once per change of either file: the
	 * snapshot is rebuilt every 8 seconds per open page, and both files grow with every run.
	 */
	let signalCache: { stamp: string; runs: RunRecordLike[]; inbox: InboxEntry[] } | undefined;
	type RunRecordLike = Parameters<typeof loopSignal>[1][number];
	function signalSources(): { runs: RunRecordLike[]; inbox: InboxEntry[] } {
		const st = (file: string) => {
			try {
				const s = fs.statSync(file);
				return `${s.size}:${s.mtimeMs}`;
			} catch {
				return "-"; // not written yet
			}
		};
		const key = `${st(jobStore.runsFile)}|${st(inbox.file)}`;
		if (signalCache?.stamp !== key) {
			let runs: RunRecordLike[] = [];
			let entries: InboxEntry[] = [];
			try {
				runs = jobStore.allRuns();
			} catch (err: any) {
				opts.log(`pi-loops web: runs: ${errorText(err)}`);
			}
			try {
				entries = inbox.list();
			} catch (err: any) {
				opts.log(`pi-loops web: inbox: ${errorText(err)}`);
			}
			signalCache = { stamp: key, runs, inbox: entries };
		}
		return signalCache;
	}

	function signalOf(jobId: string, now: number): LoopSignal {
		const src = signalSources();
		return loopSignal(jobId, src.runs, src.inbox, now - SIGNAL_WINDOW_MS);
	}

	/** The latest run record of a job: its id and whether a person stopped it. */
	function lastEndOf(jobId: unknown): { runId: string; stoppedBy?: "person" } | undefined {
		const runs = signalSources().runs;
		for (let i = runs.length - 1; i >= 0; i--) {
			const r = runs[i];
			if (r.jobId === jobId) return { runId: r.runId, ...(r.stoppedBy === "person" ? { stoppedBy: "person" as const } : {}) };
		}
		return undefined;
	}

	/** A loop row's signal and suggestion; a plain job has neither. */
	function loopWorth(j: any, now: number): { signal?: ReturnType<typeof rowSignal>; suggestion?: { kind: string; key: string; label: string } } {
		if (!j.stateful || typeof j.id !== "string") return {};
		const sig = signalOf(j.id, now);
		const s = suggestTune(j as ListedJob, sig, now);
		return { signal: rowSignal(sig), suggestion: s && { kind: s.kind, key: s.key, label: s.label } };
	}

	/**
	 * What a rule that waits for a path says, and when its next look is: the page writes "next look
	 * 09:22 · " in the browser's local time in front of the line.
	 */
	function ruleWait(r: any): { waitsFor?: string; look?: string; nextLookAt?: string } {
		const w = typeof r?.condition === "string" ? gateOf(r) : undefined;
		if (w?.kind !== "path" || !r.enabled) return {};
		const last = opts.ruleLook?.(r.id);
		const timed = (last?.look ?? "absent") === "absent" && last ? { nextLookAt: stamp(last.nextAt) } : {};
		return { waitsFor: maskSecrets(w.raw), look: lookLine(last?.look, undefined, String), ...timed };
	}

	function automation(cwd: string, conv: ConversationFacts) {
		// The directory is the evidence, not any one file in it: a project with rules and no cron jobs
		// has no jobs.json at all, and reporting "pi-loops not found" there would be a lie.
		if (!fs.existsSync(LOOPS_DIR)) return { installed: false, dir: LOOPS_DIR };
		// A plain job runs only in the session that created it; the id in this session's header says
		// whether that is this one, and the panel says "resume it" rather than promising a time.
		// pi's own word first: before the first message there is no session file to read a header from,
		// and the window's own plain job was marked as another session's.
		const currentSession = conv.sessionId || (conv.sessionFile ? readSessionHead(conv.sessionFile)?.id : undefined);
		/**
		 * This project's jobs, and the count of everything in other projects goes with it, because a
		 * list that silently drops things is worse than a longer list.
		 */
		const inThisProject = (j: any) => sameProject(j.cwd, cwd);
		const allJobs = listed(loopsHere(), currentSession);
		const now = Date.now();
		const hostPid = liveHostService(LOOPS_DIR, { self: true })?.pid; // the page runs inside the background
		const hostUp = hostPid !== undefined;
		// Read on every request, like hostPid: nothing runs a loop, or a closed conversation's plain job,
		// while no background process is up. The reason is the window's (its runtime snapshot); without
		// one yet, the plain fact.
		const paused = hostUp ? undefined : conv.runtimePaused || "pi-loops is not running";
		const view = pageOwnerView(currentSession, conv.pid, paused);
		const owned = (j: any) => ({ stateful: !!j.stateful, sessionId: typeof j.sessionId === "string" ? j.sessionId : undefined });
		// A plain job's turn in a closed conversation: the claim on its row, read once per conversation.
		const queues = new Map<string, Row[]>();
		const heldClaim = (j: any): { id: string; pid: number; started_at: string } | undefined => {
			if (j.stateful || typeof j.sessionId !== "string" || typeof j.id !== "string") return undefined;
			let rows = queues.get(j.sessionId);
			if (!rows) {
				try {
					rows = new RequestStore(LOOPS_DIR).list(j.sessionId);
				} catch {
					rows = []; // an id that is no lane: no queue
				}
				queues.set(j.sessionId, rows);
			}
			// A claim whose process is gone is no run, as /cron says (engine.ts claimAlive).
			const claim = jobClaim(j.id, rows);
			return claim && claimAlive(claim) ? claim.run : undefined;
		};
		/** The run Stop this run names: the whole id, which the page posts back as it is.
		 * Only a run pi-loops in the background holds (a loop's run, a held turn) can be stopped from
		 * here; a plain job's turn in a window is that window's to stop. A held turn is the claim on
		 * the job's row, written by the background process. */
		const runStopOf = (j: any): { runId: string; since: string } | undefined => {
			if (j.status.run && typeof j.status.run.runId === "string" && hostPid !== undefined && j.status.run.pid === hostPid) return { runId: j.status.run.runId, since: j.status.run.startedAt };
			const held = heldClaim(j);
			if (held && hostPid !== undefined && held.pid === hostPid) return { runId: held.id, since: held.started_at };
			return undefined;
		};
		/** The loop's gate (design 6.7): its command, how many looks held it since its output changed and when that was, or why it is failing. */
		const gateRowOf = (j: any): Record<string, unknown> | undefined => {
			if (!j.stateful || !j.status.gate) return undefined;
			return { command: gateShown(j.status.gate.command), looks: j.status.gate.looks, ...(j.status.gate.since ? { since: j.status.gate.since } : {}), ...(j.status.gate.failing !== undefined ? { failing: gateShown(j.status.gate.failing) } : {}) };
		};
		/** What the loop set for itself with wake_me (design 6.6): its next wake, and its quiet while that is ahead. */
		const wakeRowOf = (j: any, now: number): { wake?: unknown; quiet?: unknown } => ({
			wake: j.stateful && j.status.wake ? { at: j.status.wake.at, note: plainLine(maskSecrets(j.status.wake.note)) } : undefined,
			quiet: j.stateful && j.status.quiet && Date.parse(j.status.quiet.until) > now ? { until: j.status.quiet.until, why: plainLine(maskSecrets(j.status.quiet.why)) } : undefined,
		});
		/** Only for a job that is actually going to run, which is the rule `/cron` follows. The time is
		 * computed from the job when the page asks for its state. Where it runs when that is not here,
		 * in the terminal's words (src/job-owner.ts); a disabled one runs nowhere, and the card says it. */
		const nextRowOf = (j: any, now: number): { next?: unknown; asleep?: unknown } => {
			const at = j.enabled && runsSomewhere(owned(j), view) ? listedNextRun(j, now) : undefined;
			return { next: at === undefined ? undefined : stamp(at), asleep: j.enabled ? asleepNote(owned(j), view) : undefined };
		};
		const jobs = allJobs.filter(inThisProject).map((j: any) => cleanRow({
			id: j.id,
			name: j.name,
			label: loopLabel({ id: String(j.id), name: typeof j.name === "string" ? j.name : undefined }),
			// In words for the common cron shapes (src/schedule.ts scheduleWords). A hand-written job may carry no schedule.
			schedule: j.schedule && typeof j.schedule === "object" ? (scheduleWords(j.schedule) ?? "?") : "?",
			stateful: !!j.stateful,
			enabled: !!j.enabled,
			// A proposal is not a disabled job: it waits for a yes (design 2.5).
			proposed: !!j.proposed,
			prompt: maskSecrets(j.prompt),
			runs: j.status.runs,
			lastError: maskSecrets(j.status.error),
			// The streak, only for a loop that counts as failing by the rule `/cron` and the Background view use.
			failing: failingJobs([j])[0]?.status.streak,
			running: !!j.status.run || heldClaim(j) !== undefined,
			run: runStopOf(j),
			requestedRunId: j.requestedRunId,
			// How the loop's latest run ended, which is what the row says once a stop is through.
			lastEnd: lastEndOf(j.id),
			// A loop's worth, and at most one suggestion that never applies itself (src/job-tune.ts).
			...loopWorth(j, now),
			...wakeRowOf(j, now),
			gate: gateRowOf(j),
			// The open body of a card shows these, which the terminal's `/cron` line has and the panel
			// did not; they leave the store as they were written, no reshaping.
			cwd: j.cwd,
			fired: j.status.fired,
			// Due ticks a run was too slow to take. The error line a skip shows is gone with the next
			// run; this count is not, so it is the last evidence a loop is losing cadence.
			collapsed: j.status.collapsed,
			// Set only when it is not this machine's: the panel says so, and nothing else has to guess.
			// What to type to fix it. The terminal's version of this line says `/cron set <n>`, where n
			// is the position in a numbered list — which this panel does not have, so telling someone to
			// use one was telling them to go and find a terminal. A name or a full id resolves anywhere.
			ref: j.name || j.id,
			...nextRowOf(j, now),
		}));
		const allRules = rulesHere();
		const rules = allRules
			.filter(inThisProject)
			.map((r: any) => cleanRow({ id: r.id, condition: maskSecrets(r.condition), action: maskSecrets(r.action), enabled: !!r.enabled, proposed: !!r.proposed, fireOnce: !!r.fireOnce, firedAt: r.firedAt, ...ruleWait(r) } as Record<string, unknown>));
		// Two counts, not one. They used to be added together, and `/cron` counts jobs only — so the
		// panel's number disagreed with the command's whenever a rule lived somewhere else, and the line
		// that exists to say "your job is not gone, it is elsewhere" pointed at `/cron all`, where a
		// reader would then count one job too few and conclude the panel was wrong about both.
		const elsewhere = { jobs: allJobs.length - jobs.length, rules: allRules.length - rules.length };

		// What the inbox lists, counted by the same reader: a line it cannot read or a finding with no
		// text is not a number on the panel either.
		let inboxNew = 0;
		let inboxDecisions = 0;
		try {
			const fresh = inbox.listNew();
			inboxNew = fresh.length;
			inboxDecisions = fresh.filter((e) => e.kind === "checkpoint").length;
		} catch (err: any) {
			opts.log(`pi-loops web: inbox: ${errorText(err)}`);
		}

		// MCP servers and hooks are deliberately not counted from the config files here: what matters
		// is which ones actually connected and what they exposed, and that is in the runtime snapshot.
		// Read from host-service.json on every request: the runtime snapshot is written only when a change
		// is worth an entry, and pi-loops coming up may not be written for a minute. The upgrade's pause is
		// only read here: the page asks often, and the tick of pi-loops is what ends it (src/upgrade-hold.ts).
		return { installed: true, dir: LOOPS_DIR, jobs, rules, inboxNew, inboxDecisions, elsewhere, hostPid, lastCheck: lastCheckIn(cwd), ...(upgradeHeld(LOOPS_DIR) ? { upgradeHold: holdLine(olderPids(LOOPS_DIR)) } : {}), paused: jobs.some((j: any) => j.enabled && (j.stateful || whereRuns(owned(j), view).kind === "paused")) || rules.some((r: any) => r.enabled) ? paused : undefined };
	}

	const requests = new RequestStore(LOOPS_DIR);
	const runQueue = new RunQueueStore(LOOPS_DIR);
	const leases = new LeaseStore(LOOPS_DIR);
	const audit = new TriggerStore(LOOPS_DIR);
	const jobStore = new JobStore(LOOPS_DIR);
	const clock = clockStore(LOOPS_DIR);
	const history = historyOf(jobStore);
	/**
	 * Read for a list, the way /cron and /triggers read them: a file that cannot be read lists as no
	 * entries and says why in the log, once for each reason, since the page asks again on every poll.
	 */
	const said = new Map<string, string>();
	const readFor = <T>(kind: string, load: () => T[]): T[] => {
		try {
			const read = load();
			said.delete(kind);
			return read;
		} catch (err: any) {
			const why = errorText(err);
			if (said.get(kind) !== why) opts.log(`pi-loops web: ${kind}: ${why}`);
			said.set(kind, why);
			return [];
		}
	};
	const loopsHere = (): LoopJob[] => readFor("jobs", () => jobStore.load());
	const rulesHere = (): DynamicTriggerRule[] => readFor("rules", () => audit.load());
	/** The jobs as the lists show them: a loop's run, failures and last error come from its rows and run log (src/job-status.ts `listedJob`). */
	const listed = (jobs: readonly LoopJob[], session?: string): (ListedJob & { requestedRunId?: string })[] => {
		let byJob: ReadonlyMap<string, JobHistory> = new Map();
		if (jobs.length) {
			try { byJob = history(); }
			catch (err: any) { opts.log(`pi-loops web: loop state: ${errorText(err)}`); }
		}
		let cursors: ClockFile["jobs"] = {};
		try { cursors = clock.read().jobs; }
		catch (err: any) { opts.log(`pi-loops web: clock: ${errorText(err)}`); }
		return jobs.map((j) => {
			try {
				let rows: Row[] = [];
				try { const lane = j?.stateful && typeof j.id === "string" ? loopLane(j.id) : undefined; if (lane) rows = requests.list(lane); }
				catch { /* an unreadable lane lists as one with no rows */ }
				const job = listedJob(j, cursors[j.id], rows, byJob.get(j.id));
				// The page may confirm a card only for this conversation and this waiting run.
				const request = session && rows.find((row) => !row.run && requestedHere(row, session));
				return request ? { ...job, requestedRunId: request.id } : job;
			} catch (err: any) {
				// A hand-written entry the reader cannot fold lists with its definition and no status.
				opts.log(`pi-loops web: loop state: ${errorText(err)}`);
				return { ...j, status: { runs: 0, collapsed: 0, streak: 0 } };
			}
		});
	};
	const pool = opts.pool;
	const signed = (child: PageChild) => createdBy(child, VERSION);
	/** pi's session files, read for the list and for a conversation no lease names. Nothing is read until asked. */
	const index = new ConversationIndex(opts.sessionsRoot, undefined, () => leases.list().flatMap((l) => (l.sessionFile ? [l.sessionFile] : [])));
	/** What asks each conversation's person, as the panel counts it: the inbox's open decisions by the session that made their loop, and the watches proposed in it. */
	function needsYouBySession(jobs: readonly LoopJob[]): Map<string, number> {
		const out = new Map<string, number>();
		const add = (session: unknown) => { if (typeof session === "string" && session) out.set(session, (out.get(session) ?? 0) + 1); };
		for (const e of signalSources().inbox) if (isListed(e) && e.kind === "checkpoint") add(e.session_id);
		for (const p of [...jobs, ...rulesHere()]) add(p.proposed?.session);
		return out;
	}

	/** The inbox's new entries: a project with no conversation, lease or loop is known only by them. */
	function listedFindings(): InboxEntry[] {
		return signalSources().inbox.filter(isListed);
	}

	/** The cwds a project is known by besides pi's own files: a live lease's, a job's, and a new finding's. */
	function projectCwds(all: readonly SessionLease[], jobs: unknown, alive: (h: LeaseHolder) => boolean, findings: readonly InboxEntry[] = []): string[] {
		return [
			...all.flatMap((l) => (l.cwd && l.holder && alive(l.holder) ? [l.cwd] : [])),
			...(Array.isArray(jobs) ? jobs.flatMap((j: any) => (typeof j?.cwd === "string" ? [j.cwd] : [])) : []),
			...findings.map((e) => e.cwd).filter((c): c is string => typeof c === "string" && c !== ""),
		];
	}

	/** Whether `cwd` is one of the projects `GET /conversations` lists. */
	function knownProject(cwd: string): boolean {
		const jobs = loopsHere();
		return index.projects({ projectCwds: () => projectCwds(leases.list(), jobs, (h) => holderAlive(h), listedFindings()) }).some((p) => p.cwd === cwd);
	}

	/**
	 * `GET /conversations`: one project's conversations and the projects to switch to. `cwd` is only
	 * looked up among the projects found; without it, the project of `session` (its lease, else its
	 * file), else the newest. A file read: it never asks the pool for a pi.
	 */
	async function conversationList(cwdAsked: string | null, sessionAsked: string | null): Promise<{ status: number; body: Record<string, unknown> }> {
		const all = leases.list();
		const byId = new Map(all.map((l) => [l.sessionId, l]));
		const alive = new Map<string, boolean>();
		const aliveOnce = (h: LeaseHolder) => {
			const key = `${h.pid}:${h.procStart ?? ""}:${h.acquiredAt}`;
			if (!alive.has(key)) alive.set(key, holderAlive(h));
			return alive.get(key) as boolean;
		};
		const waiting = new Set<string>(requests.sessions());
		const jobs = loopsHere();
		const findings = listedFindings();
		const readers: RowReaders = {
			lease: (id) => byId.get(id),
			alive: aliveOnce,
			open: (id) => pool.has(id),
			needsYou: () => needsYouBySession(jobs),
			queued: (id) => {
				if (!waiting.has(id)) return 0;
				try {
					return requests.list(id).filter((row) => row.kind === "input").length;
				} catch {
					return 0; // an id the store refuses has no rows
				}
			},
			projectCwds: () => projectCwds(all, jobs, aliveOnce, findings),
		};
		const scan = index.scan();
		const findingCwds = new Set(findings.flatMap((e) => e.cwd ? [e.cwd] : []));
		const findingPaths = [...findingCwds];
		const projects = index.projects(readers, scan).map((project) => {
			const hasInboxFindings = findingCwds.has(project.cwd) || findingPaths.some((cwd) => sameProject(cwd, project.cwd));
			return hasInboxFindings ? { ...project, hasInboxFindings: true } : project;
		});
		const known = (cwd: string | undefined) => (cwd !== undefined && projects.some((p) => p.cwd === cwd) ? cwd : undefined);
		let cwd = cwdAsked ?? undefined;
		if (cwd === undefined) {
			const session = sessionAsked ? idFrom(sessionAsked) : undefined;
			cwd = (session !== undefined ? (known(byId.get(session)?.cwd) ?? known(index.byId(session)?.cwd)) : undefined) ?? projects[0]?.cwd;
		}
		if (cwd === undefined) return { status: 200, body: { cwd: null, rows: [], more: 0, projects } };
		const listed = known(cwd) !== undefined ? await index.rows(cwd, readers, scan) : undefined;
		if (!listed) return { status: 404, body: { error: "no such project" } };
		return { status: 200, body: { cwd, rows: listed.rows, more: listed.more, projects } };
	}

	/** A person row's image bytes for the composer; a file that is gone or not the row's gives the text back alone, and the reason is logged. */
	function imagesOf(row: any) {
		try {
			return requests.images(row);
		} catch (err: any) {
			opts.log(`pi-loops web: ${errorText(err)}`);
			return [];
		}
	}

	/**
	 * The input rows queued for the session, in the order the engine offers them, as the page lists
	 * them: the person's and pi-loops' in one queue, each cancellable. A person row from a page that is
	 * gone is `offered`: nothing sends it until this page says so (`/queue/send`) or discards it. One pi
	 * refused (`last_error`, written by the holder) is taken out here, audited, and handed back to the
	 * composer with the error, through the event stream. One of this page's nobody took (`untaken`)
	 * says why, with send-here. With no pi-loops in this pi the file is nobody's to drain, and the
	 * queue the page shows is pi's own.
	 */
	function queuedRequests(sessionId: any, idle = false, child: PageChild) {
		if (typeof sessionId !== "string" || !sessionId || child.catalog.piLoopsLoaded === false) return [];
		const holder = holderNow(sessionId, child);
		const now = Date.now();
		let rows: any[];
		try {
			rows = queueOrder(conversationRows(requests.list(sessionId)));
		} catch (err: any) {
			opts.log(`pi-loops web: requests: ${errorText(err)}`);
			return [];
		}
		const failed = rows.filter((row) => row.source === "person" && row.last_error !== undefined);
		for (const row of failed) {
			// The bytes first: removing the row removes its image file.
			const images = imagesOf(row);
			requests.remove(sessionId, [row.id]);
			// pi's own reason, when it refused a send after this row was written: it names what is missing
			// (a model, a key) and how to set it up, where the holder can only say no turn started. A row
			// that failed for another reason keeps its own.
			const refused = child.live.refusedSend;
			const error = refused && row.last_error === NO_TURN_WHY && refused.at >= Date.parse(row.created_at) ? redact(refused.error) : maskSecrets(row.last_error);
			audit.appendAudit({ cwd: row.payload?.cwd ?? "", type: "request", traceId: row.id, state: "failed", sourceLabel: row.source, eventLabel: sessionId, details: { session_id: sessionId, error, returned: "to the composer" } });
			child.broadcast({ type: "send_failed", id: row.id, text: row.payload?.text ?? "", images, error });
		}
		const jobNames = new Map<string, string>(loopsHere().flatMap((j) => (typeof j.id === "string" && typeof j.name === "string" ? [[j.id, j.name] as [string, string]] : [])));
		return rows
			.filter((row) => !failed.includes(row))
			.map((row) => ({
				id: row.id,
				source: row.source,
				label: queueSourceLabel(row.source, (id) => jobNames.get(id)),
				// An offered row is shown whole: send vouches for all of it, so all of it is what you read.
				text: maskSecrets(String(row.payload?.text ?? "").replace(/^\[Trigger [^\]]+\]\s*/, "")).slice(0, row.source === "person" && !producerAlive(row) ? Infinity : TEXT_PREVIEW),
				images: row.payload?.images?.length ?? 0,
				created_at: row.created_at,
				mine: mine(row, child),
				offered: row.source === "person" && !producerAlive(row),
				stuck: untaken(row, holder, now, idle, child),
			}));
	}

	/**
	 * Who holds the session, as the page's answers need it: the pid, whether it is the pi behind this
	 * page, whether it stands aside, and whether it delivers person rows at all (src/lease.ts
	 * holderDelivers). Undefined when nobody alive holds it.
	 */
	function holderNow(sessionId: string, child: PageChild) {
		let lease;
		try {
			lease = leases.read(sessionId);
		} catch {
			return undefined; // no lease directory yet: nobody holds it
		}
		const holder = lease?.holder;
		if (!holder || !holderAlive(holder)) return undefined;
		return { kind: holderOf(lease, () => true, false).kind, pid: holder.pid, mine: holder.pid === child.pid, aside: holder.aside === true, delivers: holderDelivers(holder), turns: holder.turns === true, ...(holder.turnSince ? { turnSince: holder.turnSince } : {}) };
	}

	/** What each page pi's copy of a terminal-held conversation was read from, and when it was last read again. */
	const viewerMarks = new WeakMap<PageChild, { size: number; mtimeMs: number }>();
	const viewerReadAt = new WeakMap<PageChild, number>();
	/**
	 * The page's copy of a conversation a terminal holds is read again once the terminal's turn is
	 * over (src/lease.ts shouldReadAgain): the pages are told with a numbered `reread`, and each reads
	 * `/history`, which reads the file. Once per change: the mark moves when it is said.
	 */
	function viewerCatchUp(child: PageChild, holder: ReturnType<typeof holderNow>, busy: boolean) {
		const file = child.sessionFile;
		if (!file || !holder) return;
		let now;
		try {
			const st = fs.statSync(file);
			now = { size: st.size, mtimeMs: st.mtimeMs };
		} catch {
			return; // gone: nothing to read
		}
		const mark = viewerMarks.get(child);
		// A page that read its pi's copy before the pool knew the file starts counting from here.
		if (!mark) return void viewerMarks.set(child, now);
		const last = viewerReadAt.get(child);
		if (!shouldReadAgain({ holder, busyHere: busy, readMark: mark, now, sinceLastMs: last === undefined ? Infinity : Date.now() - last, newMessage: () => addedMessage(file, mark.size, now.size) })) return;
		viewerReadAt.set(child, Date.now());
		viewerMarks.set(child, now);
		child.broadcast({ type: "reread", why: "your terminal answered — the conversation above was read again" });
	}

	/**
	 * A page's pi that holds its conversation but stands aside reads it again from disk. It stands aside
	 * when it took the conversation back from a terminal that wrote after it read the file, and a
	 * terminal has no way to tell it; in a terminal the person types /resume, and the page's pi has
	 * nobody to type it. pi refuses the swap during a turn, so a busy pi is tried again later. Not
	 * awaited: the page's poll answers at once, and the next one shows the conversation caught up.
	 */
	function catchUp(child: PageChild) {
		const sessionId = child.sessionId;
		if (!sessionId || child.catalog.piLoopsLoaded === false) return;
		const holder = holderNow(sessionId, child);
		if (!holder?.mine || !holder.aside) return;
		const last = caughtUpAt.get(child);
		if (last !== undefined && Date.now() - last < CATCH_UP_EVERY_MS) return;
		caughtUpAt.set(child, Date.now());
		child
			.swapSession(undefined, { restoreModel: true, reopen: true })
			.then((answer: any) => opts.log(answer?.success ? `page: ${shortSessionId(sessionId)} read again from disk; it is current` : `page: ${shortSessionId(sessionId)} could not be read again: ${answer?.error ?? "no answer"}`))
			.catch((err: any) => opts.log(`page: ${shortSessionId(sessionId)} could not be read again: ${errorText(err)}`));
	}
	/** When each page pi last tried to catch up, so one that stays aside is not reloaded on every poll. */
	const caughtUpAt = new WeakMap<PageChild, number>();

	/**
	 * The child's `get_state`, with the request rows and the panel this side reads from disk, and who
	 * holds the conversation by the rule `/prompt` follows (`holderNow`): the page's held line and the
	 * notice after a send cannot disagree. A session id that is not the one the pool has this child
	 * under re-keys it, and its pages are told first.
	 */
	async function snapshot(child: PageChild) {
		catchUp(child);
		const conv = (sessionId: any) => ({ sessionId, sessionFile: child.sessionFile, pid: child.pid, runtimePaused: child.live.runtime?.paused });
		const state = await child.snapshot({ requests: (sessionId, idle) => queuedRequests(sessionId, idle, child), automation: (cwd, sessionId) => automation(cwd, conv(sessionId)) });
		pool.follow(child);
		// Whether a message sent here goes to the holder at all: only a pi with pi-loops in it writes a
		// request row a terminal can take. Without, it answers the message itself, beside the terminal.
		if (child.catalog.piLoopsLoaded === undefined) await child.refreshCommands();
		const piLoops = child.catalog.piLoopsLoaded !== false;
		const id = typeof state.sessionId === "string" && state.sessionId ? state.sessionId : child.sessionId;
		const h = id ? holderNow(id, child) : undefined;
		viewerCatchUp(child, h, !!state.busy || !!state.compacting);
		return { ...state, holder: h ? { kind: h.kind, pid: h.pid, mine: h.mine, delivers: h.delivers, aside: h.aside, piLoops, ...(h.turnSince ? { turnSince: h.turnSince } : {}) } : { kind: "none", mine: false, delivers: false, aside: false, piLoops } };
	}

	/** Event streams open across every child. */
	const clients = () => pool.list().reduce((n, c) => n + c.clients.size, 0);

	const CHECK: CheckOptions = { token: TOKEN, allowHosts: opts.allowHosts, loopback: LOOPBACK };
	/** The browsers that paired, and the keys minted for the addresses a browser fetches without our header. */
	const devices = new DeviceStore(LOOPS_DIR, TOKEN, opts.log);
	const urlKeys = new UrlKeys();
	const deviceCookie = (id: string) => `${DEVICE_COOKIE}=${id}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict`;

	/**
	 * One-shot keys for the browser launcher. The real token must not appear in argv: on Linux
	 * `/proc/<pid>/cmdline` is world-readable, so `xdg-open http://…?token=…` hands the token to every
	 * other account on the machine — and with it `/rpc`, which is the whole session. A key is valid for
	 * one page load, for a minute, opens the conversation it was made for, and the page it serves
	 * carries the real token.
	 */
	const OPEN_KEY_MS = 60_000;
	const openKeys = new Map<string, { sessionId: string; expires: number; file?: string }>();
	/** Forget a key, and remove the file that held it. */
	function dropOpenKey(key: string) {
		const file = openKeys.get(key)?.file;
		openKeys.delete(key);
		if (file) guard(opts.log, "remove open file", () => removeOpenFile(file))();
	}
	function openKeyFor(sessionId: string, ttlMs = OPEN_KEY_MS) {
		const now = Date.now();
		for (const [key, v] of openKeys) if (v.expires <= now) dropOpenKey(key);
		const key = randomBytes(16).toString("hex");
		openKeys.set(key, { sessionId, expires: now + ttlMs });
		return key;
	}
	function openFileFor(sessionId: string) {
		const openKey = openKeyFor(sessionId);
		const openFile = writeOpenFile(LOOPS_DIR, `${api.url()}c/${encodeURIComponent(sessionId)}/?open=${openKey}`);
		openKeys.get(openKey)!.file = openFile;
		// Unspent, the file goes when the key would have: nothing else may come to read it.
		setTimeout(() => {
			if (openKeys.get(openKey)?.file === openFile) dropOpenKey(openKey);
		}, OPEN_KEY_MS).unref();
		return { openKey, openFile };
	}
	/** The conversation a key opens, spending the key; undefined for one that is unknown or late. */
	function spendOpenKey(key: string | null) {
		const found = key ? openKeys.get(key) : undefined;
		if (!key || !found) return undefined;
		dropOpenKey(key);
		return found.expires > Date.now() ? found.sessionId : undefined;
	}
	// The keys of a process before this one died with it; so do the files that held them.
	guard(opts.log, "sweep open files", () => sweepOpenFiles(LOOPS_DIR))();

	/**
	 * A six-digit code for a phone. The token is 32 hex characters, which is fine to click and
	 * miserable to type on a screen keyboard, so the terminal prints a number instead: enter it once
	 * and that device has the cookie for good. Single use, and the scheme gives up after twenty wrong
	 * guesses — six digits is a million, so twenty tries is not a search, but the counter is what
	 * makes that a fact rather than an assumption.
	 */
	let pairCode = "";
	let pairTries = 0;
	let pairExpires = 0;

	function newPairCode() {
		pairCode = String(randomInt(0, 1_000_000)).padStart(6, "0");
		pairExpires = Date.now() + PAIR_TTL_MS;
		pairTries = 0;
		return pairCode;
	}

	/** Used, cancelled, or expired: all three mean the same thing to everything downstream. */
	function clearPairCode() {
		pairCode = "";
		pairExpires = 0;
	}

	/**
	 * Check a pairing guess, and spend one of the twenty tries if it is wrong.
	 *
	 * Named for the side effect, because the side effect is the whole reason the order of the checks in
	 * `GET /` matters: a browser that is already signed in must be recognised as signed in *before*
	 * anything asks this, or reloading a bookmarked address that still carries an old `?pair=` burns a
	 * try the phone waiting on the other side of the room needs.
	 */
	function spendPairCode(given: string | null) {
		if (pairCode && Date.now() > pairExpires) clearPairCode();
		if (!pairCode || given == null) return false;
		// Shape first. A six-character guess can still be twelve bytes, and timingSafeEqual throws on a
		// length mismatch — which used to be a 500 that told a stranger a code was armed, and did it
		// without spending one of the twenty tries.
		if (typeof given !== "string" || !/^\d{6}$/.test(given)) {
			if (given) spendTry();
			return false;
		}
		if (sameSecret(given, pairCode)) {
			clearPairCode();
			return true;
		}
		spendTry();
		return false;
	}

	/** A wrong code is either a typo or a search, and there is no way to tell them apart from here. */
	function spendTry() {
		if (++pairTries >= PAIR_MAX_TRIES) {
			clearPairCode();
			opts.log("pi-loops web: too many wrong pairing codes; ask for another one");
		}
	}

	/**
	 * What you chose last time, so the next session starts there.
	 *
	 * A session opens on pi's default model, which is why choosing the same one every morning was the
	 * first thing this front end asked of anybody. It lives next to the loops rather than in the
	 * package, so it survives an upgrade, and the launcher is what applies it — the terminal window
	 * gets the same memory as this one.
	 */
	function rememberPref(key: "model" | "thinking", setting: string) {
		writeUiPref(LOOPS_DIR, key, setting);
	}

	/** HTML written into the conversation instead of into a file, kept just long enough to look at. */
	const previews = new Map<string, { html: string; at: number }>();

	/** A session id from a URL, or undefined for one that is not a usable file name. */
	function idFrom(raw: string) {
		try {
			return sessionFileName(decodeURIComponent(raw));
		} catch {
			return undefined; // not an id: `..`, a slash, a malformed escape
		}
	}

	/**
	 * `POST /conversations/new`: a new conversation in another project, as `+ New` starts one when the
	 * list shows a project other than the open conversation's. `cwd` is a key into the projects the
	 * list offers, never a path to start pi in; pi's arguments are that project's (`argsFor`), never
	 * the request's. Started as a launch starts one (`startConversation`), under the same cap. With no
	 * `cwd`, it is the project `/` would start one in (`rootPage`), which pi-loops chose, never HTTP.
	 */
	async function newConversation(b: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
		if (Object.keys(b).length === 0) {
			const root = rootPage();
			if (!root || !("newIn" in root)) return { status: 409, body: { error: "there is no project to start a conversation in" } };
			b = { cwd: root.newIn };
		} else if (Object.keys(b).some((k) => k !== "cwd") || typeof b.cwd !== "string" || !b.cwd || !knownProject(b.cwd)) return { status: 400, body: { error: "not a project the page lists" } };
		const cwd = b.cwd as string;
		let fresh: { sessionId: string } | { error: string };
		try {
			fresh = await startConversation(pool, cwd, argsFor(undefined, cwd));
		} catch (err: any) {
			return { status: 503, body: { error: errorText(err) } };
		}
		if ("error" in fresh) return { status: 503, body: { error: fresh.error } };
		return { status: 200, body: { url: `/c/${encodeURIComponent(fresh.sessionId)}/` } };
	}

	const viewOf = (sessionId: string): ChildView | undefined => pool.views().find((v) => v.sessionId === sessionId);
	const NO_SUCH = { error: "no such conversation" };
	const waitingLine = (label: string) => `pi-loops is running ${label} in this conversation; it opens when the turn ends`;
	const unsavedLine = "This conversation is open in a terminal and has nothing saved yet; it opens here after its first answer";
	const crashLine = `pi stopped ${PAGE_CRASH_BUDGET.count} times within ${PAGE_CRASH_BUDGET.windowMs / 60_000} minutes in this conversation, so it is not started again on its own`;

	type Opened = { child: PageChild } | { status: number; body: Record<string, unknown>; decision?: ReturnType<typeof decideOpen> };

	/** A conversation no lease names (from before 0.23, a `pi -p` run, a pi without pi-loops) opens
	 * from pi's own file, found by its header id under pi's sessions root: what `pi --session` takes. */
	function conversationLease(sessionId: string): Partial<Pick<SessionLease, "sessionFile" | "cwd" | "holder">> | undefined {
		return opts.sessions.known(sessionId) ?? (pool.get(sessionId) ? undefined : index.byId(sessionId));
	}

	/** An open that cannot start says why in one line: a run in the background, an unsaved terminal,
	 * a crash loop. Undefined when the open can go ahead. */
	function openRefusal(decision: ReturnType<typeof decideOpen>): Opened | undefined {
		if (decision.kind === "wait-background") return { status: 409, body: { error: waitingLine(decision.label), waiting: { runId: decision.runId, label: decision.label } }, decision };
		if (decision.kind === "wait-terminal") return { status: 409, body: { error: unsavedLine }, decision };
		if (decision.kind === "crash-looping") return { status: 503, body: { error: crashLine }, decision };
		return undefined;
	}

	/**
	 * The child of a conversation named in a URL, started when the conversation is one pi-loops knows
	 * and `decideOpen` says start. A session id is accepted only when it is a usable file name and the
	 * pool has it or a lease names it; `cwd` and pi's arguments never come from HTTP.
	 */
	async function conversation(sessionId: string | undefined): Promise<Opened> {
		if (sessionId === undefined) return { status: 404, body: NO_SUCH };
		const lease = conversationLease(sessionId);
		const fileMissing = !!lease?.sessionFile && !fs.existsSync(lease.sessionFile);
		// Its own file now: a conversation pi started another one for opens as itself again.
		if (lease?.sessionFile && !fileMissing) pool.forgetMove(sessionId);
		const have = pool.get(sessionId);
		const known = have ? undefined : lease;
		if (!have && !(known?.cwd && known.sessionFile)) return { status: 404, body: NO_SUCH };
		const decision = decideOpen({ child: have ? viewOf(sessionId) : undefined, heldTurn: opts.heldTurn?.(sessionId), lease: known, fileMissing, crashes: pool.crashes(sessionId), now: Date.now() });
		const refusal = openRefusal(decision);
		if (refusal) return refusal;
		if (have) return { child: have };
		try {
			return { child: await pool.open({ sessionId, sessionFile: known?.sessionFile, cwd: known?.cwd as string, piArgs: argsFor(sessionId, known?.cwd as string) }) };
		} catch (err: any) {
			return { status: 503, body: { error: errorText(err) } };
		}
	}

	/**
	 * The pi arguments a conversation's pi starts with: those recorded for it, else those its project's
	 * most recent conversation was opened with (a page open now, else a lease's), so a conversation
	 * opened from the list loads pi-loops with `-e` when the rest of that project's pages do. Never
	 * from HTTP.
	 */
	function argsFor(sessionId: string | undefined, cwd: string): string[] {
		const own = sessionId === undefined ? [] : pool.argsOf(sessionId);
		if (own.length) return own;
		const live = pool.list().map((c) => ({ cwd: c.cwd, at: c.startedAt, args: c.piArgs }));
		let recorded: Array<{ cwd?: string; at: number; args: string[] }> = [];
		try {
			recorded = leases
				.list()
				.filter((l) => l.cwd === cwd && l.sessionId !== sessionId)
				.map((l) => ({ cwd: l.cwd, at: Date.parse(l.updatedAt) || 0, args: pool.argsOf(l.sessionId) }));
		} catch (err: any) {
			opts.log(`pi-loops web: leases: ${errorText(err)}`);
		}
		const project = projectArgs(cwd, [...live, ...recorded]);
		if (project.length) return project;
		// A project with no arguments of its own: only the flag that loads pi-loops itself, from a page pi
		// started with it or this process's own launch, so its conversations have pi-loops too. No model,
		// no other extension: nothing else of another project's crosses over.
		const loadsUs = [...pool.list().map((c) => ({ args: c.piArgs, base: c.cwd })), { args: process.argv.slice(2), base: process.cwd() }].some(({ args, base }) => loadsPiLoops(args, base));
		return loadsUs ? ["-e", PACKAGE_ROOT] : [];
	}


	const inbox = new Inbox(LOOPS_DIR);
	/** A card as `GET /inbox` gives it: `line` says what became of its answer, `cancel` offers Cancel while the answer waits. */
	type PageCard = InboxCard & { line?: string; cancel?: true };
	/** A person's yes, no and cancel from the page (src/answers.ts). The rows it appends are signed by this process. */
	const answers: PersonAnswers = personAnswers({
		inbox,
		requests,
		jobs: jobStore,
		audit,
		sessionFile: (id) => conversationThere(id)?.file,
		self: () => ({ pid: process.pid, instance: "page", procStart: procStart(process.pid), version: VERSION }),
		now: Date.now,
		log: opts.log,
	});

	/** A lease, or undefined for an id the store refuses or no lease directory yet. */
	function leaseOf(sessionId: string): SessionLease | undefined {
		try {
			return leases.read(sessionId);
		} catch {
			return undefined; // not an id the store takes, or no lease directory yet: nobody holds it
		}
	}

	/** The stores a finding's answer line reads (src/inbox-card.ts answerLineFrom). */
	const answerReads: AnswerReads = { rows: (lane) => requests.list(lane), runSummary: (runId) => signalSources().runs.find((r) => r.runId === runId)?.summary, lease: leaseOf };

	/**
	 * The conversation `sessionId` names, when it is still there: open in the page, or a session file
	 * a lease or pi's own sessions directory names. A finding's `session_id` is data from a file, so it
	 * is checked as a file name before it reaches any path.
	 */
	function conversationThere(sessionId: string | undefined): { sessionId: string; file?: string; cwd?: string } | undefined {
		if (!sessionId) return undefined;
		let id: string;
		try {
			id = sessionFileName(sessionId);
		} catch {
			return undefined; // not a usable id: `..`, a slash
		}
		const child = pool.get(id);
		const lease = opts.sessions.known(id);
		if (child) {
			// Open in the page: there even before its first answer, with its file when it has one, for its title.
			const file = [lease?.sessionFile, index.byId(id)?.sessionFile].find((f) => f !== undefined && fs.existsSync(f));
			return file ? { sessionId: id, file, cwd: child.cwd } : { sessionId: id, cwd: child.cwd };
		}
		if (lease?.sessionFile && fs.existsSync(lease.sessionFile)) return { sessionId: id, file: lease.sessionFile, cwd: lease.cwd };
		const found = index.byId(id);
		if (found && fs.existsSync(found.sessionFile)) return { sessionId: id, file: found.sessionFile, cwd: found.cwd };
		return undefined;
	}

	/** The project a conversation is in, as the listings scope by it: its lease's, else its file's. */
	const projectOf = (here: string | undefined) =>
		(here ? (leaseOf(here)?.cwd ?? conversationThere(here)?.cwd) : undefined) || undefined;

	const jobNames = () => {
		return new Map<string, { id: string; name?: string }>(loopsHere().flatMap((j) => (typeof j?.id === "string" ? [[j.id, typeof j.name === "string" ? { id: j.id, name: j.name } : { id: j.id }]] : [])));
	};

	/**
	 * `GET /activity`: the strip's items for one project over the last day, newest first (src/activity.ts),
	 * and the attention block the title and the hidden tab's notifications read. Scoped as `GET /inbox`
	 * is. A file read of the tails of the run log and the audit: it starts no pi.
	 */
	function activityListing(cwdAsked: string | null, sessionAsked: string | null): { status: number; body: Record<string, unknown> } {
		if (cwdAsked && !knownProject(cwdAsked)) return { status: 404, body: { error: "no such project" } };
		const here = sessionAsked ? idFrom(sessionAsked) : undefined;
		const cwd = cwdAsked || projectOf(here);
		const jobList = listed(loopsHere());
		const findings = inbox.list();
		const attentionNow = (inCwd: string | undefined) => attentionFrom({ findings, jobs: jobList, cwd: inCwd, inProject: sameProject, budget: opts.budget?.(), day: stamp().slice(0, 10) });
		// A conversation asked about that is in no project known: no project's items or counts, not the whole machine's.
		if (sessionAsked && !cwd) return { status: 200, body: { cwd: null, items: [], more: 0, failed: 0, attention: machineWide(attentionNow(undefined)) } };
		const ruleList = rulesHere();
		const activity = activityFrom({
			runs: tailRecords(jobStore.runsFile),
			audit: tailRecords(audit.auditFile),
			findings,
			jobs: new Map(jobList.map((j) => [String(j.id), j])),
			rules: new Map(ruleList.map((r) => [String(r.id), { condition: String(r.condition ?? ""), createdBy: r.createdBy }])),
			cwd,
			chatCwd: projectOf(here),
			inProject: sameProject,
			sessionId: here,
			sinceMs: Date.now() - ACTIVITY_WINDOW_MS,
		});
		// A loop's row names it as every other surface does (src/job-lines.ts loopLabel); a rule's names its condition.
		const items = activity.items.map((i) => (i.kind === "run" ? { ...i, source: { ...i.source, label: loopLabel(i.source) } } : i));
		return { status: 200, body: { cwd: cwd ?? null, ...activity, items, attention: attentionNow(cwd) } };
	}

	/**
	 * `GET /automation`: the Loops panel for one project, scoped as `GET /inbox` is. `own` says whether
	 * that project is the conversation's own. A file read: it never opens a conversation's pi (#473).
	 */
	function automationListing(
		cwdAsked: string | null,
		sessionAsked: string | null,
	): { status: number; body: Record<string, unknown> } {
		if (cwdAsked && !knownProject(cwdAsked)) return { status: 404, body: { error: "no such project" } };
		const here = sessionAsked ? idFrom(sessionAsked) : undefined;
		if (!cwdAsked && !here) return { status: 400, body: { error: "cwd or session is required" } };
		const home = projectOf(here);
		const cwd = cwdAsked || home;
		// A conversation in no project known: no project's rows, not the whole machine's.
		if (!cwd) {
			const none = { installed: fs.existsSync(LOOPS_DIR), dir: LOOPS_DIR, jobs: [], rules: [] };
			return { status: 200, body: { cwd: null, own: true, automation: none, ...automationQueueBody() } };
		}
		const child = here ? pool.get(here) : undefined;
		const facts = {
			sessionId: here,
			sessionFile: child?.sessionFile,
			pid: child?.pid,
			runtimePaused: child?.live.runtime?.paused,
		};
		const own = !cwdAsked || (home !== undefined && sameProject(cwd, home));
		return { status: 200, body: { cwd, own, automation: automation(cwd, facts), ...automationQueueBody() } };
	}

	function automationQueueBody(): Record<string, unknown> {
		try {
			const hostedStatus = opts.background?.();
			if (hostedStatus?.snapshot.runQueueUnavailable) return { runQueueUnavailable: true };
			const hosted = hostedStatus?.snapshot.runQueue;
			if (hostedStatus && !hosted) return {};
			const snapshot = hosted ?? runQueueSnapshot(runQueue, loadConfig(LOOPS_DIR).maxActiveRuns);
			return { runQueue: snapshot };
		} catch (err: any) {
			opts.log(`pi-loops web: automation queue: ${errorText(err)}`);
			return { runQueueUnavailable: true };
		}
	}

	/**
	 * `GET /inbox`: one project's new findings as cards, decisions first, the newest fifty (`more`
	 * counts the oldest, left out); the answers of the project, each with the line its state reads as (`handled`); and
	 * how many are new in other projects. `cwd` is the project asked for; without it, the project of `session`, else the
	 * whole machine. A file read: it starts no pi.
	 */
	function inboxListing(cwdAsked: string | null, sessionAsked: string | null): { status: number; body: Record<string, unknown> } {
		// As `GET /conversations` takes it: a cwd is a key into the projects found, not a path to look up.
		if (cwdAsked && !knownProject(cwdAsked)) return { status: 404, body: { error: "no such project" } };
		const here = sessionAsked ? idFrom(sessionAsked) : undefined;
		const all = inbox.list();
		const fresh = all.filter(isListed);
		const cwd = cwdAsked || projectOf(here);
		// Resolved on disk once per distinct cwd in this request, not once per finding: 2000 findings took
		// about 24 ms a pass, for a handful of projects. `b` is always `cwd` here, so `a` is the key.
		const matched = new Map<string, boolean>();
		const sameAsked = (a: string, b: string) => {
			let yes = matched.get(a);
			if (yes === undefined) matched.set(a, (yes = sameProject(a, b)));
			return yes;
		};
		const scoped = (entries: InboxEntry[]) => (cwd ? inProject(entries, cwd, sameAsked) : entries);
		const jobs = jobNames();
		const rules = new Map(rulesHere().map((r) => [String(r.id), r.condition]));
		// See the run is offered only for a transcript `GET /inbox/run` would read: one realpath and stat
		// for each finding in scope, which the inbox's rotation bounds.
		const runs = signalSources().runs;
		const transcript = (e: InboxEntry) => {
			const named = findingTranscript(e, runs);
			return named && readableRun(named);
		};
		const ctx = { here, loopName: (id: string) => jobs.get(id)?.name, ruleCondition: (id: string) => (typeof rules.get(id) === "string" ? (rules.get(id) as string) : undefined), transcript };
		const cards = cardsOf(scoped(fresh), ctx);
		const shown: PageCard[] = newestCards(cards, INBOX_CARDS_MAX);
		// The answers of the project: each open one, and each that ended within the activity strip's day.
		const now = Date.now();
		const answered = all.filter((e) => {
			const a = e.answer;
			if (!a || a.state === "unreadable") return false;
			return a.state === "pending" || a.state === "started" || now - Date.parse(a.at) < ACTIVITY_WINDOW_MS;
		});
		const byId = new Map(answered.map((e) => [e.id, e]));
		const handled: PageCard[] = newestCards(cardsOf(scoped(answered), ctx), INBOX_CARDS_MAX).map((c) => {
				const e = byId.get(c.id)!;
				const line = answerLineFrom(e, answerReads);
				return { ...c, ...(line ? { line } : {}), ...(e.answer?.state === "pending" ? { cancel: true as const } : {}) };
			});
		// What happened in the project while nobody looked: the terminal's session-start line counts the same (src/seen.ts).
		// A run log that cannot be read costs the card, not the cards.
		let away: ReturnType<typeof awayIn> | null = null;
		try {
			away = cwd ? awayIn(LOOPS_DIR, cwd, here, now, all) : null;
		} catch (err: any) {
			opts.log(`pi-loops web: away summary: ${errorText(err)}`);
		}
		const offer = cwd && here ? startersFor(cwd, leaseOf(here)?.cwd ?? conversationThere(here)?.cwd) : undefined;
		return { status: 200, body: { cwd: cwd ?? null, cards: shown, more: cards.length - shown.length, handled, elsewhere: fresh.length - scoped(fresh).length, chips: DISMISS_CHIPS, decisionChips: DECISION_CHIPS, away, ...(offer ? { starters: offer } : {}) } };
	}

	/** The packaged starters, read once: they are files this package ships. */
	let starterList: Starter[] | undefined;
	/**
	 * The starters `GET /inbox` offers: only for the open conversation's project (Add runs
	 * `/recipe add` there, which installs into that conversation's cwd), and only while the project
	 * has no loop and no rule, enabled or not. Conversations do not count.
	 */
	function startersFor(cwd: string, conversationCwd: string | undefined): Starter[] | undefined {
		if (!conversationCwd || !sameProject(cwd, conversationCwd)) return undefined;
		const inHere = (list: readonly { cwd?: unknown }[]) => list.some((x) => typeof x.cwd === "string" && sameProject(x.cwd, cwd));
		if (inHere(loopsHere()) || inHere(rulesHere())) return undefined;
		if (!starterList) {
			try {
				starterList = starters(listRecipes());
			} catch (err: any) {
				opts.log(`pi-loops web: starters: ${errorText(err)}`);
				starterList = [];
			}
		}
		return starterList.length ? starterList : undefined;
	}

	/**
	 * `POST /inbox/seen`: Mark seen. Moves the project's cursor in `seen.json` to `at` (the away
	 * summary's asOf), forward only, and writes nothing else: no finding changes, no turn, no row.
	 * The terminal's next session-start line reads the same cursor.
	 */
	function markSeenFromPage(b: Record<string, unknown>): { status: number; body: Record<string, unknown> } {
		const keys = Object.keys(b).sort();
		if (keys.length !== 2 || keys[0] !== "at" || keys[1] !== "cwd") return { status: 400, body: { error: "a mark is a cwd and an at, nothing else" } };
		if (typeof b.cwd !== "string" || !b.cwd || typeof b.at !== "string") return { status: 400, body: { error: "cwd and at are text" } };
		const at = Date.parse(b.at);
		if (!ISO_TIME.test(b.at) || !Number.isFinite(at)) return { status: 400, body: { error: "at is not an ISO time" } };
		if (at > Date.now() + SEEN_AHEAD_MS) return { status: 400, body: { error: "at is in the future" } };
		// As GET /inbox takes it: a cwd is a key into the projects found, not a path to look up.
		if (!knownProject(b.cwd)) return { status: 404, body: { error: "no such project" } };
		const since = markProjectSeen(LOOPS_DIR, b.cwd, b.at);
		opts.log(`pi-loops web: marked ${plainText(b.cwd)} seen at ${since}`);
		return { status: 200, body: { since } };
	}

	/**
	 * `POST /inbox/clear {cwd}`: the page's `/inbox clear` for the project it shows: every `new`
	 * finding of that project except a question, in one section, as the terminal's clear does. A
	 * question is not answered and keeps waiting for its own yes or no. No finding of another
	 * project is touched.
	 */
	async function clearInboxFromPage(b: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
		const keys = Object.keys(b).sort();
		if (keys.length !== 1 || keys[0] !== "cwd") return { status: 400, body: { error: "a clear is a cwd, nothing else" } };
		if (typeof b.cwd !== "string" || !b.cwd) return { status: 400, body: { error: "cwd is text" } };
		const cwd = b.cwd;
		// As GET /inbox takes it: a cwd is a key into the projects found, not a path to look up.
		if (!knownProject(cwd)) return { status: 404, body: { error: "no such project" } };
		const inClearedProject = (e: InboxEntry) => belongsToProject(e, cwd, sameProject);
		const dismissed = await answers.clear(inClearedProject, { by: "page", session: "" });
		// The questions the clear left: they are still new, and each waits for its own answer.
		const left = inbox.listNew().filter((e) => e.ask && inClearedProject(e)).length;
		opts.log(`pi-loops web: cleared ${dismissed.length} new finding(s) in ${plainText(cwd)}; ${left} question(s) left`);
		return { status: 200, body: { ok: true, dismissed: dismissed.length, left, line: clearPageLine(dismissed.length, left) } };
	}

	/** An inbox action's body: a JSON object of at most `max` bytes, or the answer that refuses it. */
	async function inboxBody(req: http.IncomingMessage, max = INBOX_BODY_MAX): Promise<{ ok: Record<string, unknown> } | { status: number; error: string }> {
		let b: unknown;
		try {
			b = await body(req, max);
		} catch (err: any) {
			return err?.status === 413 ? { status: 413, error: "request too large" } : { status: 400, error: "the body is not JSON" };
		}
		if (!b || typeof b !== "object" || Array.isArray(b)) return { status: 400, error: "the body is not a JSON object" };
		return { ok: b as Record<string, unknown> };
	}

	/** The finding a page action names by its whole id, or the answer that refuses it. */
	function findingNamed(id: unknown): { entry: InboxEntry } | { status: number; body: Record<string, unknown> } {
		if (typeof id !== "string" || !isId("inb", id)) return { status: 400, body: { error: "bad id" } };
		const entry = inbox.list().find((e) => e.id === id);
		if (!entry) return { status: 404, body: { error: "no such finding" } };
		if (entry.status !== "new") return { status: 409, body: { error: `already ${entry.status}`, status: entry.status } };
		return { entry };
	}

	/** A loop route's body: exactly `keys`, each a string (or a boolean, for the ones in `booleanKeys`), or the answer that refuses it. Nothing is read from a refused body. */
	function exactly(b: Record<string, unknown>, keys: string[], booleanKeys: string[] = []): { status: number; body: Record<string, unknown> } | undefined {
		const extra = Object.keys(b).filter((k) => !keys.includes(k));
		if (extra.length) return { status: 400, body: { error: `unknown field ${JSON.stringify(extra[0].slice(0, 40))}` } };
		const missing = keys.find((k) => typeof b[k] !== "string" && !(booleanKeys.includes(k) && typeof b[k] === "boolean"));
		if (missing) return { status: 400, body: { error: `${missing} must be a string` } };
		return undefined;
	}

	/**
	 * `POST /loops/stop {runId}`: Stop this run on a loop row. The whole run id, matched; pi-loops
	 * stops it (a held turn through its conversation's queue) and answers at once. A file read and a
	 * call into this process: it never starts a conversation's pi.
	 */
	function stopLoopRun(b: Record<string, unknown>): { status: number; body: Record<string, unknown> } {
		const refused = exactly(b, ["runId"]);
		if (refused) return refused;
		const runId = b.runId as string;
		if (!isId("run", runId) && !isId("chk", runId) && !isId("ans", runId)) {
			const active = opts.background?.()?.snapshot.runQueue?.items;
			if (!active?.some((item) => item.stoppable && item.runId === runId)) {
				return { status: 400, body: { error: "bad run id" } };
			}
		}
		const answer = opts.stopRun(runId);
		return { status: 200, body: "stopping" in answer ? { ok: true, stopping: answer.stopping } : { ok: false, finished: true } };
	}

	/** `POST /run-queue/cancel {runId}`: remove a waiting automation admission item. Running work keeps the existing stop route. */
	function cancelRunQueue(b: Record<string, unknown>): { status: number; body: Record<string, unknown> } {
		const refused = exactly(b, ["runId"]);
		if (refused) return refused;
		const requested = b.runId as string;
		if (!requested || requested.length > 200) return { status: 400, body: { error: "bad run id" } };
		try {
			const items = runQueue.list({ state: "queued" });
			const matches = items.filter((item) => item.id === requested || item.runId === requested || item.id.startsWith(requested));
			if (matches.length > 1) return { status: 409, body: { error: "run id is ambiguous" } };
			const item = matches[0];
			if (!item) {
				const running = runQueue.list({ state: "running" }).some((candidate) => candidate.id === requested || candidate.runId === requested);
				return running ? { status: 409, body: { error: "running automation uses the existing stop action" } } : { status: 404, body: { error: "no queued automation run" } };
			}
			if (!cancelAutomation(runQueue, requests, item.id)) {
				return { status: 409, body: { error: "This run can no longer be cancelled here." } };
			}
			return { status: 200, body: { ok: true, runId: item.id } };
		} catch (err: any) {
			opts.log(`pi-loops web: run queue cancel: ${errorText(err)}`);
			return { status: 503, body: { error: "RunQueue unavailable; automation dispatch is paused" } };
		}
	}

	/**
	 * `POST /loops/wake {jobId}`: the ✕ on a loop row's wake line, which does what `/cron set <loop>
	 * --wake -` does: the follow-up and the quiet the loop set for itself go. Only a loop of a project
	 * the page lists. Answers whether there was anything to remove.
	 */
	function clearLoopWake(b: Record<string, unknown>): { status: number; body: Record<string, unknown> } {
		const refused = exactly(b, ["jobId"]);
		if (refused) return refused;
		const jobId = b.jobId as string;
		if (!PAGE_ID.test(jobId)) return { status: 400, body: { error: "bad job id" } };
		try {
			const job = jobStore.load().find((j) => j.id === jobId);
			if (!job || !job.stateful || typeof job.cwd !== "string" || !job.cwd || !knownProject(job.cwd)) return { status: 404, body: { error: "no such loop" } };
			return { status: 200, body: { ok: true, removed: clock.clearWake(job.id) } };
		} catch (err: any) {
			opts.log(`pi-loops web: wake ${jobId}: ${err?.stack ?? errorText(err)}`);
			return { status: 500, body: { error: "could not change the loop" } };
		}
	}

	/** `POST /loops/state {jobId, enabled}`: turn a listed loop on or off as `/cron enable|disable` does. */
	async function setLoopState(b: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
		const enabled = b.enabled;
		if (typeof enabled !== "boolean") return { status: 400, body: { error: "enabled is true or false" } };
		const refused = exactly(b, ["jobId", "enabled"], ["enabled"]);
		if (refused) return refused;
		const jobId = b.jobId as string;
		if (!PAGE_ID.test(jobId)) return { status: 400, body: { error: "bad job id" } };
		try {
			const job = jobStore.load().find((j) => j.id === jobId);
			if (!job || typeof job.cwd !== "string" || !job.cwd || !knownProject(job.cwd)) return { status: 404, body: { error: "no such loop" } };
			if (job.proposed) return { status: 409, body: { error: "the loop is proposed: answer the proposal" } };
			if (job.enabled === enabled) return { status: 200, body: { ok: true, enabled, line: enabled ? "already on" : "already paused" } };
			const after = await switchJob({ jobs: jobStore, clock }, job.id, enabled);
			if (!after) return { status: 404, body: { error: "no such loop" } };
			if (after.enabled !== enabled) return { status: 409, body: { error: "the loop is proposed: answer the proposal" } };
			const row = scheduleAudit(job, after, { sourceLabel: "page" });
			if (row) audit.appendAudit({ ...row, traceId: newTraceId() });
			return { status: 200, body: { ok: true, enabled: after.enabled, line: after.enabled ? "resumed" : "paused" } };
		} catch (err: any) {
			opts.log(`pi-loops web: loop state ${jobId}: ${err?.stack ?? errorText(err)}`);
			return { status: 500, body: { error: "could not change the loop" } };
		}
	}

	/**
	 * `POST /rules/state {ruleId, enabled}`: turn a listed rule on or off as `/triggers enable|disable`
	 * does — the one management a rule's row offers, since the web deliberately deletes nothing. The
	 * store's own patch under lock is the same one the slash command uses; a proposal is left for its
	 * answer, as there.
	 */
	async function setRuleState(b: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
		const enabled = b.enabled;
		if (typeof enabled !== "boolean") return { status: 400, body: { error: "enabled is true or false" } };
		const refused = exactly(b, ["ruleId", "enabled"], ["enabled"]);
		if (refused) return refused;
		const ruleId = b.ruleId as string;
		if (!PAGE_ID.test(ruleId)) return { status: 400, body: { error: "bad rule id" } };
		try {
			const rule = audit.load().find((r) => r.id === ruleId);
			if (!rule || typeof rule.cwd !== "string" || !rule.cwd || !knownProject(rule.cwd)) return { status: 404, body: { error: "no such rule" } };
			if (rule.proposed) return { status: 409, body: { error: "the rule is proposed: answer the proposal" } };
			if (rule.enabled === enabled) return { status: 200, body: { ok: true, enabled, line: enabled ? "already on" : "already paused" } };
			const after = await audit.setEnabled(rule.id, enabled);
			if (!after) return { status: 404, body: { error: "no such rule" } };
			if (after.enabled !== enabled) return { status: 409, body: { error: "the rule is proposed: answer the proposal" } };
			return { status: 200, body: { ok: true, enabled: after.enabled, line: after.enabled ? "resumed" : "paused" } };
		} catch (err: any) {
			opts.log(`pi-loops web: rule state ${ruleId}: ${err?.stack ?? errorText(err)}`);
			return { status: 500, body: { error: "could not change the rule" } };
		}
	}

	/**
	 * `POST /loops/tune {jobId, key, choice}`: a loop row's suggestion, applied or kept. The body names
	 * the suggestion only by its key; the server computes it again from the store and refuses a key
	 * it would not suggest now (409), so a page cannot ask for any other change. Both writes are one
	 * patch under the store's lock, which re-checks the schedule the key was computed under.
	 */
	async function tuneLoop(b: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
		const refused = exactly(b, ["jobId", "key", "choice"]);
		if (refused) return refused;
		const { jobId, key, choice } = b as { jobId: string; key: string; choice: string };
		if (!PAGE_ID.test(jobId)) return { status: 400, body: { error: "bad job id" } };
		if (choice !== "apply" && choice !== "keep") return { status: 400, body: { error: "choice is apply or keep" } };
		if (key.length > TUNE_KEY_MAX) return { status: 400, body: { error: "bad key" } };
		try {
			return await tuneJob(jobId, key, choice);
		} catch (err: any) {
			// The store's own words stay in the log: they name paths on this machine.
			opts.log(`pi-loops web: tune ${jobId}: ${err?.stack ?? errorText(err)}`);
			return { status: 500, body: { error: "could not change the loop" } };
		}
	}

	async function tuneJob(jobId: string, key: string, choice: "apply" | "keep"): Promise<{ status: number; body: Record<string, unknown> }> {
		const job = jobStore.load().find((j) => j.id === jobId);
		// Only a loop of a project the page lists, as the conversation list would show it.
		if (!job || typeof job.cwd !== "string" || !job.cwd || !knownProject(job.cwd)) return { status: 404, body: { error: "no such loop" } };
		const now = Date.now();
		// As the page listed it: no suggestion for a loop whose run is going (its claim, `listedJob`).
		const suggestion = suggestTune(listed([job])[0], signalOf(job.id, now), now);
		const changed ={ status: 409, body: { error: "the suggestion changed" } };
		if (!suggestion || suggestion.key !== key) return changed;
		// Re-checked under the lock: the loop as the key was computed for it, and not kept meanwhile
		// (Keep in one tab and Apply in another: only the first lands).
		const sameSchedule = (j: LoopJob) => j.enabled && !listed([j])[0].status.run && j.tuneKept !== key && formatSchedule(j.schedule) === formatSchedule(job.schedule);
		if (choice === "keep") {
			let kept = false;
			await jobStore.update(job.id, (j) => {
				if (!sameSchedule(j)) return;
				j.tuneKept = key;
				kept = true;
			});
			return kept ? { status: 200, body: { ok: true, kept: true } } : changed;
		}
		const applied = applyTune(job, clock.read().jobs[job.id], suggestion, { now, maxPromptBytes: MAX_PROMPT_BYTES, checkName: () => undefined, others: [] });
		let after: LoopJob | undefined;
		await jobStore.update(job.id, (j) => {
			if (!sameSchedule(j)) return;
			Object.assign(j, applied.patch);
			after = { ...j };
		});
		if (!after) return changed;
		if (applied.slot !== undefined) clock.reset(job.id, applied.slot);
		const row = scheduleAudit(job, after, { sourceLabel: "page", suggestion: key });
		if (row) audit.appendAudit({ ...row, traceId: newTraceId() });
		// The time goes as a stamp: the page writes it in the browser's local time, as it does the rest of the row.
		if (applied.op === "disable") return { status: 200, body: { ok: true, op: applied.op, line: "paused" } };
		const next = applied.nextRun.kind === "at" ? { nextAt: stamp(applied.nextRun.at) } : applied.nextRun.kind === "due" ? { due: true } : {};
		return { status: 200, body: { ok: true, op: applied.op, line: `now ${scheduleWords(after.schedule)}`, schedule: scheduleWords(after.schedule), ...next } };
	}

	/** A yes or a no that wrote nothing: the finding is gone, or a person answered it first. */
	function refusedAnswer(refusal: StepRefusal): { status: number; body: Record<string, unknown> } {
		if (refusal.refused === "missing") return { status: 404, body: { error: "no such finding" } };
		if (refusal.refused === "already") return { status: 409, body: { error: `already ${refusal.status}`, status: refusal.status } };
		return { status: 409, body: { error: "already answered" } };
	}

	/** Who picks up a yes to `e`, by the name jobs.json gives the loop. */
	const whoOf = (e: InboxEntry, lane: string | undefined): string => answerWho(e, lane as InboxEntry["lane"], (id) => jobNames().get(id)?.name);

	/**
	 * `POST /inbox/claim`: **Yes, do it** or **Look into it** is a person's yes (src/answers.ts). With a
	 * lane, it queues the row the background runs, in the run that reported the finding (Y1); with
	 * none, it says why nothing runs (Y2). `from` is the conversation the page shows, where the run's
	 * card comes when it ends.
	 */
	async function claimFinding(b: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
		const named = findingNamed(b.id);
		if (!("entry" in named)) return named;
		const from = typeof b.from === "string" ? conversationThere(idFrom(b.from))?.sessionId : undefined;
		const said = await answers.say(named.entry.id, "yes", { by: "page", session: from ?? "" });
		if (said.said === "nothing") return refusedAnswer(said.refusal);
		if (said.said !== "Y1" && said.said !== "Y2") return { status: 500, body: { error: `a yes from the page came to ${said.said}` } };
		const entry = said.finding;
		const lane = said.said === "Y1" ? said.lane : entry.lane;
		const kept = !!entry.transcript && fs.existsSync(entry.transcript);
		audit.appendAudit({ cwd: entry.cwd, type: "request", traceId: entry.id, state: "claimed", sourceLabel: entry.source, eventLabel: lane, details: { finding: entry.id, from: "page", said: said.said, ...(said.said === "Y1" && !said.queued ? { queued: false } : {}) } });
		opts.wakeAutomation?.();
		return { status: 200, body: { ok: true, id: entry.id, said: said.said, ...(lane ? { lane } : {}), line: yesPageLine(said, whoOf(entry, lane), kept, questionWindowOpen(entry, leaseOf)) } };
	}

	/** `POST /inbox/dismiss`: a person's no. A reason (a chip's words, or typed, at most 500 characters) goes to the loop's next run; none is a silent dismiss. */
	async function dismissFinding(b: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
		if (b.reason !== undefined && b.reason !== null && typeof b.reason !== "string") return { status: 400, body: { error: "a reason is text" } };
		// Stored as it will be shown: no escape sequence or control character reaches a terminal from it.
		const reason = typeof b.reason === "string" ? screenText(b.reason).replace(/\s+/g, " ").trim() : "";
		if (Array.from(reason).length > INBOX_TEXT_MAX_CHARS) return { status: 400, body: { error: `reason is longer than ${INBOX_TEXT_MAX_CHARS} characters` } };
		const named = findingNamed(b.id);
		if (!("entry" in named)) return named;
		const said = await answers.say(named.entry.id, "no", { by: "page", session: "" }, reason ? { reason } : {});
		if (said.said === "nothing") return refusedAnswer(said.refusal);
		if (said.said !== "N1") return { status: 500, body: { error: `a no from the page came to ${said.said}` } };
		const entry = said.finding;
		const told = dismissOutcome(entry, entry.job_id ? jobNames().get(entry.job_id) : undefined, reason);
		audit.appendAudit({ cwd: entry.cwd, type: "request", traceId: entry.id, state: "dismissed", sourceLabel: entry.source, eventLabel: entry.session_id, details: { finding: entry.id, from: "page", reason: reason ? redact(reason) : null, chip: ([...DISMISS_CHIPS, ...DECISION_CHIPS] as readonly string[]).includes(reason) } });
		const line = entry.ask ? noQuestionLine("page", whoOf(entry, entry.ask.lane), entry.ask.lane) : dismissLine(told);
		return { status: 200, body: { ok: true, id: entry.id, told, line } };
	}

	/**
	 * `POST /inbox/cancel {id}`: a person takes back a yes that waits (V2, V1). The finding is `new`
	 * again, under its own id. One that started is stopped with Stop, as any run is; one that ended is
	 * not cancelled.
	 */
	async function cancelAnswer(b: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
		if (typeof b.id !== "string" || !isId("inb", b.id)) return { status: 400, body: { error: "bad id" } };
		const out = await answers.cancel(b.id);
		if ("refusal" in out) return out.refusal.refused === "missing" ? { status: 404, body: { error: "no such finding" } } : { status: 409, body: { error: cancelRefusal(out.refusal) } };
		return { status: 200, body: { ok: true, id: out.cancelled.id, line: CANCELLED_LINE } };
	}

	/** The records in jobs.json and triggers.json that are still proposed. */
	function proposals(): Proposal[] {
		return [...jobStore.load().filter((j) => j.proposed).map((job): Proposal => ({ kind: "schedule", job })), ...audit.load().filter((r) => r.proposed).map((rule): Proposal => ({ kind: "rule", rule }))];
	}

	/**
	 * `GET /watch`: every proposal as its card (src/watch-plan.ts `proposalCard`). A file read: it starts
	 * no pi. Asked with `cwd` or `session`, scoped as `GET /inbox` is, each card says whether its watch
	 * is in that project (`here`): the inbox lists another conversation's proposals there (#465).
	 */
	function watchListing(cwdAsked: string | null = null, sessionAsked: string | null = null): { status: number; body: Record<string, unknown> } {
		if (cwdAsked && !knownProject(cwdAsked)) return { status: 404, body: { error: "no such project" } };
		const ctx = { now: Date.now(), pollSecs: loadConfig(LOOPS_DIR).triggerPollIntervalSecs, home: process.env.HOME };
		try {
			const session = sessionAsked ? idFrom(sessionAsked) : undefined;
			const cwd = cwdAsked || projectOf(session);
			const asked = cwdAsked !== null || sessionAsked !== null;
			const cards = proposals().flatMap((p) => {
				const card = proposalCard(p, ctx);
				if (!card) return [];
				if (!asked) return [card];
				const at = p.kind === "schedule" ? p.job.cwd : p.rule.cwd;
				return [{ ...card, here: !!cwd && typeof at === "string" && at !== "" && sameProject(at, cwd) }];
			});
			return { status: 200, body: { proposals: cards } };
		} catch (err: any) {
			// The store's own words stay in the log: they name paths on this machine.
			opts.log(`pi-loops web: watch: ${err?.stack ?? errorText(err)}`);
			return { status: 500, body: { error: "could not read the watches" } };
		}
	}

	/**
	 * `POST /watch/answer {kind, id, answer}`: Set it up with one of the proposal's options, or Cancel
	 * (src/watch-plan.ts `answerProposal`, P2 and P3). A yes also returns the receipt words the page
	 * shows. A card drawn before #471 posts the options' old words, which mean their new option.
	 */
	async function answerWatch(b: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
		const refused = exactly(b, ["kind", "id", "answer"]);
		if (refused) return refused;
		const { kind, id, answer } = b as { kind: string; id: string; answer: string };
		if (kind !== "schedule" && kind !== "rule") return { status: 400, body: { error: "kind is schedule or rule" } };
		if (!(kind === "schedule" ? PAGE_ID.test(id) : isId("dyn", id))) return { status: 400, body: { error: "bad id" } };
		try {
			const p = proposals().find((x) => (x.kind === "schedule" ? x.job.id : x.rule.id) === id && x.kind === kind);
			const refusal = answerRefusal(p, answer);
			if (refusal) return { status: 400, body: { error: refusal } };
			const done = await answerProposal({ jobs: jobStore, rules: audit, requests }, { kind, id }, watchChoice(answer), {
				now: Date.now,
				by: { pid: process.pid, instance: "page", procStart: procStart(process.pid), version: VERSION },
				actor: "page",
				auditJob: (op, before, after) => {
					audit.appendAudit({ cwd: before.cwd, type: "cron_control_plane", traceId: newTraceId(), state: op, sourceLabel: "page", eventLabel: before.id, summary: `${before.name ?? before.id}: ${op === "enable" ? "set up" : "cancelled"}`, details: { before_enabled: before.enabled, after_enabled: after?.enabled, removed: !after } });
				},
			});
			const body =
				done.outcome === "already"
					? { outcome: done.outcome, was: done.was, line: done.line }
					: done.outcome === "set"
						? { outcome: done.outcome, line: done.line, receipt: done.receipt }
						: { outcome: done.outcome, line: done.line };
			return { status: 200, body };
		} catch (err: any) {
			opts.log(`pi-loops web: watch answer ${id}: ${err?.stack ?? errorText(err)}`);
			return { status: 500, body: { error: "could not answer the watch" } };
		}
	}

	/**
	 * `GET /inbox/run`: the transcript of the run that filed a finding, folded into lines and redacted
	 * (src/transcript.ts), read-only. Only a file under the loops directory's `sessions/`, whatever
	 * the line names: a hand-edited inbox must not read anything else.
	 */
	function runTranscript(id: unknown): { status: number; body: Record<string, unknown> } {
		if (typeof id !== "string" || !isId("inb", id)) return { status: 400, body: { error: "bad id" } };
		const entry = inbox.list().find((e) => e.id === id);
		if (!entry) return { status: 404, body: { error: "no such finding" } };
		if (entry.source.startsWith("trigger:")) return { status: 404, body: { error: "a rule check keeps no run transcript" } };
		const gone = { status: 404, body: { error: "the run's transcript is gone (pruned, or its loop was removed)" } };
		const named = findingTranscript(entry, jobStore.allRuns());
		if (!named) return gone;
		const file = readableRun(named);
		if (!file) return gone;
		return { status: 200, body: { id: entry.id, runId: entry.run_id, lines: summarizeSessionFile(file, { maxLines: 200 }) } };
	}

	/** A run transcript's real path when it is a file under the loops directory's `sessions/`, else undefined. */
	function readableRun(named: string): string | undefined {
		try {
			const file = fs.realpathSync(named);
			return isInsideDir(path.join(LOOPS_DIR, "sessions"), file) && fs.statSync(file).isFile() ? file : undefined;
		} catch {
			return undefined; // not there any more, or gone between resolving it and looking at it
		}
	}

	/**
	 * The script a plain page carries, under a nonce of its own: the device secret, when this answer is
	 * the first visit that hands it over, and whatever else the page needs (`more`).
	 */
	function plainScript(secret: string | undefined, more = "") {
		if (!secret && !more) return undefined;
		const nonce = randomBytes(16).toString("hex");
		const keep = secret ? `const DEVICE_SECRET = "${secret}";\ntry { localStorage.setItem(${JSON.stringify(DEVICE_STORAGE_KEY)}, DEVICE_SECRET); } catch (e) {}\n` : "";
		return { csp: `script-src 'nonce-${nonce}'; connect-src 'self'`, html: `<script nonce="${nonce}">\n${keep}${more}</script>` };
	}

	/** The plain pages `GET /c/<id>/` answers when there is no page to give yet. */
	function plainPage(res: http.ServerResponse, status: number, body: string, opts: { refresh?: boolean; secret?: string; script?: string } = {}) {
		const script = plainScript(opts.secret, opts.script);
		res.writeHead(status, {
			"content-type": "text/html; charset=utf-8",
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
			"referrer-policy": "no-referrer",
			"content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; ${script ? `${script.csp}; ` : ""}form-action 'none'; base-uri 'none'; frame-ancestors 'none'`,
			"x-pi-loops-web": "1",
		});
		res.end(
			`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${opts.refresh ? '<meta http-equiv="refresh" content="5">' : ""}<title>pi-loops</title><style>body{font:15px/1.5 system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem}pre{white-space:pre-wrap;background:#8881;padding:.5rem}</style></head><body>${body}${script?.html ?? ""}</body></html>`,
		);
	}

	/**
	 * What a browser known by its device cookie alone gets on an address that needs the token: a page
	 * that trades the cookie and the secret this origin keeps for it (`POST /token`), as Stop it does,
	 * then does `then` with `token` in hand. The cookie alone reaches no title and starts nothing.
	 */
	function tokenShell(res: http.ServerResponse, then: string): void {
		plainPage(res, 200, '<p id="said">Opening…</p>', {
			script: `(async () => {
  const said = (text) => { document.getElementById("said").textContent = text; };
  let secret = "";
  try { secret = localStorage.getItem(${JSON.stringify(DEVICE_STORAGE_KEY)}) || ""; } catch (e) {}
  const t = await fetch("/token", { method: "POST", headers: { "x-pi-web-device-secret": secret } }).then((r) => r.json()).catch(() => ({}));
  if (!t.token) return said("This browser is not signed in any more. Open the address pi-loops prints (pi-loops status --url).");
  const token = t.token;
  const post = (url, body) => fetch(url, { method: "POST", headers: { "x-pi-web-token": token, "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json()).catch(() => ({}));
  ${then}
})();`,
		});
	}
	/** The Background view (`/background` or `/background.json`), for a browser that has only its cookie: a one-load key, minted with the token, in the address. */
	const backgroundShell = (pathname: "/background" | "/background.json") => `const k = await post("/key", { for: "background" });
  if (k.key) location.replace(${JSON.stringify(`${pathname}?key=`)} + encodeURIComponent(k.key)); else said(k.error || "The Background view is not available.");`;
	/** A new conversation where `/` starts one, for a browser that has only its cookie: started by a post with the token. */
	const START_SHELL = `const r = await post("/conversations/new", {});
  if (r.url) location.replace(r.url); else said(r.error || "Could not start a conversation.");`;

	/**
	 * Stop it, on the waiting page. No cookie authenticates a post, so the button trades the device
	 * cookie and the secret this origin keeps for the token, and posts with it.
	 */
	const stopScript = (sessionId: string) => {
		const base = `/c/${encodeURIComponent(sessionId)}/`;
		return `document.getElementById("stop").onclick = async () => {
  let secret = "";
  try { secret = localStorage.getItem(${JSON.stringify(DEVICE_STORAGE_KEY)}) || ""; } catch (e) {}
  const t = await fetch(${JSON.stringify(`${base}token`)}, { method: "POST", headers: { "x-pi-web-device-secret": secret } }).then((r) => r.json()).catch(() => ({}));
  if (t.token) await fetch(${JSON.stringify(`${base}stop-turn`)}, { method: "POST", headers: { "x-pi-web-token": t.token } }).catch(() => {});
  location.reload();
};
`;
	};

	/**
	 * The conversation `GET /` opens: the one the page opened last, while pi-loops can still open it,
	 * else the open one somebody looked at most recently, else a new one in the last one's project when
	 * that one was never saved (an empty conversation has no file to open). Undefined: the Background
	 * view instead.
	 */
	function rootPage(): { sessionId: string } | { newIn: string } | undefined {
		const last = opts.lastPage?.();
		const lease = last === undefined ? undefined : opts.sessions.known(last);
		// Held by a live window, it is that window's to save: the open path says so (decideOpen).
		if (last !== undefined && (pool.get(last) || (lease?.sessionFile && (fs.existsSync(lease.sessionFile) || (lease.holder && holderAlive(lease.holder)))))) return { sessionId: last };
		const open = pool.views().sort((a, b) => b.lastClientAt - a.lastClientAt)[0]?.sessionId;
		if (open !== undefined) return { sessionId: open };
		// The cwd is the one pi-loops recorded in its own lease, never one from HTTP; a project with
		// nothing saved yet is in no list, so being a directory still is the check.
		const cwd = lease?.cwd;
		let isDirectory = false;
		try {
			isDirectory = !!cwd && fs.statSync(cwd).isDirectory();
		} catch {
			// the project directory is gone: nothing to start a conversation in
		}
		return cwd && isDirectory ? { newIn: cwd } : undefined;
	}

	/**
	 * The Background view: what pi-loops in the background is doing, as HTML or JSON. Read-only: every
	 * action on it stays on the 0600 socket. Its error text can carry a path or a provider's message,
	 * so that goes to the log and the page says only that it is unavailable.
	 */
	function background(res: http.ServerResponse, read: () => HostStatus, as: "html" | "json", secret?: string) {
		let status: HostStatus;
		try {
			status = read();
		} catch (err: any) {
			opts.log(`pi-loops web: background view: ${errorText(err)}`);
			return void res.writeHead(500, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }).end("status unavailable\n");
		}
		// The theme this browser chose on the page, before the first paint, as the page applies it.
		const script = as === "html" ? plainScript(secret, THEME_SCRIPT + CLOCK_SCRIPT + PLACE_SCRIPT) : undefined;
		const headers: Record<string, string> = {
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
			"referrer-policy": "no-referrer",
			"content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; ${script ? `${script.csp}; ` : ""}base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
			"x-pi-loops-web": "1",
		};
		if (as === "json") return void res.writeHead(200, { ...headers, "content-type": "application/json; charset=utf-8" }).end(`${JSON.stringify(status, null, 2)}\n`);
		res.writeHead(200, { ...headers, "content-type": "text/html; charset=utf-8" }).end(script ? renderHostPage(status).replace("<style>", () => `${script.html}<style>`) : renderHostPage(status));
	}

	/**
	 * `GET /` and `GET /c/<id>/`: the page of one conversation. The door, the open key and the pairing
	 * code come first, as they always have; then which conversation, and whether its pi can be had.
	 *
	 * Two kinds of load get a page. A first visit (the open key, the pairing code, or the token
	 * itself) gets the token and a device secret in its HTML, and the device cookie. A browser with a
	 * known device cookie gets the page with neither in it: the page trades the cookie and the secret
	 * it kept for the token at `/token`, so whoever else receives the cookie fetches HTML and no more.
	 */
	async function servePage(res: http.ServerResponse, url: URL, facts: RequestFacts, pathId: string | null | undefined) {
		// The second lock still applies: a page on another site cannot be allowed to fetch this
		// one just because it guessed the key, and only a browser on this machine ever has it.
		// Both of these hand out a device without a token, so both owe the same locks the token
		// routes have. Without the cross-site one, a page on any site could point an iframe at
		// this URL twenty times and burn the pairing code the phone was waiting for.
		const trusted = !placeRefused(facts, CHECK);
		// Asked first, because a browser that is already signed in must not pay for a pairing guess:
		// `spendPairCode` spends one of twenty tries, so a signed-in tab reloading a bookmark that
		// still carries an old `?pair=` used to burn a try. The open key is the other way round:
		// whichever load presents it first spends it, signed in or not, so nobody else has a minute to
		// trade it in. It may also arrive as a cross-site navigation, from the launch file (topLevelNavigation).
		const verdict = checkRequest(facts, CHECK);
		const tokened = "ok" in verdict;
		const known = trusted && devices.known(facts.device);
		// The open key: whichever load presents it first spends it, signed in or not, so nobody else
		// has a minute to trade it in. It opens its own conversation and no other.
		const spendKey = (): string | undefined => {
			if (!trusted && !(hostAllowed(facts, CHECK) && topLevelNavigation(facts))) return undefined;
			const key = spendOpenKey(url.searchParams.get("open"));
			return key !== undefined && pathId !== undefined && pathId !== key ? undefined : key;
		};
		const keyed = spendKey();
		const paired = trusted && keyed === undefined && !tokened && !known ? spendPairCode(url.searchParams.get("pair")) : false;
		// The token in the header, on a device this server knows, is a page asking with what it already
		// holds (a fetch that followed a redirect, a tab with the token in memory): a new secret here is
		// one that page never learns, and its next reload meets the door. `?token=` is a person opening
		// the address pi-loops printed, on a browser that may have lost this origin's secret: that is
		// a first visit, and it gets a secret.
		const first = keyed !== undefined || paired || (tokened && !(known && verdict.via === "header"));
		if (!first && !known) {
			res.writeHead(403, {
				"content-type": "text/html; charset=utf-8",
				"cache-control": "no-store",
				"x-pi-loops-web": "1",
			});
			res.end(renderDoor(url.searchParams.has("pair")));
			return;
		}
		// The key and the code are spent now, whatever answer follows: the waiting page reloads itself
		// and the crash page has a link, and either arrives next with nothing but the device cookie.
		let secret: string | undefined;
		if (first) {
			const device = devices.enroll(facts.device);
			secret = device.secret;
			res.appendHeader("set-cookie", deviceCookie(device.id));
		}
		// A person opened this address: the answer is a page with a way back, never JSON.
		const noSuch = () => plainPage(res, 404, '<p>No such conversation.</p><p><a href="/">Back</a></p>', { secret });
		// The conversation's page itself: its headers keep the token it carries out of every cache
		// and every other origin, and its placeholders are filled in one pass.
		const serveConversationPage = (sessionId: string) => {
			pool.touch(sessionId);
			opts.rememberPage?.(sessionId);
			res.writeHead(200, {
				"content-type": "text/html; charset=utf-8",
				// The URL can carry the token, so no other site should ever be told it — and a first visit's
				// page carries it, so it must not sit in the browser's disk cache either.
				"referrer-policy": "no-referrer",
				"cache-control": "no-store",
				"x-content-type-options": "nosniff",
				/*
				 * The page carries the token in a variable, and the Markdown renderer turns model
				 * output into DOM. Those two facts are fine today and the review found nothing to get
				 * through the renderer — but a mistake there tomorrow would be a mistake that can
				 * exfiltrate a credential which never expires. This says: no origin but this one, for
				 * anything. Inline script and style are what this page is made of; the value is in
				 * connect-src and frame-ancestors, which is where a stolen token would have to go and
				 * how a hostile page would have to reach in.
				 */
				"content-security-policy":
					"default-src 'none'; connect-src 'self'; img-src 'self' data: blob:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
				// How a second launch on the same port knows the thing already there is one of these.
				"x-pi-loops-web": "1",
			});
			// PI_LOOPS_PAGE_DEV=1: the page as it is on disk now, so an edit shows on the next reload.
			// One pass: a value put in (a person's own token may hold `__`) is never read as another placeholder.
			const filled: Record<string, string> = { TOKEN: first ? TOKEN : "", DEVICE_SECRET: secret ?? "", DEVICE_KEY: DEVICE_STORAGE_KEY, VERSION, SESSION: sessionId };
			res.end((process.env.PI_LOOPS_PAGE_DEV === "1" ? readPage() : PAGE).replace(/__(TOKEN|DEVICE_SECRET|DEVICE_KEY|VERSION|SESSION)__/g, (_, name: string) => filled[name]));
		};

	// The page a not-yet-running conversation gets: waiting, unsaved, crash-looping or the error
	// its start gave — never JSON, always with a way back. True when it answered.
	const answerDecision = (opened: { status: number; body: Record<string, unknown>; decision?: any }, sessionId: string): boolean => {
		const d = opened.decision;
		if (d?.kind === "wait-background") {
			// A delivery is a write, not a run: it has nothing to stop and ends on its own.
			if (d.label === DELIVERY_LABEL) plainPage(res, 200, `<p>${escapeHtml(waitingLine(d.label))}</p>`, { refresh: true, secret });
			else plainPage(res, 200, `<p>${escapeHtml(waitingLine(d.label))}</p><p><button id="stop">Stop it</button></p>`, { refresh: true, secret, script: stopScript(sessionId) });
			return true;
		}
		if (d?.kind === "wait-terminal") {
			plainPage(res, 200, `<p>${escapeHtml(unsavedLine)}.</p>`, { refresh: true, secret });
			return true;
		}
		if (d?.kind === "crash-looping") {
			const words = pool.lastWords(sessionId);
			plainPage(res, 503, `<p>${escapeHtml(crashLine)}.</p>${words ? `<pre>${escapeHtml(words)}</pre>` : ""}<p><a href="/c/${encodeURIComponent(sessionId)}/?again=1">Start again</a></p>`, { secret });
			return true;
		}
		// pi could not be started: every one of the page's six is busy, say. A person reads this.
		if (opened.status === 404) noSuch();
		else plainPage(res, opened.status, `<p>${escapeHtml(opened.body.error)}.</p><p><a href="/">Back</a></p>`, { secret });
		return true;
	};
		if (pathId === null) return void noSuch();

		// The token (in the address or a header), an open key or a pairing code: what starts a conversation
		// or shows the Background view here. A browser with its cookie alone trades for the token first.
		const mayAct = first || tokened;
		// Which conversation the page is for: the path's, the key's, the root's — or a new one the
		// root page starts. A failure here answers the request; undefined carries on with sessionId set.
		const resolveSession = async (): Promise<"answered" | undefined> => {
			if (sessionId !== undefined) return undefined;
			const root = rootPage();
			if (root && "newIn" in root) {
				if (!mayAct) {
					tokenShell(res, START_SHELL);
					return "answered";
				}
				const fresh = await startConversation(pool, root.newIn, argsFor(undefined, root.newIn)).catch((err: any) => ({ error: errorText(err) }));
				if ("error" in fresh) {
					plainPage(res, 503, `<p>${escapeHtml(fresh.error)}.</p><p><a href="/">Back</a></p>`, { secret });
					return "answered";
				}
				sessionId = fresh.sessionId;
			} else sessionId = root?.sessionId;
			return undefined;
		};
		// No conversation and none to start: the Background view, or the nothing-open page.
		const answerNoSession = () => {
			if (opts.background && !mayAct) return void tokenShell(res, backgroundShell("/background"));
			if (opts.background) return void background(res, opts.background, "html", secret);
			return void plainPage(res, 404, "<p>No conversation is open in the page yet.</p>", { secret });
		};
		let sessionId = pathId ?? keyed;
		if ((await resolveSession()) === "answered") return;
		if (sessionId === undefined) return void answerNoSession();
		if (url.searchParams.get("again") === "1") pool.clearCrashes(sessionId);
		const opened = await conversation(sessionId);
		if ("status" in opened) return void answerDecision(opened, sessionId);
		serveConversationPage(sessionId);
	}

	const server = http.createServer(
		guard(opts.log, "http", async (req: http.IncomingMessage, res: http.ServerResponse) => {
			// Inside the try: a request line that is not a URL (`GET //[`) threw here, outside it, and the
			// rejection nobody handled ended the front end.
			let url;
			try {
				url = new URL(req.url as string, "http://127.0.0.1");
			} catch {
				res.writeHead(400).end();
				return;
			}
			try {
				const facts = requestFacts(req, url);
				// 0.22.8 kept its token in a cookie that goes to every port on this host. The first 0.24
				// start replaced that token, so the cookie opens nothing; whatever this answers, the browser
				// forgets it.
				if (facts.legacyCookie) res.appendHeader("set-cookie", LEGACY_TOKEN_CLEAR);
				// Every conversation's routes are under `/c/<sessionId>/`; null for a prefix that names no
				// usable id, which nothing below answers but 404.
				const prefixed = /^\/c\/([^/]*)(\/.*)?$/.exec(url.pathname);
				const pathId = prefixed ? (idFrom(prefixed[1]) ?? null) : undefined;
				const route = prefixed ? (prefixed[2] ?? "/") : url.pathname;
				if (req.method === "GET" && route === "/") return void (await servePage(res, url, facts, pathId));
const serveStatics = async (): Promise<boolean> => {
					/**
					 * Installability, before the token check on purpose. A browser fetches the manifest and the
					 * icon without credentials — they would 403 behind it, and the page would simply not be
					 * installable — and neither one says anything a stranger does not already know from the
					 * door page. There is no service worker: nothing here is worth caching, and a stale copy of
					 * a front end whose only job is to be live is worse than no copy at all. What this buys is
					 * the part that matters on a phone: an icon on the home screen and a window with no browser
					 * chrome eating a fifth of the screen.
					 */
					// Behind the same "did another site start this" lock as everything else. A browser fetching a
					// manifest or an icon for this page says same-origin; an <img> on someone else's page probing
					// a port range says cross-site, and would otherwise learn from the load that this is here.
					if ((url.pathname === "/manifest.webmanifest" || url.pathname === "/icon.svg") && placeRefused(facts, CHECK)) {
						return (void res.writeHead(403).end(), true);
					}
					if (url.pathname === "/manifest.webmanifest") {
						res.writeHead(200, { "content-type": "application/manifest+json; charset=utf-8" });
						return (void res.end(
							JSON.stringify({
								name: "pi-loops",
								short_name: "pi-loops",
								start_url: "/",
								scope: "/",
								display: "standalone",
								background_color: "#000000",
								theme_color: "#000000",
								icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any maskable" }],
							}),
						), true);
					}
					if (url.pathname === "/icon.svg") {
						res.writeHead(200, { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "max-age=86400" });
						return (void res.end(ICON), true);
					}
					return false;
				};
				if (await serveStatics()) return;
				const answerToken = async (): Promise<boolean> => {
					/*
					 * The device cookie and the secret this origin keeps, for the token: how a page served
					 * without the token gets it. The secret rides in a header no other site can set without a
					 * preflight this server never answers, and only the page's own origin can read it.
					 */
					if (route === "/token" && req.method === "POST") {
						const refused = placeRefused(facts, CHECK);
						if (refused) return (void json(res, { error: refused.why }, refused.status), true);
						if (pathId === null) return (void json(res, NO_SUCH, 404), true);
						const secret = req.headers["x-pi-web-device-secret"];
						const traded = devices.trade(facts.device, typeof secret === "string" ? secret : undefined);
						if ("ok" in traded) return (void json(res, { token: TOKEN }), true);
						// This browser's cookie is no good any more: clear it, so its next load is the door.
						res.appendHeader("set-cookie", `${DEVICE_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`);
						return (void json(res, { error: traded.why }, traded.status), true);
					}					return false;
				};
				if (await answerToken()) return;
				
				/*
				 * What a browser fetches by address and cannot add a header to: the event stream, a file,
				 * a preview. Each takes a key minted for it at /key, and nothing else: no cookie, no
				 * ?token=, which would sit in a URL that a preview can read.
				 */
				let keyed: KeyKind | undefined;
				const validateKey = async (): Promise<boolean> => {
	if (keyed) {
						const refused = placeRefused(facts, CHECK);
						if (refused) return (void json(res, { error: refused.why }, refused.status), true);
						const key = url.searchParams.get("key");
						if (!key) return (void json(res, { error: "no key" }, 401), true);
						const ask = keyed === "preview" ? { kind: keyed, path: url.pathname.slice("/preview/".length) } : { kind: keyed, sessionId: pathId ?? undefined, path: keyed === "file" ? (url.searchParams.get("path") ?? "") : undefined };
						if (!urlKeys.spend(key, ask)) return (void json(res, { error: "bad key" }, 403), true);
					}					return false;
				};
				// The Background view shows what people typed, so it is behind the token like the conversation
				// list. A navigation carries no header: the page reaches it with a one-load key minted with the
				// token, and a browser with its cookie alone gets the page that trades for one.
				const view = !prefixed && req.method === "GET" && (url.pathname === "/background" || url.pathname === "/background.json");
				// What a browser fetches by address and cannot add a header to takes a key minted for it, and
				// everything else the token check. Before any body is read: a form post from another site can
				// only send a few content types, and this one is not among them. Stop it, on the waiting page,
				// posts nothing: it has no body and so no content type. True when the request is answered here.
				// The token check everything without a key faces. A browser this server knows still gets the
				// view's shell: on the view, or navigating to its JSON (the view's own link).
				const verdictRefused = (): boolean => {
					const viewKeyed = view && !placeRefused(facts, CHECK) && urlKeys.spend(url.searchParams.get("key"), { kind: "background" });
					const verdict = keyed || viewKeyed ? undefined : checkRequest(facts, CHECK);
					if (!verdict || "ok" in verdict) return false;
					if (view && (url.pathname === "/background" || facts.secFetchDest === "document") && !placeRefused(facts, CHECK) && devices.known(facts.device)) return (void tokenShell(res, backgroundShell(url.pathname as "/background" | "/background.json")), true);
					return (void json(res, { error: verdict.why }, verdict.status), true);
				};
				// Which key the address takes, if one does: the event stream and a file are a conversation's,
				// a preview no one's.
				const keyKind = (): KeyKind | undefined => {
					if (req.method !== "GET") return undefined;
					if (prefixed && route === "/events") return "events";
					if (prefixed && route === "/file") return "file";
					if (!prefixed && url.pathname.startsWith("/preview/")) return "preview";
					return undefined;
				};
				const accessGate = async (): Promise<boolean> => {
					keyed = keyKind();
					if (await validateKey()) return true;
					if (verdictRefused()) return true;
					if (req.method === "POST" && route !== "/stop-turn" && !/^application\/json\s*(;|$)/i.test(String(req.headers["content-type"] ?? "")))
						return (void json(res, { error: "a post must be application/json" }, 415), true);
					return false;
				};
				if (await accessGate()) return;

								const routeKey = async (): Promise<boolean> => {
							// Behind the token: the one key that is no conversation's.
							const b = await body(req);
							if (b?.for !== "background") return (void json(res, { error: "a key here is for the Background view" }, 400), true);
							return (void json(res, { key: urlKeys.mint("", "background") }), true);
					
						return false;
				};
				const routePreview = async (): Promise<boolean> => {
							// HTML the model wrote into the conversation rather than into a file. Held in memory,
							// briefly, and served under the same sandbox as anything else here.
							const { html } = await body(req);
							const text = String(html ?? "");
							if (text.length > PREVIEW_MAX_BYTES) return (void json(res, { success: false, error: "too big to preview" }, 413), true);
							const id = randomBytes(9).toString("hex");
							previews.set(id, { html: text, at: Date.now() });
							// Two rules, said separately, because one of them used to be written as a condition inside a
							// loop over the Map and depended on it shrinking as it was walked.
							for (const [key, v] of previews) if (Date.now() - v.at > PREVIEW_TTL_MS) previews.delete(key);
							while (previews.size > PREVIEW_KEEP) previews.delete(previews.keys().next().value as string);
							return (void json(res, { success: true, id }), true);
					
						return false;
				};
				const routePreview2 = async (): Promise<boolean> => {
							const found = previews.get(url.pathname.slice("/preview/".length));
							if (!found) return (void res.writeHead(404).end("that preview has expired"), true);
							res.writeHead(200, {
								"content-type": "text/html; charset=utf-8",
								"x-content-type-options": "nosniff",
								"cache-control": "no-store",
								"content-security-policy": "sandbox allow-scripts",
								"referrer-policy": "no-referrer",
							});
							return (void res.end(found.html), true);
					
						return false;
				};
				const routePair = async (): Promise<boolean> => {
							// Behind the token, so this is a browser that is already in asking for a code for the next
							// device. It replaces any outstanding one and resets the guess budget with it.
							if ((await body(req)).cancel) {
								// The dialog was closed. A code left armed and forgotten is the thing to avoid.
								clearPairCode();
								return (void json(res, { success: true }), true);
							}
							// Which addresses that device could actually use. The page knows the one it reached this
							// server on — which is the right answer under `tailscale serve` — and this adds the ones
							// only the machine can see. A loopback-only server has none, and the page says so.
							const port = (server.address() as AddressInfo | null)?.port ?? PORT;
							const addresses = LOOPBACK ? [] : lanAddresses(port);
							return (void json(res, { success: true, code: newPairCode(), expiresIn: Math.round(PAIR_TTL_MS / 1000), addresses }), true);
					
						return false;
				};
				const routeStopTurn = async (): Promise<boolean> => {
							if (!pathId) return (void json(res, NO_SUCH, 404), true);
							// The turn pi-loops runs here, or, before it says which, the run its lease names: it takes
							// the lease, then claims the job. A delivery has no run to stop and ends on its own.
							const held = opts.heldTurn?.(pathId);
							const holder = held ? undefined : opts.sessions.known(pathId)?.holder;
							const runId = held?.runId ?? (holder?.kind === "host" && holder.busy && holder.busy.jobId !== DELIVERY_JOB_ID ? holder.busy.runId : undefined);
							// The same stop as a loop row's: a held turn through its queue, as the page's, with a row
							// and an audit line; a run the lease names before pi-loops says which turn it is, aborted.
							if (runId) opts.stopRun(runId);
							// No redirect: the button's fetch would follow it with the token, and the page reloads itself.
							return (void res.writeHead(204, { "cache-control": "no-store" }).end(), true);
					
						return false;
				};
				const routeRoute = async (): Promise<boolean> => {
							if (!opts.background) return (void json(res, { error: "not found" }, 404), true);
							return (void background(res, opts.background, url.pathname === "/background" ? "html" : "json"), true);
					
						return false;
				};
				const routeConversations = async (): Promise<boolean> => {
							const listed = await conversationList(url.searchParams.get("cwd"), url.searchParams.get("session"));
							return (void json(res, listed.body, listed.status), true);
					
						return false;
				};
				const routeConversationsNew = async (): Promise<boolean> => {
							const b = await inboxBody(req);
							if (!("ok" in b)) return (void json(res, { error: b.error }, b.status), true);
							const done = await newConversation(b.ok);
							return (void json(res, done.body, done.status), true);
					
						return false;
				};
				const routeInbox = async (): Promise<boolean> => {
							const listed = inboxListing(url.searchParams.get("cwd"), url.searchParams.get("session"));
							return (void json(res, listed.body, listed.status), true);
					
						return false;
				};
				const routeActivity = async (): Promise<boolean> => {
							const listed = activityListing(url.searchParams.get("cwd"), url.searchParams.get("session"));
							return (void json(res, listed.body, listed.status), true);
					
						return false;
				};
				const routeAutomation = async (): Promise<boolean> => {
							const listed = automationListing(url.searchParams.get("cwd"), url.searchParams.get("session"));
							return (void json(res, listed.body, listed.status), true);
					
						return false;
				};
				const routeWatch = async (): Promise<boolean> => {
							const listed = watchListing(url.searchParams.get("cwd"), url.searchParams.get("session"));
							return (void json(res, listed.body, listed.status), true);
					
						return false;
				};
				const routeWatchAnswer = async (): Promise<boolean> => {
							const b = await inboxBody(req);
							if (!("ok" in b)) return (void json(res, { error: b.error }, b.status), true);
							const done = await answerWatch(b.ok);
							return (void json(res, done.body, done.status), true);
					
						return false;
				};
				const routeInboxRun = async (): Promise<boolean> => {
							const read = runTranscript(url.searchParams.get("id"));
							return (void json(res, read.body, read.status), true);
					
						return false;
				};
				const routeLoopsStop = async (): Promise<boolean> => {
							const b = await inboxBody(req, LOOPS_BODY_MAX);
							if (!("ok" in b)) return (void json(res, { error: b.error }, b.status), true);
							const done = url.pathname === "/loops/stop" ? stopLoopRun(b.ok) : url.pathname === "/loops/wake" ? clearLoopWake(b.ok) : url.pathname === "/loops/state" ? await setLoopState(b.ok) : url.pathname === "/rules/state" ? await setRuleState(b.ok) : await tuneLoop(b.ok);
							return (void json(res, done.body, done.status), true);
					
						return false;
				};
				const routeRunQueueCancel = async (): Promise<boolean> => {
					const b = await inboxBody(req, LOOPS_BODY_MAX);
					if (!("ok" in b)) return (void json(res, { error: b.error }, b.status), true);
					const done = cancelRunQueue(b.ok);
					return (void json(res, done.body, done.status), true);
				};
				const routeResume = async (): Promise<boolean> => {
							const done = resumeUpgrade(LOOPS_DIR);
							return (void json(res, done.resumed ? { ok: true, held: done.held } : { error: olderRunningLine(done.olderPids) }, done.resumed ? 200 : 409), true);
					
						return false;
				};
				const routeInboxSeen = async (): Promise<boolean> => {
							const b = await inboxBody(req, SEEN_BODY_MAX);
							if (!("ok" in b)) return (void json(res, { error: b.error }, b.status), true);
							const done = markSeenFromPage(b.ok);
							return (void json(res, done.body, done.status), true);
					
						return false;
				};
				const routeInboxClear = async (): Promise<boolean> => {
							const b = await inboxBody(req, SEEN_BODY_MAX);
							if (!("ok" in b)) return (void json(res, { error: b.error }, b.status), true);
							const done = await clearInboxFromPage(b.ok);
							return (void json(res, done.body, done.status), true);
					
						return false;
				};
				const routeInboxClaim = async (): Promise<boolean> => {
							const b = await inboxBody(req);
							if (!("ok" in b)) return (void json(res, { error: b.error }, b.status), true);
							const done = url.pathname === "/inbox/claim" ? await claimFinding(b.ok) : url.pathname === "/inbox/dismiss" ? await dismissFinding(b.ok) : await cancelAnswer(b.ok);
							return (void json(res, done.body, done.status), true);
					
						return false;
				};
								const answerGlobalPart1 = async (): Promise<boolean> => {
	if (!prefixed && url.pathname === "/key" && req.method === "POST") return routeKey();
					if (route === "/preview" && req.method === "POST") return routePreview();
					if (url.pathname.startsWith("/preview/") && req.method === "GET") return routePreview2();
					if (route === "/pair" && req.method === "POST") return routePair();
					if (route === "/stop-turn" && req.method === "POST") return routeStopTurn();
					return false;
				};
				const answerGlobalPart2 = async (): Promise<boolean> => {
					if (view) return routeRoute();
					if (!prefixed && url.pathname === "/conversations" && req.method === "GET") return routeConversations();
					if (!prefixed && url.pathname === "/conversations/new" && req.method === "POST") return routeConversationsNew();
					if (!prefixed && url.pathname === "/inbox" && req.method === "GET") return routeInbox();
					if (!prefixed && url.pathname === "/activity" && req.method === "GET") return routeActivity();
					return false;
				};
				const answerGlobalPart3 = async (): Promise<boolean> => {
					if (!prefixed && url.pathname === "/automation" && req.method === "GET") return routeAutomation();
					if (!prefixed && url.pathname === "/watch" && req.method === "GET") return routeWatch();
					if (!prefixed && url.pathname === "/watch/answer" && req.method === "POST") return routeWatchAnswer();
					if (!prefixed && url.pathname === "/inbox/run" && req.method === "GET") return routeInboxRun();
					if (!prefixed && (url.pathname === "/loops/stop" || url.pathname === "/loops/tune" || url.pathname === "/loops/wake" || url.pathname === "/loops/state" || url.pathname === "/rules/state") && req.method === "POST") return routeLoopsStop();
					return false;
				};
				const answerGlobalPart4 = async (): Promise<boolean> => {
					if (!prefixed && url.pathname === "/resume" && req.method === "POST") return routeResume();
					if (!prefixed && url.pathname === "/inbox/seen" && req.method === "POST") return routeInboxSeen();
					if (!prefixed && url.pathname === "/inbox/clear" && req.method === "POST") return routeInboxClear();
					if (!prefixed && (url.pathname === "/inbox/claim" || url.pathname === "/inbox/dismiss" || url.pathname === "/inbox/cancel") && req.method === "POST") return routeInboxClaim();
					return false;
				};
				const answerGlobalPart5 = async (): Promise<boolean> => {
					if (!prefixed && url.pathname === "/run-queue/cancel" && req.method === "POST") return routeRunQueueCancel();
					return false;
				};
const answerGlobal = async (): Promise<boolean> => {
					if (await answerGlobalPart1()) return true;
					if (await answerGlobalPart2()) return true;
					if (await answerGlobalPart3()) return true;
					if (await answerGlobalPart4()) return true;
					if (await answerGlobalPart5()) return true;
return false;
				};
				if (await answerGlobal()) return;
				if (pathId == null) return void json(res, prefixed ? NO_SUCH : { error: "not found" }, 404);
const mintConvKey = async (): Promise<boolean> => {
					if (route === "/key" && req.method === "POST") {
						// Behind the token, like every post: a key is a way to reach one address without it.
						const b = await body(req);
						const kind = b?.for;
						if (!KEY_KINDS.includes(kind)) return (void json(res, { error: "a key is for events, a file or a preview" }, 400), true);
						if (kind !== "events" && (typeof b.path !== "string" || !b.path)) return (void json(res, { error: `a ${kind} key needs its path` }, 400), true);
						return (void json(res, { key: urlKeys.mint(pathId, kind, kind === "events" ? undefined : b.path) }), true);
					}					return false;
				};
				if (await mintConvKey()) return;
				
				const opened = await conversation(pathId);
				if ("status" in opened) return void json(res, opened.body, opened.status);
				const child = opened.child;
				const touch = () => {
					const key = pool.keyOf(child);
					if (key !== undefined) pool.touch(key);
				};
				touch();
								const routeEvents = async (): Promise<boolean> => {
							// One person, a few tabs; a few conversations. An unbounded set is a way to run this
							// process out of memory.
							if (child.clients.size >= PAGE_STREAMS_PER_CHILD || clients() >= PAGE_STREAMS_TOTAL) return (void json(res, { error: "too many event streams open" }, 429), true);
							res.on("error", guard(opts.log, "stream error", () => child.clients.delete(res)));
							res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
							res.write(": connected\n\n");
							// A browser opened mid-session still needs what already happened. A dialog is replayed only
							// while pi still waits for its answer, with the time it has left: one pi already answered by its
							// timeout would come back with a full countdown, and an approve would go nowhere.
							for (const e of child.backlog) {
								const ask = isDialog(e) ? child.live.pendingAsks.get(e.id) : undefined;
								if (isDialog(e) && !ask) continue;
								const out = ask?.expiresAt === undefined ? e : { ...e, timeout: Math.max(1, ask.expiresAt - Date.now()) };
								res.write(`data: ${JSON.stringify(out)}\n\n`);
							}
							child.clients.add(res);
							const keepAlive = setInterval(
								guard(opts.log, "keep-alive", () => res.write(": ping\n\n")),
								25_000,
							);
							req.on(
								"close",
								guard(opts.log, "stream closed", () => {
									clearInterval(keepAlive);
									child.clients.delete(res);
									touch();
								}),
							);
							return true;
					
						return false;
				};
				const routeHistory = async (): Promise<boolean> => {
							// A terminal holds it: the file, not the page's pi, which keeps the copy it read at its start.
							const holder = child.sessionId ? holderNow(child.sessionId, child) : undefined;
							if (holder?.kind === "terminal" && !holder.mine && child.sessionFile) {
								// Numbered before the read: an event after this number is newer than the transcript.
								const seq = child.eventSeq;
								const read = readHeldConversation(child.sessionFile);
								if (read) {
									viewerMarks.set(child, read.mark);
									return (void json(res, { messages: read.messages, seq, epoch: child.epoch }), true);
								}
							}
							const r = await child.rpc({ type: "get_messages" }, 20_000);
							// The number of the last event that happened before this transcript was taken.
							const seq = child.eventSeq;
							const messages = r?.success ? (r.data?.messages ?? []) : [];
							// The run cards this pi saved are entries, not messages: put back where they were written.
							// Asked fresh, not from the search cache, which can be from before the last card; and not
							// at all for a session too big to parse here (its cards are then not drawn).
							const e = child.entriesReadable() ? await child.rpc({ type: "get_entries" }, 20_000) : undefined;
							const entries = e?.success ? e.data?.entries : undefined;
							return (void json(res, { messages: Array.isArray(entries) && Array.isArray(messages) ? historyWithCards(entries, e.data?.leafId, messages) : messages, seq, epoch: child.epoch }), true);
					
						return false;
				};
				const routePrompt = async (): Promise<boolean> => {
							const { text, images, mode } = await body(req);
							if (!text && !(images ?? []).length) return (void json(res, { success: false, error: "empty prompt" }, 400), true);
							const guard = commandRefusal(text ?? "", child);
							if (guard) return (void json(res, guard, 400), true);
							const message = expandMentions(text ?? "", child.sessionCwd);
							// A command acts on the process and may sit in a dialog for minutes; a steer belongs to
							// the turn that is running. Neither is queued content, so both stay rpc `prompt`: pi
							// runs an extension command at once even while streaming, and queues a steer behind
							// the turn (docs/web-ui-parity.md). pi answers a prompt command when the command has
							// *finished*, and a slash command may wait on a person for as long as a setup script
							// takes to read. Sixty seconds reported that as "timed out" while the command went on
							// to succeed.
							const promptCommand = async (): Promise<boolean> => {
								const patience = mode === "steer" ? undefined : 15 * 60_000;
								const answer = await child.rpc({ type: "prompt", message, streamingBehavior: mode === "steer" ? "steer" : "followUp", ...(images?.length ? { images } : {}) }, patience);
								// A command can change what is loaded (`/reload`): the next chat message is routed on a
								// list asked for after it, not before.
								if (mode !== "steer") child.refreshCommands().catch((err) => opts.log(`pi-loops web: commands: ${errorText(err)}`));
								return (void json(res, answer), true);
							};
							if (message.trimStart().startsWith("/") || mode === "steer") return promptCommand();
							// No pi-loops in this pi (older than the floor, a load error, extensions off): nobody would
							// drain a row, and the ring would reach the model as text. The text goes to pi, as before 0.24.
							if (child.catalog.piLoopsLoaded === undefined || Date.now() - child.catalog.commandsAt > COMMANDS_TTL_MS) await child.refreshCommands();
							if (!child.catalog.piLoopsLoaded) return (void json(res, await child.rpc({ type: "prompt", message, streamingBehavior: "followUp", ...(images?.length ? { images } : {}) })), true);
							// Chat text is a request row (docs/design.md decision 23): it waits in the file, visible and
							// cancellable, until the pi holding the session is idle, survives Esc and pi exiting, and
							// runs in one order with what pi-loops addressed to the conversation. The ring is the bell
							// and the proof of who wrote it; the drain that answers it hands the row over if pi is idle.
							// Owner decision O2: a terminal that holds the session and delivers answers the row. One
							// that holds it and cannot (standing aside, a one-shot run) is passed over: the page's own
							// pi runs the row (src/engine.ts), unless it is the one standing aside, in which case nothing
							// may write into the conversation until it is resumed, and the page says so.
							const queuePersonRow = async (): Promise<boolean> => {
								if (!child.sessionId) await snapshot(child);
								if (!child.sessionId) return (void json(res, { success: false, error: "pi is not running" }, 503), true);
								// The bytes go to a file of their own; what reaches the file is checked here, at the edge.
								const attached = Array.isArray(images) && images.length ? images : undefined;
								if (attached && !attached.every((i) => i && typeof i === "object" && i.type === "image" && typeof i.data === "string" && typeof i.mimeType === "string")) return (void json(res, { success: false, error: "bad image" }, 400), true);
								const row = personRow(randomUUID(), message, attached, { sessionId: child.sessionId, cwd: child.sessionCwd, createdBy: signed(child) });
								requests.append(row, attached);
								const holder = holderNow(child.sessionId, child);
								ring(child, row.id, requestFingerprint(row)).catch((err) => opts.log(`pi-loops web: ring: ${errorText(err)}`));
								const where = holder && !holder.mine && holder.delivers ? { elsewhere: { pid: holder.pid } } : holder?.mine && holder.aside ? { aside: { pid: holder.pid } } : {};
								return (void json(res, { success: true, queued: row.id, ...where }), true);
							};
							return queuePersonRow();
					
						return false;
				};
				const routeModel = async (): Promise<boolean> => {
							// Recorded below, once pi has accepted it.
							// The catalog is rendered as `provider/id`; the command takes the two halves.
							const { model } = await body(req);
							const cut = String(model ?? "").indexOf("/");
							if (cut < 1) return (void json(res, { success: false, error: "model must be provider/id" }, 400), true);
							const answer = await child.rpc({ type: "set_model", provider: model.slice(0, cut), modelId: model.slice(cut + 1) }, 20_000);
							// A different model has a different set of thinking levels; the picker must follow it.
							if (answer?.success) {
								await child.refreshCatalog();
								rememberPref("model", String(model));
							}
							return (void json(res, answer), true);
					
						return false;
				};
				const routeThinking = async (): Promise<boolean> => {
							const { level } = await body(req);
							const answer = await child.rpc({ type: "set_thinking_level", level });
							if (answer?.success) rememberPref("thinking", String(level));
							return (void json(res, answer), true);
					
						return false;
				};
				const routeComplete = async (): Promise<boolean> => {
							const { text } = await body(req);
							return (void json(res, { items: complete(text, child.sessionCwd, child) }), true);
					
						return false;
				};
				const routeFile = async (): Promise<boolean> => {
							const wanted = url.searchParams.get("path") ?? "";
							const file = path.resolve(child.sessionCwd, wanted.startsWith("~/") ? path.join(os.homedir(), wanted.slice(2)) : wanted);
							const root = previewRoot(file, child);
							if (!root) return (void res.writeHead(403).end("outside the session directory and your home directory"), true);
							// A dot segment is where secrets live — .ssh, .env, .claude/.credentials.json — and
							// nothing anybody wants to *look at* begins with one. Checked on the path the filesystem
							// resolves to, not the one that was asked for: membership is decided after symlinks are
							// followed, and a rule applied before them is a rule with a door next to it. A link at
							// ~/Documents/cfg pointing into ~/.config is how that door gets used.
							const real = realpathish(file);
							const rel = path.relative(realpathish(root), real);
							if (rel.split(path.sep).some((seg) => seg.startsWith(".")) || isInsideDir(LOOPS_DIR, file)) {
								return (void res.writeHead(403).end("not a file this previews"), true);
							}
							const type = PREVIEW_TYPES[path.extname(real).toLowerCase()];
							if (!type) return (void res.writeHead(415).end("not a kind of file this previews"), true);
							// Outside the session's own directory, only things one *looks* at. A home directory holds
							// service-account keys named like ordinary JSON and password exports named like ordinary
							// CSV, and neither is a thing anybody previews — while a picture or a page is exactly
							// what an agent leaves in Downloads for a person to open.
							const inSessionDir = isInsideDir(child.sessionCwd, file);
							if (!inSessionDir && !VISUAL_TYPES.has(path.extname(real).toLowerCase())) {
								return (void res.writeHead(415).end("outside the session directory, only pictures, PDFs and pages are shown"), true);
							}
							// Opened once, and everything after this is about that one open file — not about the
							// name, which the session is free to point somewhere else in between.
							// Non-blocking: open(2) on a FIFO with no writer waits for one, and this is the event loop of
							// the process that runs every loop, rule and conversation. A FIFO then opens at once and is
							// refused below as not a file; a regular file reads as it always does.
							let fd;
							try {
								fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
							} catch {
								return (void res.writeHead(404).end("no such file"), true);
							}
							const stat = fs.fstatSync(fd);
							if (!stat.isFile()) {
								fs.closeSync(fd);
								return (void res.writeHead(404).end("not a file"), true);
							}
							if (stat.size > PREVIEW_MAX_BYTES) {
								fs.closeSync(fd);
								return (void res.writeHead(413).end("too big to preview"), true);
							}
							res.writeHead(200, {
								"content-type": type,
								"content-length": stat.size,
								"x-content-type-options": "nosniff",
								"cache-control": "no-store",
								/*
								 * An opaque origin: no cookie of ours is attached to anything it asks for, and it has
								 * no same-origin access to this server. On top of that it may not fetch anything,
								 * which is what stops a page from carrying its contents somewhere else — and scripts
								 * run only for the session's own files. `~/Downloads` is where a browser puts what
								 * the web gave you, and running that under an address you trust is not previewing.
								 */
								"content-security-policy": [
									inSessionDir ? "sandbox allow-scripts" : "sandbox",
									"default-src 'none'",
									"img-src data: blob:",
									"style-src 'unsafe-inline'",
									inSessionDir ? "script-src 'unsafe-inline'" : "script-src 'none'",
									"font-src data:",
								].join("; "),
								// It chooses its own referrer policy otherwise, and this address is our address.
								"referrer-policy": "no-referrer",
								"content-disposition": "inline",
							});
							// A read that fails (a vanished mount, EIO) ends this answer, not the process.
							return (void fs
								.createReadStream(file, { fd })
								.on("error", (err) => {
									opts.log(`pi-loops web: reading ${file}: ${err.message}`);
									res.destroy();
								})
								.pipe(res), true);
					
						return false;
				};
				const routeAbort = async (): Promise<boolean> => {
							return (void json(res, await child.rpc({ type: "abort" })), true);
					
						return false;
				};
				const routeCompact = async (): Promise<boolean> => {
							// What survives compaction is worth steering — "keep the API shapes, drop the search" is
							// the difference between a summary you can work from and one you have to undo. pi takes
							// the instructions the way `/compact <text>` does in the terminal.
							const { instructions } = await body(req);
							const custom = String(instructions ?? "").trim();
							return (void json(res, await child.rpc({ type: "compact", ...(custom ? { customInstructions: custom.slice(0, 2000) } : {}) }, 300_000)), true);
					
						return false;
				};
				const routeSessions = async (): Promise<boolean> => {
							await snapshot(child); // whichever file pi is writing now is what the list is anchored to
							return (void json(res, { sessions: child.listSessionsHere(), dir: child.sessionsDir() }), true);
					
						return false;
				};
				const routeSessionNew = async (): Promise<boolean> => {
							await snapshot(child);
							const answer = await child.swapSession(child.newSessionPath());
							// The pool re-keys the child to the new id and its pages are told, before this answers. The
							// answer carries the id too: the page moves on it before it reloads (src/web/page.js swap).
							await snapshot(child);
							return (void json(res, { ...answer, sessionId: child.sessionId }), true);
					
						return false;
				};
				const routeSessionSwitch = async (): Promise<boolean> => {
							const { file } = await body(req);
							await snapshot(child);
							// The list this came from is the only place it may point: a path from the browser is not
							// a reason to open a file anywhere on the disk, and `switch_session` on something that is
							// not a session is how you get an empty session written over it.
							const wanted = typeof file === "string" ? path.resolve(file) : "";
							const match = child.listSessionsHere().find((s) => path.resolve(s.file) === wanted);
							if (!match) return (void json(res, { success: false, error: "no session of this project has that path" }, 400), true);
							// One child per conversation: a conversation open in another child is opened there.
							const other = typeof match.id === "string" ? pool.get(match.id) : undefined;
							if (other && other !== child) return (void json(res, { success: false, error: "that conversation is already open in the page", url: `/c/${encodeURIComponent(match.id)}/` }, 409), true);
							// The resolved path, which is the one that was checked: pi's cwd is not this process's,
							// so a relative path would be checked here and opened somewhere else.
							const answer = await child.swapSession(path.resolve(match.file), { restoreModel: true });
							await snapshot(child);
							return (void json(res, { ...answer, sessionId: child.sessionId }), true);
					
						return false;
				};
				const routeQueueClear = async (): Promise<boolean> => {
							// Match the chat badge even when a scheduled turn has yet to reach admission.
							const sid = child.sessionId;
							if (sid && child.catalog.piLoopsLoaded !== false) {
								for (const row of conversationRows(requests.list(sid))) if (row.kind === "input") {
									requests.append(cancelRow(sid, { id: row.id }, "person", signed(child)));
								}
								ring(child).catch((err) => opts.log(`pi-loops web: ring: ${errorText(err)}`));
							}
							return (void json(res, await child.rpc({ type: "clear_queue" })), true);
					
						return false;
				};
				// The id of a queued row from the body, or the error answered: no pi-loops means nobody drains
				// rows, and a bad id or a session pi has not started yet has no queue to name.
				const queuedRowId = async (): Promise<{ id: string; sid: string } | undefined> => {
					const { id } = await body(req);
					if (child.catalog.piLoopsLoaded === false) return (void json(res, { success: false, error: NO_PI_LOOPS }, 400), undefined);
					if (!PAGE_ID.test(id ?? "") || !child.sessionId) return (void json(res, { success: false, error: "bad id" }, 400), undefined);
					return { id, sid: child.sessionId };
				};
				const routeQueueSendHere = async (): Promise<boolean> => {
							// A message of this page nobody took (`untaken`): out of the queue, audited, and sent to the
							// pi behind this page over rpc `prompt`, as every message went before 0.24. Removed here
							// rather than by a cancel row, since the point is that nobody is draining the rows.
							const queued = await queuedRowId();
							if (queued === undefined) return true;
							const { id, sid } = queued;
							const row = requests.list(sid).find((r) => r.id === id && r.kind === "input" && r.source === "person" && mine(r, child));
							if (!row) return (void json(res, { success: false, error: "not queued" }, 404), true);
							const holder = holderNow(sid, child);
							if (holder?.mine && holder.aside) return (void json(res, { success: false, error: "this page's pi shows an older copy of this conversation and reads it again once it is idle; send it then" }, 409), true);
							const images = imagesOf(row);
							// The check and the removal are one critical section: a holder that stamps the row handed
							// over in between keeps it, and this answers 409 instead of answering the message twice.
							const taken = requests.removeIf(sid, row.id, (r) => r.handed_at === undefined && mine(r, child));
							if (taken.outcome !== "removed") return (void json(res, { success: false, error: taken.outcome === "kept" ? "already handed to pi" : "not queued" }, taken.outcome === "kept" ? 409 : 404), true);
							audit.appendAudit({ cwd: row.payload?.cwd ?? "", type: "request", traceId: row.id, state: "cancelled", sourceLabel: row.source, eventLabel: sid, details: { session_id: sid, kind: row.kind, sent: "over rpc, from the page" } });
							return (void json(res, await child.rpc({ type: "prompt", message: row.payload?.text ?? "", streamingBehavior: "followUp", ...(images.length ? { images } : {}) })), true);
					
						return false;
				};
				const routeQueueCancel = async (): Promise<boolean> => {
							// A cancel is a row too: the holder removes the queued row and audits it, whoever holds the
							// session. Discarding a message a previous page left behind is the same request.
							const queued = await queuedRowId();
							if (queued === undefined) return true;
							const { id, sid } = queued;
							const chat = conversationRows(requests.list(sid));
							if (!chat.some((row) => row.id === id && row.kind === "input")) {
								return (void json(res, { success: false, error: "not queued" }, 404), true);
							}
							requests.append(cancelRow(sid, { id }, "person", signed(child)));
							ring(child).catch((err) => opts.log(`pi-loops web: ring: ${errorText(err)}`));
							return (void json(res, { success: true }), true);
					
						return false;
				};
				const routeQueueSend = async (): Promise<boolean> => {
							// A message a previous page left queued ("not sent before pi stopped") becomes this page's,
							// under the lock, and is rung for. Only a person row: the ring is what makes a row believed as
							// typed here, and the page owns no other kind.
							const queued = await queuedRowId();
							if (queued === undefined) return true;
							const { id, sid } = queued;
							const person = (row: any) => row.kind === "input" && row.source === "person" && row.id === id;
							if (requests.list(sid).some(person)) requests.update(sid, id, { created_by: signed(child) });
							const row = requests.list(sid).find(person);
							if (!row) return (void json(res, { success: false, error: "not queued" }, 404), true);
							ring(child, row.id, requestFingerprint(row)).catch((err) => opts.log(`pi-loops web: ring: ${errorText(err)}`));
							return (void json(res, { success: true, sent: row.id }), true);
					
						return false;
				};
				const routeTriggerImmediate = async (): Promise<boolean> => {
							// "Run now" on a job. pi-loops exposes it as a command, and a command is a prompt here.
							const { id } = await body(req);
							if (!PAGE_ID.test(id ?? "")) return (void json(res, { success: false, error: "bad id" }, 400), true);
							const command = id.startsWith("dyn-") ? `/triggers run ${id}` : `/cron run ${id}`;
							return (void json(res, await child.rpc({ type: "prompt", message: command })), true);
					
						return false;
				};
				const routeStats = async (): Promise<boolean> => {
							// The cost, and the context gauge the terminal footer shows.
							const r = await child.rpc({ type: "get_session_stats" }, 20_000);
							return (void json(res, r?.success ? r.data : { error: r?.error }), true);
					
						return false;
				};
				const routeFind = async (): Promise<boolean> => {
							// Find. `get_entries` is the whole tree, so this searches abandoned branches and
							// pre-compaction history too, which is exactly what you want when looking for something
							// you remember saying.
							const { q } = await body(req);
							const needle = String(q ?? "").toLowerCase();
							if (needle.length < 2) return (void json(res, { hits: [] }), true);
							const r = await child.cachedEntries();
							const hits = [];
							for (const e of r?.success ? (r.data?.entries ?? []) : []) {
								const m = e?.message;
								if (!m) continue;
								const text = typeof m.content === "string" ? m.content : (m.content ?? []).map((c: any) => c.text ?? c.thinking ?? "").join(" ");
								const at = text.toLowerCase().indexOf(needle);
								if (at === -1) continue;
								hits.push({ role: m.role, when: e.timestamp, excerpt: text.slice(Math.max(0, at - 60), at + 140) });
								if (hits.length >= 50) break;
							}
							return (void json(res, { hits }), true);
					
						return false;
				};
				const routeUndo = async (): Promise<boolean> => {
							// Undo: fork from the last user message on this branch. pi hands back its text, so
							// the prompt returns to the composer rather than being lost.
							const r = await child.cachedEntries();
							if (!r?.success) return (void json(res, { success: false, error: r?.error ?? "cannot read the session" }, 500), true);
							const entries = r.data?.entries ?? [];
							const last = [...entries].reverse().find((e) => e?.type === "message" && e.message?.role === "user");
							if (!last) return (void json(res, { success: false, error: "nothing to undo" }, 400), true);
							const forked = await child.rpc({ type: "fork", entryId: last.id }, 30_000);
							child.entriesCache = { at: 0, value: undefined }; // the branch moved under us
							return (void json(res, forked), true);
					
						return false;
				};
				const routeShare = async (): Promise<boolean> => {
							// pi-loops' command does the rendering, the redaction and the confirmation; its dialog
							// reaches the browser as an extension_ui_request like every other approval. It blocks on
							// that dialog, so this must not sit on a short timeout waiting for an answer.
							const { public: isPublic } = await body(req);
							if (!child.catalog.commandList.some((c) => c.name === "session-share")) return (void json(res, { success: false, error: "pi-loops is not loaded in this session" }, 400), true);
							return (void json(res, await child.rpc({ type: "prompt", message: isPublic ? "/session-share --public" : "/session-share" }, 600_000)), true);
					
						return false;
				};
				const routeExport = async (): Promise<boolean> => {
							// Save. pi writes the HTML itself; this only reports where it landed. Where it landed is
							// the point of the feedback, and pi's answer is the bare filename it wrote — resolved
							// against the session's cwd here, so the row can say the directory and link the artifact.
							const r = await child.rpc({ type: "export_html" }, 60_000);
							if (r?.success && r.data && typeof (r.data as { path?: unknown }).path === "string") {
								const wrote = (r.data as { path: string }).path;
								const abs = path.isAbsolute(wrote) ? wrote : path.resolve(child.sessionCwd, wrote);
								const home = os.homedir();
								(r.data as { display?: string }).display = abs.startsWith(home + path.sep) ? `~${abs.slice(home.length)}` : abs;
							}
							return (void json(res, r), true);
					
						return false;
				};
				const routeUiResponse = async (): Promise<boolean> => {
							// Named fields only: spreading the body would let the caller set `type` and write any
							// command it liked to pi's stdin through a route that is meant to answer a dialog.
							const { id, value, confirmed, cancelled } = await body(req);
							if (typeof id !== "string" || !id) return (void json(res, { error: "id required" }, 400), true);
							child.live.pendingAsks.delete(id);
							const answer: Record<string, unknown> = { type: "extension_ui_response", id };
							if (cancelled === true) answer.cancelled = true;
							else if (typeof confirmed === "boolean") answer.confirmed = confirmed;
							else if (value !== undefined) answer.value = String(value);
							child.writeToPi(`${JSON.stringify(answer)}\n`);
							return (void json(res, { ok: true }), true);
					
						return false;
				};
				const routeRpc = async (): Promise<boolean> => {
							// Escape hatch: anything in pi's protocol this UI has not grown a button for yet.
							const command = await body(req);
							const type = String(command?.type ?? "");
							if (OWN_ROUTES.has(type)) return (void json(res, { success: false, error: `${type} has a route of its own` }, 400), true);
							if (NO_ROUTE_AT_ALL.has(type)) return (void json(res, { success: false, error: `${type} would replace the session the attached browsers are watching; switch sessions with /switch_session` }, 400), true);
							return (void json(res, await child.rpc(command)), true);
					
						return false;
				};
								const answerConversationPart1 = async (): Promise<boolean> => {
	if (route === "/events" && req.method === "GET") return routeEvents();
					if (route === "/state" && req.method === "GET") return (void json(res, await snapshot(child)), true);
					if (route === "/history" && req.method === "GET") return routeHistory();
					if (route === "/prompt" && req.method === "POST") return routePrompt();
					if (route === "/model" && req.method === "POST") return routeModel();
					if (route === "/thinking" && req.method === "POST") return routeThinking();
					return false;
				};
				const answerConversationPart2 = async (): Promise<boolean> => {
					if (route === "/complete" && req.method === "POST") return routeComplete();
					if (route === "/file" && req.method === "GET") return routeFile();
					if (route === "/abort" && req.method === "POST") return routeAbort();
					if (route === "/compact" && req.method === "POST") return routeCompact();
					if (route === "/sessions" && req.method === "GET") return routeSessions();
					return false;
				};
				const answerConversationPart3 = async (): Promise<boolean> => {
					if (route === "/session/new" && req.method === "POST") return routeSessionNew();
					if (route === "/session/switch" && req.method === "POST") return routeSessionSwitch();
					if (route === "/queue/clear" && req.method === "POST") return routeQueueClear();
					if (route === "/queue/send-here" && req.method === "POST") return routeQueueSendHere();
					if (route === "/queue/cancel" && req.method === "POST") return routeQueueCancel();
					return false;
				};
				const answerConversationPart4 = async (): Promise<boolean> => {
					if (route === "/queue/send" && req.method === "POST") return routeQueueSend();
					if (route === "/trigger/immediate" && req.method === "POST") return routeTriggerImmediate();
					if (route === "/stats" && req.method === "GET") return routeStats();
					if (route === "/find" && req.method === "POST") return routeFind();
					if (route === "/undo" && req.method === "POST") return routeUndo();
					return false;
				};
				const answerConversationPart5 = async (): Promise<boolean> => {
					if (route === "/share" && req.method === "POST") return routeShare();
					if (route === "/export" && req.method === "POST") return routeExport();
					if (route === "/ui-response" && req.method === "POST") return routeUiResponse();
					if (route === "/rpc" && req.method === "POST") return routeRpc();
					return false;
				};
const answerConversation = async (): Promise<boolean> => {
					if (await answerConversationPart1()) return true;
					if (await answerConversationPart2()) return true;
					if (await answerConversationPart3()) return true;
					if (await answerConversationPart4()) return true;
					if (await answerConversationPart5()) return true;
return false;
				};
				if (await answerConversation()) return;
				json(res, { error: "not found" }, 404);
			} catch (err: any) {
				json(res, { error: errorText(err) }, 500);
			}
		}),
	);

	/**
	 * This project's latest rule check, from the tail of `triggers-audit.jsonl`. Checks run in the
	 * background, so their results no longer reach this session, where the "last check" line came from.
	 */
	function lastCheckIn(cwd: string) {
		for (const r of tailRecords(audit.auditFile, 64 * 1024).reverse()) {
			if (r.type === "trigger_result" && r.sourceLabel === "local:dynamic" && r.state !== "running" && typeof r.cwd === "string" && sameProject(r.cwd, cwd)) return { state: String(r.state), at: r.ts ?? r.at };
		}
		return undefined;
	}

	/**
	 * The records in the last `bytes` of a JSONL file, oldest first: the first line of the tail is
	 * usually cut and the last may be torn, and neither is a record. 256 KB of the run log is more than
	 * a day of a 15-minute loop.
	 */
	function tailRecords(file: string, bytes = 256 * 1024): any[] {
		let text = "";
		try {
			const fd = fs.openSync(file, "r");
			try {
				const size = fs.fstatSync(fd).size;
				const len = Math.min(size, bytes);
				const buf = Buffer.alloc(len);
				fs.readSync(fd, buf, 0, len, size - len);
				text = buf.toString("utf8");
			} finally {
				fs.closeSync(fd);
			}
		} catch {
			return []; // not written yet
		}
		return text.split("\n").flatMap((line) => {
			try {
				const r = JSON.parse(line);
				return r && typeof r === "object" && !Array.isArray(r) ? [r] : [];
			} catch {
				return []; // a cut or torn line
			}
		});
	}

	/**
	 * What this page's pi knows about who runs which plain job, as `/cron` asks it (src/job-owner.ts):
	 * a live lease names the process holding a conversation (a terminal, the page's pi, pi-loops
	 * answering in it), and a closed conversation whose file pi-loops knows runs in the background.
	 */
	function pageOwnerView(currentSession: string | undefined, pid: number | undefined, paused: string | undefined): OwnerView {
		const holder = (id: string) => {
			if (parseLane(id)?.kind !== "conversation") return undefined;
			const lease = leaseOf(id);
			return lease?.holder && holderAlive(lease.holder) ? lease.holder : undefined;
		};
		const own = currentSession ? holder(currentSession) : undefined;
		return {
			sessionId: currentSession,
			holdsOwn: !own || own.pid === pid,
			standsAside: pid !== undefined && own?.pid === pid && own.aside === true,
			holderOf: (id) => holder(id)?.pid,
			holderKind: (id) => {
				const h = holder(id);
				return h && holderKind(h);
			},
			hostRuns: (id) => parseLane(id)?.kind === "conversation" && hostMayHold(leases, id, (sessionId) => pool.has(sessionId)),
			...(paused ? { hostPaused: paused } : {}),
		};
	}

	const port = () => (server.address() as AddressInfo | null)?.port ?? PORT;
	const api: PageServer = {
		url: () => pageLocalUrl(HOST_BIND, port()),
		port,
		newPairCode,
		openKeyFor,
		openFileFor,
		clients,
		close: () => {
			server.close();
			for (const key of [...openKeys.keys()]) dropOpenKey(key);
		},
	};
	return new Promise((resolve) => {
		server.on("error", guard(opts.log, "listen", opts.onListenError));
		server.listen(PORT, HOST_BIND, () => resolve(api));
	});
}
