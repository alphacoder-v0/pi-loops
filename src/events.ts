import { newId } from "./id.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { withFileLockSync, writeFileAtomic, appendLines } from "./lock.ts";
import { stamp } from "./schedule.ts";

export const EVENTS_ROTATE_BYTES = 2_000_000;

export type EventSource = `mcp:${string}` | `gate:${string}`;
export type ReceiverKind = "background" | "window";

export interface RawEvent {
	id: string;
	received_at: string;
	seq: number;
	source: EventSource;
	receiver: { pid: number; kind: ReceiverKind };
	project?: string;
	delivery?: "sub_agent" | "inject_summary" | "inject_and_run";
	raw: string;
}

export class EventLog {
	private readonly file: string;
	private readonly older: string;
	private readonly lock: string;
	private readonly counter: string;
	private readonly maxBytes: number;
	private readonly kind: ReceiverKind;
	private readonly keep: () => ReadonlySet<string>;

	constructor(dir: string, kind: ReceiverKind, opts: { maxBytes?: number; keep?: () => ReadonlySet<string> } = {}) {
		this.kind = kind;
		this.keep = opts.keep ?? (() => new Set());
		this.file = path.join(dir, "events.jsonl");
		this.older = path.join(dir, "events.1.jsonl");
		this.lock = path.join(dir, "events.lock");
		this.counter = path.join(dir, "events.seq");
		this.maxBytes = opts.maxBytes ?? EVENTS_ROTATE_BYTES;
	}

	append(source: EventSource, raw: string, receipt: Pick<RawEvent, "project" | "delivery"> = {}): RawEvent {
		return withFileLockSync(this.lock, () => {
			const seq = this.lastSeq() + 1;
			writeFileAtomic(this.counter, `${seq}\n`);
			const event: RawEvent = {
				id: newId("evt"),
				received_at: stamp(),
				seq,
				source,
				receiver: { pid: process.pid, kind: this.kind },
				...(receipt.project !== undefined ? { project: receipt.project } : {}),
				...(receipt.delivery !== undefined ? { delivery: receipt.delivery } : {}),
				raw,
			};
			const line = `${JSON.stringify(event)}\n`;
			let size = 0;
			try {
				size = fs.statSync(this.file).size;
			} catch (err: any) {
				if (err?.code !== "ENOENT") throw err;
			}
			if (size > 0 && size + Buffer.byteLength(line, "utf8") > this.maxBytes) {
				const kept = this.keep();
				const carried = kept.size ? readEvents(this.file).filter((e) => kept.has(e.id)) : [];
				fs.renameSync(this.file, this.older);
				size = 0;
				if (carried.length) {
					const text = carried.map((e) => `${JSON.stringify(e)}\n`).join("");
					fs.appendFileSync(this.file, text, "utf8");
					size = Buffer.byteLength(text, "utf8");
				}
			}
			appendLines(this.file, line);
			return event;
		});
	}

	lastSeq(): number {
		let text: string | undefined;
		try {
			text = fs.readFileSync(this.counter, "utf8");
		} catch (err: any) {
			if (err?.code !== "ENOENT") throw err;
		}
		const last = Number(text?.trim());
		if (text !== undefined && Number.isSafeInteger(last) && last >= 0) return last;
		return this.all().reduce((max, e) => Math.max(max, e.seq), 0);
	}

	after(seq: number, ms: number): RawEvent[] {
		return this.all().filter((e) => e.seq > seq && Date.parse(e.received_at) >= ms).sort((a, b) => a.seq - b.seq);
	}

	since(ms: number): RawEvent[] {
		return this.all().filter((e) => Date.parse(e.received_at) >= ms);
	}

	get(id: string): RawEvent | undefined {
		return this.all().find((e) => e.id === id);
	}

	newest(): RawEvent[] {
		const at = (e: RawEvent) => Date.parse(e.received_at) || 0;
		return this.all().sort((a, b) => b.seq - a.seq || at(b) - at(a));
	}

	private all(): RawEvent[] {
		const seen = new Set<string>();
		return [...readEvents(this.older), ...readEvents(this.file)].filter((e) => !seen.has(e.id) && seen.add(e.id));
	}
}


function readEvents(file: string): RawEvent[] {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (err: any) {
		if (err?.code === "ENOENT") return [];
		throw err;
	}
	const out: RawEvent[] = [];
	for (const line of text.split("\n")) {
		if (!line) continue;
		try {
			const event = JSON.parse(line);
			if (typeof event?.id === "string" && typeof event.raw === "string") out.push(Number.isSafeInteger(event.seq) && event.seq >= 0 ? event : { ...event, seq: 0 });
		} catch {
			/* A torn line: a crash cut an append short. The events around it are whole. */
		}
	}
	return out;
}
