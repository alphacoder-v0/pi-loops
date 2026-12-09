import { createHash } from "node:crypto";
import { hex32 } from "./id.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import type { RestoredRow } from "./ask.ts";
import { type ConversationId, type Lane, type LaneId, laneFileName, parseLane } from "./lane.ts";
import { type LockOptions, withFileLockSync, writeFileAtomic, appendLines } from "./lock.ts";
import type { PushDecision } from "./push.ts";
import { errorText } from "./error-text.ts";

export interface ImageContent {
	type: "image";
	data: string;
	mimeType: string;
}

export interface ImageRef {
	type: "image";
	mimeType: string;
	sha256: string;
}

export function imageRef(image: ImageContent): ImageRef {
	return { type: "image", mimeType: image.mimeType, sha256: createHash("sha256").update(image.data).digest("hex") };
}

export type RequestKind = "input" | "stop" | "cancel";
export type RequestMode = "attended" | "unattended" | "none";
export type RequestSource =
	| `cron:${string}`
	| `cron-run:${string}`
	| `wake:${string}`
	| `rule:${string}`
	| `push:${string}`
	| `check:${string}`
	| "goal"
	| "answer"
	| `recipe:${string}`
	| "new-trigger"
	| "person"
	| "cli"
	| "window";

interface RowBase {
	v: 3;
	line?: 2;
	id: string;
	lane: LaneId;
	kind: RequestKind;
	source: RequestSource;
	mode: RequestMode;
	wake?: "turn" | "append";
	payload?: {
		text: string;
		images?: ImageRef[];
		cwd: string;
		tools?: string[];
		builtin_tools?: string[];
		slot?: string;
		catch_up?: true;
		requested_by?: string;
		finding?: string;
		woken?: string[];
		woken_ids?: string[];
		events?: string[];
		rules?: string[];
		prechecked?: string[];
		seen?: { rule: string; digest: string; at: string }[];
	};
	target?: { id: string } | { current: true; started_before: string };
	collapse_key?: string;
	collapsed_slot?: string;
	skipped?: number;
	created_at: string;
	created_by: { pid: number; instance: string; procStart?: string; version: string; left?: string };
	not_before?: string;
	attempts: number;
	last_error?: string;
	waiting?: string;
	handed_at?: string;
}

export interface UnclaimedRow extends RowBase {
	run?: undefined;
}

export interface ClaimedRow extends RowBase {
	kind: "input";
	run: { id: string; pid: number; procStart?: string; started_at: string };
}

declare const listed: unique symbol;
export type Listed = ClaimedRow["run"] & { readonly [listed]: true };

export type Row = UnclaimedRow | ClaimedRow;

export type Taken = { outcome: "removed" | "kept"; row: Row } | { outcome: "missing" };

const ROW_VERSION = 3;
const KINDS: ReadonlySet<string> = new Set<RequestKind>(["input", "stop", "cancel"]);

export function parseRow(line: string): Row | undefined {
	return readLine(line)?.row;
}

