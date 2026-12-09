import * as fs from "node:fs";
import * as path from "node:path";
import { type AnswerWrite, type AskFields, keptByRotation, readAskFields, screenAskFields, screenWords, answerOpen } from "./ask.ts";
import type { LaneId } from "./lane.ts";
import { type LockOptions, withFileLock, withFileLockSync, writeFileAtomic, appendLines } from "./lock.ts";
import { INBOX_TEXT_MAX_CHARS, type FindingKind, capChars } from "./protocol.ts";
import { redact, screenText } from "./redact.ts";
import { isId, newId } from "./id.ts";
import { stamp } from "./schedule.ts";
import { laneTranscripts } from "./session-head.ts";

export type InboxStatus = "new" | "claimed" | "dismissed";

export const INBOX_ROTATE_BYTES = 1_000_000;

export interface InboxEntry {
	id: string;
	created_at: string;
	status: InboxStatus;
	kind: FindingKind;
	source: string;
	run_id: string;
	cwd: string;
	text: string;
	verified: boolean | null;
	dismiss_reason: string | null;
	job_id?: string;
	session_id?: string;
	claimed_by?: string;
	claimed_at?: string;
	verified_reason?: string;
	dismissed_at?: string;
	transcript?: string;
	transcript_id?: string;
	undelivered?: true;
	lane?: LaneId;
	ask?: AskFields["ask"];
	answered_by?: AskFields["answered_by"];
	answer?: AskFields["answer"];
	re?: string;
}

export const FINDING_FIELDS = ["id", "created_at", "status", "kind", "source", "run_id", "cwd", "text", "verified", "dismiss_reason"] as const;

export type NewFinding = Omit<InboxEntry, "id" | "created_at" | "status" | "kind" | "verified" | "dismiss_reason" | "answered_by" | "answer"> & Partial<Pick<InboxEntry, "kind" | "verified">>;

export type Sync<T> = T extends PromiseLike<unknown> ? never : T;

export interface InboxSection {
	list(): readonly InboxEntry[];
	find(id: string): InboxEntry | undefined;
	write(change: AnswerWrite, ...more: AnswerWrite[]): InboxEntry;
	fileOnce(entry: NewFinding, id: string): InboxEntry;
}

export const UNDER_INBOX_LOCK: LockOptions = { timeoutMs: 5_000 };

type Line =
	| { raw: string; stored?: undefined }
	| {
			raw: string;
			stored: InboxEntry;
			rest?: Record<string, unknown>;
			changed?: true;
	  };
type FindingLine = Extract<Line, { stored: InboxEntry }>;
const isFindingLine = (line: Line): line is FindingLine => line.stored !== undefined;

export function isListed(e: Pick<InboxEntry, "status" | "id" | "text">): boolean {
	return e.status === "new" && e.id !== "" && e.text !== "";
}

export class Inbox {
	readonly file: string;
	private readonly lockPath: string;

	constructor(dir: string) {
		this.file = path.join(dir, "inbox.jsonl");
		this.lockPath = path.join(dir, "inbox.lock");
	}

	append(entry: NewFinding): Promise<InboxEntry>;
	append(entry: NewFinding, opts: { unlessRepeat: true }): Promise<InboxEntry | undefined>;
	async append(entry: NewFinding, opts: { unlessRepeat?: true } = {}): Promise<InboxEntry | undefined> {
		const full = this.build(entry);
		fs.mkdirSync(path.dirname(this.file), { recursive: true });
		return withFileLock(this.lockPath, () => {
			if (opts.unlessRepeat && full.job_id !== undefined && this.lines().filter(isFindingLine).some(({ stored: e }) => e.status === "new" && e.job_id === full.job_id && e.kind === full.kind && e.text === full.text)) return undefined;
			this.write(full);
			return screenFinding(full);
		});
	}

