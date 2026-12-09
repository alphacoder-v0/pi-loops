import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { holderDelivers, holderKind, type LeaseHolder, type SessionLease, sessionFileName } from "./lease.ts";
import { stamp } from "./schedule.ts";
import { headerId, previewText, readSessionHead, type SessionHead } from "./session-head.ts";
import { readWaitingGoal, sameSessionFile } from "./session-goal.ts";

export type HolderKind = "terminal" | "page" | "background" | "none";

export interface ConversationRow {
	sessionId: string;
	cwd: string;
	title?: string;
	lastActivityAt: string;
	holder: HolderKind;
	delivers: boolean;
	open: boolean;
	needsYou: number;
	goalWaiting?: true;
	queued: number;
}

export interface ProjectRow {
	cwd: string;
	label: string;
	lastActivityAt?: string;
	conversations: number;
}

export type HeadReader = (file: string) => SessionHead | undefined;
export type IdReader = (file: string) => string | undefined;

export interface RowReaders {
	lease(sessionId: string): Partial<Pick<SessionLease, "holder" | "cwd">> | undefined;
	alive(holder: LeaseHolder): boolean;
	open(sessionId: string): boolean;
	needsYou(): ReadonlyMap<string, number>;
	queued(sessionId: string): number;
	projectCwds(): readonly string[];
}

export const ROW_CAP = 500;
export const DIR_ENTRIES_CAP = 2000;
export const HEAD_CACHE_CAP = 2000;
export const TITLE_CHARS = 60;
export const ID_CACHE_CAP = 20_000;
export const MISS_CAP = 1000;