function readLine(line: string): { row: Row; version: 2 | 3 } | undefined {
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (!value || typeof value !== "object") return undefined;
	const parsed = value as Record<string, unknown>;
	const lane = parsed.v === ROW_VERSION ? parsed.lane : parsed.v === 2 ? parsed.session_id : undefined;
	if ((parsed.v !== ROW_VERSION && parsed.v !== 2) || typeof parsed.id !== "string" || typeof lane !== "string" || typeof parsed.kind !== "string" || !KINDS.has(parsed.kind)) return undefined;
	const row = (parsed.v === 2 ? (({ session_id: _, ...rest }) => ({ ...rest, v: ROW_VERSION, lane }))(parsed) : parsed) as Partial<Row>;
	if (typeof row.source !== "string" || typeof row.mode !== "string") return undefined;
	const by = row.created_by as unknown as Record<string, unknown> | undefined;
	if (!by || typeof by !== "object" || typeof by.pid !== "number" || typeof by.instance !== "string" || (by.left !== undefined && typeof by.left !== "string")) return undefined;
	if (row.payload !== undefined && (!row.payload || typeof row.payload !== "object" || typeof row.payload.text !== "string")) return undefined;
	const images = row.payload?.images as unknown;
	if (images !== undefined && (!Array.isArray(images) || !images.every((i) => !!i && typeof i === "object" && typeof (i as ImageRef).mimeType === "string" && typeof (i as ImageRef).sha256 === "string"))) return undefined;
	if (typeof row.created_at !== "string" || (row.handed_at !== undefined && typeof row.handed_at !== "string")) return undefined;
	for (const list of [row.payload?.woken, row.payload?.woken_ids, row.payload?.events, row.payload?.rules, row.payload?.prechecked] as unknown[]) if (list !== undefined && (!Array.isArray(list) || !list.every((s) => typeof s === "string"))) return undefined;
	const seen = row.payload?.seen as unknown;
	if (seen !== undefined && (!Array.isArray(seen) || !seen.every((x) => x && typeof x === "object" && typeof x.rule === "string" && typeof x.digest === "string" && typeof x.at === "string"))) return undefined;
	const target = row.target as unknown;
	if (target !== undefined && !(target && typeof target === "object" && (typeof (target as { id?: unknown }).id === "string" || ((target as { current?: unknown }).current === true && typeof (target as { started_before?: unknown }).started_before === "string")))) return undefined;
	const run = (row as { run?: unknown }).run as Record<string, unknown> | null | undefined;
	if (run !== undefined && (parsed.v === 2 || row.kind !== "input" || !run || typeof run !== "object" || typeof run.id !== "string" || typeof run.pid !== "number" || typeof run.started_at !== "string" || (run.procStart !== undefined && typeof run.procStart !== "string"))) return undefined;
	const { line: _line, ...version3 } = row;
	return { row: { ...version3, ...(parsed.v === 2 ? { line: 2 } : {}), attempts: typeof row.attempts === "number" ? row.attempts : 0 } as Row, version: parsed.v === 2 ? 2 : 3 };
}

function rowLine(row: Row, version: 2 | 3 = ROW_VERSION): string {
	const { line: _line, ...withoutLine } = row;
	if (version === ROW_VERSION) return JSON.stringify(withoutLine);
	const { v: _, lane, ...rest } = withoutLine;
	return JSON.stringify({ v: 2, session_id: lane, ...rest });
}

export class RequestStore {
	readonly dir: string;

	constructor(dir: string) {
		this.dir = dir;
	}

	file(lane: LaneId): string {
		return path.join(this.dir, "requests", `${laneFileName(lane)}.jsonl`);
	}

	private lockPath(lane: LaneId): string {
		return path.join(this.dir, "requests", `${laneFileName(lane)}.lock`);
	}

	imageFile(lane: LaneId, rowId: string): string {
		return path.join(this.dir, "requests", `${laneFileName(lane)}.${hex32(rowId)}.images.json`);
	}

	private lines(lane: LaneId): Array<{ raw: string; row?: Row; version?: 2 | 3 }> {
		let data: string;
		try {
			if (!fs.lstatSync(this.file(lane)).isFile()) return [];
			data = fs.readFileSync(this.file(lane), "utf8");
		} catch {
			return [];
		}
		return data
			.split("\n")
			.filter((raw) => raw.length > 0)
			.map((raw) => {
				const read = readLine(raw);
				return read?.row.lane === lane ? { raw, row: read.row, version: read.version } : { raw };
			});
	}

	append(row: UnclaimedRow, images?: ImageContent[]): void {
		const imageFile = images?.length ? this.imageFile(row.lane, row.id) : undefined;
		if (imageFile) writeFileAtomic(imageFile, JSON.stringify(images));
		try {
			withFileLockSync(this.lockPath(row.lane), () => this.appendLocked(row));
		} catch (err) {
			if (imageFile) fs.rmSync(imageFile, { force: true });
			throw err;
		}
	}