	async appendOnce(entry: NewFinding, key: { run_id: string; source: string } | { run_id: string; source: string; session_id: string | undefined }, opts: { unlessRepeat?: boolean } = {}): Promise<InboxEntry> {
		const full = this.build(entry);
		const source = capChars(key.source, LABEL_MAX_CHARS);
		fs.mkdirSync(path.dirname(this.file), { recursive: true });
		return withFileLock(this.lockPath, () => {
			const all = this.lines().filter(isFindingLine);
			const there = all.find(({ stored: e }) => e.run_id === key.run_id && e.source === source && (!("session_id" in key) || e.session_id === key.session_id));
			if (there) return screenFinding(there.stored);
			const latest = opts.unlessRepeat ? all.filter(({ stored: e }) => e.status === "new" && e.job_id === full.job_id && e.cwd === full.cwd && e.source === full.source).at(-1) : undefined;
			if (latest && latest.stored.text === full.text) return screenFinding(latest.stored);
			this.write(full);
			return screenFinding(full);
		});
	}

	async fileOnce(entry: NewFinding, id: string): Promise<InboxEntry> {
		if (!isId("inb", id)) throw new Error(`not a finding id: ${JSON.stringify(id)}`);
		return this.section((tx) => tx.fileOnce(entry, id));
	}

	async section<T>(fn: (tx: InboxSection) => Sync<T>): Promise<T> {
		fs.mkdirSync(path.dirname(this.file), { recursive: true });
		return withFileLock(this.lockPath, () => fn(this.openSection()));
	}

	sectionSync<T>(fn: (tx: InboxSection) => Sync<T>): T {
		fs.mkdirSync(path.dirname(this.file), { recursive: true });
		return withFileLockSync(this.lockPath, () => fn(this.openSection()));
	}

	private openSection(): InboxSection {
		let lines = this.lines();
		const lineOf = (id: string): FindingLine | undefined => lines.filter(isFindingLine).find((l) => l.stored.id === id);
		const find = (id: string): InboxEntry | undefined => lineOf(id)?.stored;
		const rotated = (): void => {
			const kept = this.rotate(() => lines);
			if (kept) lines = kept;
		};
		return {
			list: () => lines.flatMap(({ stored }) => (stored ? [stored] : [])),
			find,
			write: (change, ...more) => {
				const changes = [change, ...more];
				const targets = changes.map((c) => {
					const target = lineOf(c.id);
					if (!target) throw new Error(`no finding ${c.id} to write`);
					return target;
				});
				let appended = false;
				changes.forEach((c, i) => {
					const target = targets[i];
					Object.assign(target.stored, c.set);
					for (const key of c.unset ?? []) delete target.stored[key];
					target.changed = true;
					if (c.beside && !find(c.beside.id)) {
						lines.push({ raw: "", stored: this.build(c.beside.entry, c.beside.id), changed: true });
						appended = true;
					}
				});
				this.rewrite(lines);
				if (appended) rotated();
				return screenFinding(targets[0].stored);
			},
			fileOnce: (entry, id) => {
				if (!isId("inb", id)) throw new Error(`not a finding id: ${JSON.stringify(id)}`);
				const there = find(id);
				if (there) return screenFinding(there);
				const stored = this.build(entry, id);
				const raw = JSON.stringify(stored);
				appendLines(this.file, `${raw}\n`);
				lines.push({ raw, stored });
				rotated();
				return screenFinding(stored);
			},
		};
	}

	private build(entry: NewFinding, id = newId("inb")): InboxEntry {
		return {
			id,
			created_at: stamp(),
			status: "new",
			kind: entry.kind ?? "news",
			source: capChars(entry.source, LABEL_MAX_CHARS),
			run_id: entry.run_id,
			cwd: entry.cwd,
			text: capChars(entry.text.replace(/\s+/g, " "), INBOX_TEXT_MAX_CHARS),
			verified: entry.verified ?? null,
			dismiss_reason: null,
			job_id: entry.job_id,
			claimed_by: entry.claimed_by,
			verified_reason: entry.verified_reason,
			dismissed_at: entry.dismissed_at,
			...(entry.session_id === undefined ? {} : { session_id: entry.session_id }),
			...(entry.transcript === undefined ? {} : { transcript: entry.transcript }),
			...(entry.transcript_id === undefined ? {} : { transcript_id: entry.transcript_id }),
			...(entry.undelivered ? { undelivered: true as const } : {}),
			...(entry.lane === undefined ? {} : { lane: entry.lane }),
			...(entry.ask === undefined ? {} : { ask: entry.ask }),
			...(entry.re === undefined ? {} : { re: entry.re }),
		};
	}