export function plainText(text: string): string {
	return String(text ?? "")
		.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
		.replace(/\u001b[[(][0-9;?]*[ -/]*[@-~]/g, "")
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
		.replace(/[\u202a-\u202e\u2066-\u2069]/g, "");
}

export function projectArgs(cwd: string, candidates: ReadonlyArray<{ cwd?: string; at: number; args: readonly string[] }>): string[] {
	const best = candidates.filter((c) => c.cwd === cwd && c.args.length > 0).sort((a, b) => (b.at || 0) - (a.at || 0))[0];
	return best ? withoutConversation(best.args) : [];
}

const CONVERSATION_ARGS = new Set(["--session", "--session-id", "--fork", "--session-dir", "--name", "-n", "--export"]);
const CONVERSATION_FLAGS = new Set(["--continue", "-c", "--resume", "-r", "--no-session", "--approve", "-a"]);

function withoutConversation(args: readonly string[]): string[] {
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (CONVERSATION_FLAGS.has(a)) continue;
		if (CONVERSATION_ARGS.has(a)) {
			i++;
			continue;
		}
		if ([...CONVERSATION_ARGS].some((k) => k.startsWith("--") && a.startsWith(`${k}=`))) continue;
		out.push(a);
	}
	return out;
}

function lruGet<K, V>(map: Map<K, V>, key: K): V | undefined {
	const v = map.get(key);
	if (v !== undefined) {
		map.delete(key);
		map.set(key, v);
	}
	return v;
}
function lruSet<K, V>(map: Map<K, V>, key: K, v: V, cap: number): void {
	map.delete(key);
	map.set(key, v);
	while (map.size > cap) map.delete(map.keys().next().value as K);
}

export function holderOf(lease: Partial<Pick<SessionLease, "holder">> | undefined, alive: (h: LeaseHolder) => boolean, openInPage: boolean): { kind: HolderKind; pid?: number; delivers: boolean } {
	const h = lease?.holder;
	if (h && alive(h)) {
		const own = holderKind(h);
		const kind: HolderKind = own === "host" ? "background" : own;
		return { kind, pid: h.pid, delivers: holderDelivers(h) };
	}
	return openInPage ? { kind: "page", delivers: true } : { kind: "none", delivers: false };
}

export function titleOf(head: Pick<SessionHead, "name" | "first"> | undefined): string | undefined {
	const text = plainText(head?.name ?? "").trim() || plainText(head?.first ?? "").trim();
	return text ? previewText(text, TITLE_CHARS) : undefined;
}

export function projectLabel(cwd: string, home: string = os.homedir()): string {
	if (home && home !== "/" && (cwd === home || cwd.startsWith(home + path.sep))) return `~${cwd.slice(home.length)}`;
	return cwd;
}

interface SessionFile {
	file: string;
	stat: fs.Stats;
}

interface Project {
	dirs: string[];
	lastMs: number;
	files: number;
}

export type ProjectScan = ReadonlyMap<string, Project>;

export class ConversationIndex {
	private readonly heads = new Map<string, { stat: fs.Stats; head: SessionHead | undefined; goalWaiting?: Promise<boolean | undefined> }>();
	private readonly ids = new Map<string, string | null>();
	private readonly misses = new Map<string, { mtimeMs: number; ids: Set<string> }>();
	private readonly sessionsRoot: string | undefined;
	private readonly read: HeadReader;
	private readonly leaseFiles: () => readonly string[];
	private readonly readId: IdReader;
	scans = 0;

	constructor(sessionsRoot: string | undefined, read: HeadReader = (file) => readSessionHead(file), leaseFiles: () => readonly string[] = () => [], readId: IdReader = headerId) {
		this.sessionsRoot = sessionsRoot;
		this.read = read;
		this.leaseFiles = leaseFiles;
		this.readId = readId;
	}

	private head(f: SessionFile): SessionHead | undefined {
		const have = lruGet(this.heads, f.file);
		if (have && sameSessionFile(have.stat, f.stat)) return have.head;
		const head = this.read(f.file);
		lruSet(this.heads, f.file, { stat: f.stat, head }, HEAD_CACHE_CAP);
		return head;
	}

	private goalWaiting(f: SessionFile): Promise<boolean | undefined> {
		const cached = this.heads.get(f.file);
		if (!cached || !sameSessionFile(cached.stat, f.stat)) return readWaitingGoal(f.file, f.stat);
		cached.goalWaiting ??= readWaitingGoal(f.file, f.stat).then((waiting) => {
			if (waiting === undefined) delete cached.goalWaiting;
			return waiting;
		});
		return cached.goalWaiting;
	}

	private idOf(f: SessionFile): string | undefined {
		const head = this.heads.get(f.file);
		if (head && sameSessionFile(head.stat, f.stat)) return head.head?.id;
		const have = lruGet(this.ids, f.file);
		if (have !== undefined) return have ?? undefined;
		const id = this.readId(f.file);
		if (id !== undefined) lruSet(this.ids, f.file, id, ID_CACHE_CAP);
		return id;
	}

	private dirs(): string[] {
		if (this.sessionsRoot === undefined) {
			return [...new Set(this.leaseFiles().filter((f) => typeof f === "string" && path.isAbsolute(f)).map((f) => path.dirname(f)))];
		}
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(this.sessionsRoot, { withFileTypes: true });
		} catch {
			return [];
		}
		return entries
			.slice(0, DIR_ENTRIES_CAP)
			.filter((e) => e.isDirectory())
			.map((e) => path.join(this.sessionsRoot as string, e.name));
	}

	private files(dir: string): SessionFile[] {
		let names: string[];
		try {
			names = fs.readdirSync(dir);
		} catch {
			return [];
		}
		const out: SessionFile[] = [];
		for (const name of names.slice(0, DIR_ENTRIES_CAP)) {
			if (!name.endsWith(".jsonl")) continue;
			const file = path.join(dir, name);
			let st: fs.Stats;
			try {
				st = fs.lstatSync(file);
			} catch {
				continue;
			}
			if (st.isFile()) out.push({ file, stat: st });
		}
		return out.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
	}

	scan(): ProjectScan {
		this.scans++;
		const out = new Map<string, Project>();
		for (const dir of this.dirs()) {
			const files = this.files(dir);
			let cwd: string | undefined;
			for (const f of files.slice(0, 5)) {
				cwd = this.head(f)?.cwd || undefined;
				if (cwd) break;
			}
			if (!cwd) continue;
			const have = out.get(cwd);
			const lastMs = files[0]?.stat.mtimeMs ?? 0;
			if (have) {
				have.dirs.push(dir);
				have.lastMs = Math.max(have.lastMs, lastMs);
				have.files += files.length;
			} else out.set(cwd, { dirs: [dir], lastMs, files: files.length });
		}
		return out;
	}

	projects(readers: Pick<RowReaders, "projectCwds">, scanned: ProjectScan = this.scan()): ProjectRow[] {
		const rows: ProjectRow[] = [...scanned].sort((a, b) => b[1].lastMs - a[1].lastMs).map(([cwd, p]) => ({ cwd, label: projectLabel(cwd), lastActivityAt: stamp(p.lastMs), conversations: p.files }));
		const extra = [...new Set(readers.projectCwds().filter((c) => typeof c === "string" && c !== "" && !scanned.has(c)))].sort();
		return [...rows, ...extra.map((cwd) => ({ cwd, label: projectLabel(cwd), conversations: 0 }))];
	}

	async rows(cwd: string, readers: RowReaders, scanned: ProjectScan = this.scan()): Promise<{ rows: ConversationRow[]; more: number } | undefined> {
		const project = scanned.get(cwd);
		if (!project) return readers.projectCwds().includes(cwd) ? { rows: [], more: 0 } : undefined;
		const files = project.dirs.flatMap((dir) => this.files(dir)).sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
		const needsYou = readers.needsYou();
		const seen = new Set<string>();
		const rows: ConversationRow[] = [];
		const goals: Promise<void>[] = [];
		let at = 0;
		for (; at < files.length && rows.length < ROW_CAP; at++) {
			const f = files[at];
			const head = this.head(f);
			if (!head || seen.has(head.id)) continue;
			seen.add(head.id);
			const open = readers.open(head.id);
			const title = titleOf(head);
			const holder = holderOf(readers.lease(head.id), readers.alive, open);
			const row: ConversationRow = {
				sessionId: head.id,
				cwd,
				...(title !== undefined ? { title } : {}),
				lastActivityAt: stamp(f.stat.mtimeMs),
				holder: holder.kind,
				delivers: holder.delivers,
				open,
				needsYou: needsYou.get(head.id) ?? 0,
				queued: readers.queued(head.id),
			};
			rows.push(row);
			goals.push(this.goalWaiting(f).then((waiting) => {
				if (waiting) row.goalWaiting = true;
			}));
			if (goals.length === 8) {
				await Promise.all(goals);
				goals.length = 0;
			}
		}
		await Promise.all(goals);
		return { rows, more: files.length - at };
	}

	byId(id: string): { sessionFile: string; cwd: string } | undefined {
		try {
			sessionFileName(id);
		} catch {
			return undefined;
		}
		const dirs = this.dirs();
		const found = (f: SessionFile) => {
			const head = this.head(f);
			return head?.id === id && head.cwd ? { sessionFile: f.file, cwd: head.cwd } : undefined;
		};
		const listed = new Map<string, SessionFile[]>();
		const filesOf = (dir: string) => {
			if (!listed.has(dir)) listed.set(dir, this.files(dir));
			return listed.get(dir) as SessionFile[];
		};
		for (const dir of dirs) {
			let names: string[];
			try {
				names = fs.readdirSync(dir).slice(0, DIR_ENTRIES_CAP);
			} catch {
				continue;
			}
			if (!names.some((n) => n.endsWith(".jsonl") && n.includes(id))) continue;
			for (const f of filesOf(dir)) if (path.basename(f.file).includes(id)) {
				const hit = found(f);
				if (hit) return hit;
			}
		}
		for (const dir of dirs) {
			let mtimeMs: number;
			try {
				mtimeMs = fs.statSync(dir).mtimeMs;
			} catch {
				continue;
			}
			const missed = this.misses.get(dir);
			if (missed && missed.mtimeMs === mtimeMs && missed.ids.has(id)) continue;
			for (const f of filesOf(dir)) if (this.idOf(f) === id) {
				const hit = found(f);
				if (hit) return hit;
			}
			const keep = missed && missed.mtimeMs === mtimeMs ? missed : { mtimeMs, ids: new Set<string>() };
			if (keep.ids.size >= MISS_CAP) keep.ids.clear();
			keep.ids.add(id);
			this.misses.set(dir, keep);
		}
		return undefined;
	}
}