	sweepImages(now = Date.now(), olderThanMs = 60_000): string[] {
		const dir = path.join(this.dir, "requests");
		let names: string[];
		try {
			names = fs.readdirSync(dir);
		} catch {
			return [];
		}
		const live = new Set<string>();
		for (const lane of this.sessions()) for (const row of this.list(lane)) if (row.payload?.images?.length) live.add(this.imageFile(lane, row.id));
		const removed: string[] = [];
		for (const name of names) {
			if (!/^[^/]+\.[0-9a-f]{32}\.images\.json$/.test(name)) continue;
			const file = path.join(dir, name);
			if (live.has(file)) continue;
			try {
				if (now - fs.statSync(file).mtimeMs < olderThanMs) continue;
				fs.rmSync(file);
				removed.push(file);
			} catch {
				/* gone meanwhile, or not ours to remove: the next sweep looks again */
			}
		}
		return removed;
	}

	images(row: Row): ImageContent[] {
		const refs = row.payload?.images ?? [];
		if (!refs.length) return [];
		let value: unknown;
		try {
			value = JSON.parse(fs.readFileSync(this.imageFile(row.lane, row.id), "utf8"));
		} catch (err: any) {
			throw new Error(`the images of request ${row.id} cannot be read: ${errorText(err)}`);
		}
		const images = Array.isArray(value) ? (value as Array<Partial<ImageContent>>) : [];
		const same = images.length === refs.length && refs.every((ref, i) => typeof images[i]?.data === "string" && images[i].mimeType === ref.mimeType && imageRef(images[i] as ImageContent).sha256 === ref.sha256);
		if (!same) throw new Error(`the images of request ${row.id} are not the ones it was written with`);
		return images.map((image) => ({ type: "image", data: image.data!, mimeType: image.mimeType! }));
	}

	appendIfAbsent(row: UnclaimedRow | RestoredRow, opts: { collapse?: boolean; done?: (queued: Row) => boolean } = {}, lock?: LockOptions): boolean {
		return withFileLockSync(this.lockPath(row.lane), () => {
			const queued = this.lines(row.lane);
			if (queued.some(({ row: q }) => q?.id === row.id)) return false;
			if (opts.collapse && row.collapse_key !== undefined && queued.some(({ row: q }) => q?.kind === "input" && q.collapse_key === row.collapse_key && !opts.done?.(q))) return false;
			this.appendLocked(row);
			return true;
		}, lock);
	}

	collapse(lane: LaneId, id: string, slot: string, overlap = false, lock?: LockOptions): "counted" | "counted-before" | "missing" {
		let result: "counted" | "counted-before" | "missing" = "missing";
		this.rewrite(lane, (lines) => lines.map(({ raw, row, version }) => {
			if (!row || row.id !== id) return { raw, row };
			if (row.collapsed_slot !== undefined && Date.parse(row.collapsed_slot) >= Date.parse(slot)) {
				result = "counted-before";
				return { raw, row };
			}
			result = "counted";
			return { raw: rowLine({ ...row, collapsed_slot: slot, ...(overlap && row.run ? { skipped: (row.skipped ?? 0) + 1 } : {}) }, version), row };
		}), lock);
		return result;
	}

	addFollowup(lane: LaneId, followup: { readonly id: string; readonly note: string }, write: { readonly row: UnclaimedRow } | { readonly onto: string }, pending: () => boolean, lock?: LockOptions): "wrote" | "added" | "there" | "gone" | "missing" {
		let result: "wrote" | "added" | "there" | "gone" | "missing" = "missing";
		this.rewrite(lane, (lines) => {
			if (lines.some(({ row }) => row?.id === followup.id || row?.payload?.woken_ids?.includes(followup.id))) {
				result = "there";
				return lines;
			}
			if (!pending()) {
				result = "gone";
				return lines;
			}
			if ("row" in write) {
				result = "wrote";
				return [...lines, { raw: rowLine(write.row) }];
			}
			return lines.map(({ raw, row, version }) => {
				if (!row || row.id !== write.onto || row.run || row.kind !== "input" || !row.payload) return { raw, row };
				result = "added";
				return { raw: rowLine({ ...row, payload: { ...row.payload, woken: [...row.payload.woken ?? [], followup.note], woken_ids: [...row.payload.woken_ids ?? [], followup.id] } }, version), row };
			});
		}, lock);
		return result;
	}