	private write(full: InboxEntry): void {
		appendLines(this.file, `${JSON.stringify(full)}\n`);
		this.rotate(() => this.lines());
	}

	private rotate(read: () => Line[]): Line[] | undefined {
		try {
			if (fs.statSync(this.file).size < INBOX_ROTATE_BYTES) return undefined;
			const lines = read();
			const now = Date.now();
			const droppable = lines.flatMap(({ stored }) => (stored && !keptByRotation(stored, now) ? [stored] : []));
			const drop = Math.floor(droppable.length / 2);
			if (drop === 0) return undefined;
			const dropped = new Set(droppable.slice(0, drop));
			const kept = lines.filter(({ stored }) => !stored || !dropped.has(stored));
			this.rewrite(kept);
			return kept;
		} catch {
			return undefined;
		}
	}

	list(keep?: (stored: InboxEntry) => boolean): InboxEntry[] {
		return this.lines(false).flatMap(({ stored }) => (stored && (!keep || keep(stored)) ? [screenFinding(stored)] : []));
	}

	private lines(withRest = true): Line[] {
		let text: string;
		try {
			text = fs.readFileSync(this.file, "utf8");
		} catch (err: any) {
			if (err?.code === "ENOENT") return [];
			throw err;
		}
		const out: Line[] = [];
		for (const raw of text.split("\n")) {
			if (!raw.trim()) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(raw);
			} catch {
				/* a corrupt line: kept as raw text, read as nothing */
			}
			const stored = readFinding(parsed);
			out.push(stored ? { raw, stored, ...(withRest ? { rest: unread(parsed as Record<string, unknown>, stored) } : {}) } : { raw });
		}
		return out;
	}

	listNew(): InboxEntry[] {
		const fresh = this.list().filter(isListed);
		return [...fresh.filter((e) => e.kind === "checkpoint"), ...fresh.filter((e) => e.kind !== "checkpoint")];
	}

	pinnedTranscripts(of: string | { job: string } | { lane: LaneId }, dir: string): Set<string> {
		const mine = typeof of === "string" ? (e: InboxEntry) => e.job_id === of : "job" in of ? (e: InboxEntry) => e.job_id === of.job : (e: InboxEntry) => e.lane === of.lane;
		const open = (e: InboxEntry) => e.status === "new" || answerOpen(e);
		const pinned = this.list().filter((e) => mine(e) && open(e));
		const ids = pinned.flatMap((e) => (e.ask ? (e.ask.session_id ?? []) : (e.transcript_id ?? [])));
		const named = pinned.flatMap((e) => (!(e.ask ? e.ask.session_id : e.transcript_id) && e.transcript ? [path.resolve(e.transcript)] : []));
		const there = ids.length ? laneTranscripts(dir) : new Map<string, string | undefined>();
		return new Set([...ids.flatMap((id) => (there.get(id) ? [path.resolve(there.get(id)!)] : [])), ...named]);
	}

	newCount(): number {
		try {
			return this.listNew().length;
		} catch {
			return 0;
		}
	}

	decisionCount(): number {
		try {
			return this.listNew().filter((e) => e.kind === "checkpoint").length;
		} catch {
			return 0;
		}
	}

	private rewrite(lines: Line[]): void {
		writeFileAtomic(this.file, lines.map((l) => (l.stored && l.changed ? findingLine(l.stored, l.rest) : l.raw)).join("\n") + (lines.length ? "\n" : ""));
	}
}