	writePush(lane: LaneId, decide: (rows: readonly Row[]) => PushDecision, lock?: LockOptions): PushDecision {
		let decision = { kind: "there" } as PushDecision;
		this.rewrite(lane, (lines) => {
			const decided = decide(lines.flatMap(({ row }) => (row ? [row] : [])));
			decision = decided;
			if (decided.kind === "queued") return [...lines.filter(({ row }) => !decided.drop || row?.id !== decided.drop.id), { raw: rowLine(decided.row) }];
			if (decided.kind !== "replaced") return lines;
			return lines.map(({ raw, row, version }) => {
				if (!row?.payload || row.id !== decided.rowId) return { raw, row };
				return { raw: rowLine({ ...row, payload: { ...row.payload, events: [decided.event] } }, version), row };
			});
		}, lock);
		if (decision.kind === "queued" && decision.drop) fs.rmSync(this.imageFile(lane, decision.drop.id), { force: true });
		return decision;
	}

	private appendLocked(row: UnclaimedRow | RestoredRow): void {
		const file = this.file(row.lane);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		appendLines(file, `${rowLine(row)}\n`);
	}

	list(lane: LaneId): Row[] {
		return this.lines(lane).flatMap(({ row }) => (row ? [row] : []));
	}

	remove(lane: LaneId, ids: Iterable<string>, lock?: LockOptions): void {
		const gone = new Set(ids);
		this.rewrite(lane, (lines) => lines.filter(({ row }) => !row || !gone.has(row.id)), lock);
		for (const id of gone) fs.rmSync(this.imageFile(lane, id), { force: true });
	}

	update(lane: LaneId, id: string, patch: Partial<Pick<Row, "attempts" | "not_before" | "last_error" | "created_by" | "handed_at" | "waiting">> & { run?: undefined }, lock?: LockOptions): boolean {
		let found = false;
		this.rewrite(lane, (lines) =>
			lines.map(({ raw, row, version }) => {
				if (!row || row.id !== id) return { raw, row };
				found = true;
				return { raw: rowLine({ ...row, ...patch }, version), row };
			}),
			lock,
		);
		return found;
	}

	claim(lane: LaneId, id: string, run: Listed, lock?: LockOptions): boolean {
		let claimed = false;
		this.rewrite(lane, (lines) =>
			lines.map(({ raw, row }) => {
				if (!row || row.id !== id || row.run || row.kind !== "input") return { raw, row };
				claimed = true;
				const { skipped: _skipped, ...fresh } = row;
				return { raw: rowLine({ ...fresh, kind: "input", run }), row };
			}),
			lock,
		);
		return claimed;
	}

	removeIf(lane: LaneId, id: string, when: (row: Row) => boolean, lock?: LockOptions): Taken {
		let result = { outcome: "missing" } as Taken;
		this.rewrite(lane, (lines) =>
			lines.filter(({ row }) => {
				if (!row || row.id !== id) return true;
				result = when(row) ? { outcome: "removed", row } : { outcome: "kept", row };
				return result.outcome !== "removed";
			}),
			lock,
		);
		if (result.outcome === "removed") fs.rmSync(this.imageFile(lane, id), { force: true });
		return result;
	}

	private rewrite(lane: LaneId, change: (lines: Array<{ raw: string; row?: Row; version?: 2 | 3 }>) => Array<{ raw: string }>, lock?: LockOptions): void {
		const file = this.file(lane);
		withFileLockSync(this.lockPath(lane), () => {
			const remaining = change(this.lines(lane));
			if (remaining.length) writeFileAtomic(file, `${remaining.map(({ raw }) => raw).join("\n")}\n`);
			else fs.rmSync(file, { force: true });
		}, lock);
	}

	private queues(): Lane[] {
		let names: string[];
		try {
			names = fs.readdirSync(path.join(this.dir, "requests"));
		} catch {
			return [];
		}
		return names.flatMap((f) => {
			const lane = f.endsWith(".jsonl") ? parseLane(f.slice(0, -".jsonl".length)) : undefined;
			return lane ? [lane] : [];
		});
	}

	sessions(): ConversationId[] {
		return this.queues().flatMap((lane) => (lane.kind === "conversation" ? [lane.id] : []));
	}

	lanes(): Array<Exclude<Lane, { kind: "conversation" }>> {
		return this.queues().flatMap((lane) => (lane.kind === "conversation" ? [] : [lane]));
	}
}