function readFinding(raw: any): InboxEntry | undefined {
	if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !isId("inb", raw.id)) return undefined;
	const str = (...keys: string[]): string | undefined => {
		for (const k of keys) if (typeof raw[k] === "string") return raw[k];
		return undefined;
	};
	const status = str("status");
	return {
		id: raw.id,
		created_at: str("created_at", "createdAt") ?? "",
		status: status === "claimed" || status === "dismissed" ? status : "new",
		kind: raw.kind === "checkpoint" ? "checkpoint" : "news",
		source: str("source") ?? "",
		run_id: str("run_id", "trace_id", "runId") ?? "",
		cwd: str("cwd") ?? "",
		text: str("text") ?? "",
		verified: typeof raw.verified === "boolean" ? raw.verified : null,
		dismiss_reason: str("dismiss_reason") ?? null,
		job_id: str("job_id", "jobId"),
		session_id: str("session_id", "sessionId"),
		claimed_by: str("claimed_by", "claimedBy"),
		...(typeof raw.claimed_at === "string" ? { claimed_at: raw.claimed_at } : {}),
		verified_reason: str("verified_reason", "verifiedReason"),
		dismissed_at: str("dismissed_at"),
		transcript: str("transcript"),
		...(typeof raw.transcript_id === "string" ? { transcript_id: raw.transcript_id } : {}),
		...(raw.undelivered === true ? { undelivered: true as const } : {}),
		...(typeof raw.lane === "string" ? { lane: raw.lane } : {}),
		...readAskFields(raw),
		...(typeof raw.re === "string" && isId("inb", raw.re) ? { re: raw.re } : {}),
	};
}

const LABEL_MAX_CHARS = 80;

export function screenedJobId(stored: Pick<InboxEntry, "job_id">): string | undefined {
	return stored.job_id === undefined ? undefined : screenWords(stored.job_id, LABEL_MAX_CHARS);
}

export function screenFinding(stored: InboxEntry): InboxEntry {
	const words = screenWords;
	return {
		...stored,
		source: words(stored.source, LABEL_MAX_CHARS),
		text: words(stored.text, INBOX_TEXT_MAX_CHARS),
		dismiss_reason: stored.dismiss_reason === null ? null : words(stored.dismiss_reason, INBOX_TEXT_MAX_CHARS),
		...(stored.job_id === undefined ? {} : { job_id: screenedJobId(stored) }),
		...(stored.verified_reason === undefined ? {} : { verified_reason: capChars(redact(screenText(stored.verified_reason)), INBOX_TEXT_MAX_CHARS) }),
		...screenAskFields(stored),
	};
}

const OLDER_KEYS: ReadonlySet<string> = new Set(["createdAt", "trace_id", "runId", "jobId", "sessionId", "claimedBy", "verifiedReason"]);

function unread(raw: Record<string, unknown>, entry: InboxEntry): Record<string, unknown> | undefined {
	const known = entry as unknown as Record<string, unknown>;
	const rest = Object.entries(raw).filter(([key]) => known[key] === undefined && !OLDER_KEYS.has(key));
	return rest.length ? Object.fromEntries(rest) : undefined;
}

function findingLine(entry: InboxEntry, rest: Record<string, unknown> | undefined): string {
	const { answer, ...fields } = entry;
	const out: Record<string, unknown> = { ...fields };
	if (answer !== undefined) out.answer = answer.state === "unreadable" ? answer.raw : answer;
	for (const [key, value] of Object.entries(rest ?? {})) if (out[key] === undefined) out[key] = value;
	return JSON.stringify(out);
}

export function inProject(entries: InboxEntry[], cwd: string, sameProject: (a: string, b: string) => boolean): InboxEntry[] {
	return entries.filter((e) => belongsToProject(e, cwd, sameProject));
}

export function belongsToProject(entry: InboxEntry, cwd: string, sameProject: (a: string, b: string) => boolean): boolean {
	return !entry.cwd || sameProject(entry.cwd, cwd);
}

export function resolveInboxRef(entries: InboxEntry[], ref: string, opts?: { ordinals?: boolean }): InboxEntry | undefined {
	const trimmed = ref.trim();
	if (!trimmed) return undefined;
	if (/^\d+$/.test(trimmed)) return opts?.ordinals ? entries[Number(trimmed) - 1] : undefined;
	const matches = entries.filter((e) => e.id === trimmed || e.id.startsWith(trimmed));
	return matches.length === 1 ? matches[0] : undefined;
}
