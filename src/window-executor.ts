import type { ExtensionAPI, ExtensionContext, InputEvent, ToolCallEventResult, formatDimensionNote, resizeImage } from "@earendil-works/pi-coding-agent";
import * as path from "node:path";
import { conversationOrigin, plainOf } from "./answer-lanes.ts";
import type { AnswerExecutor, AnswerStart, Answers, MeetOutcome } from "./answers.ts";
import { answerPrompt, canonicalJson, isAnswerRow, limitNames, narrowCap, type ResolvedCap } from "./ask.ts";
import { heldCap } from "./background-executor.ts";
import { type Executor, type ExecutorView, type Producer, type TurnSent, proofOf, landed, modeOf, queuedTriggeredTurn, requestFingerprint, sameProducer, type Proof, claimAlive , type Gone, answerClaimLive, plainRunId } from "./engine.ts";
import type { JobClock } from "./clock.ts";
import { AUTOMATION_TOOLS, type GuardDeps, type GuardPolicy, type GuardSeat, type GuardSeed, GuardSeats, guardCall } from "./guard.ts";
import type { Inbox } from "./inbox.ts";
import { type Lane, parseLane } from "./lane.ts";
import { type LeaseBinding, type ProcessProbe, systemProbe, writerAlive } from "./lease.ts";
import { PI_BUILTIN_TOOL_NAMES } from "./mcp.ts";
import { type RowMark, TURN_TYPE, type TurnDetails, markDetails, markFor, markOn, turnOn, withMark } from "./mark.ts";
import { previewRedacted } from "./redact.ts";
import type { ClaimedRow, ImageContent, RequestMode, RequestStore, Row, UnclaimedRow } from "./requests.ts";
import { type RunList, STOPPED_BY_PERSON } from "./run-list.ts";
import { defaultLoopsDir } from "./config.ts";
import type { LoopJob, RunRecord } from "./store.ts";
import { stamp } from "./schedule.ts";
import { shortSessionId } from "./session-head.ts";
import { type PersonSlot, type Slot, type TurnSlot, answerTurnEnd, claimOf, personInput, settleSlots } from "./window-claim.ts";
import { errorText } from "./error-text.ts";

export type CurrentTurn = { kind: "row"; id: string; mode: RequestMode; tools?: readonly string[]; builtinTools?: readonly string[] } | { kind: "person" };

export type RowCap = CurrentTurn & { kind: "row" };

export function unattendedTurn(current: CurrentTurn | undefined): current is RowCap {
	return current?.kind === "row" && current.mode === "unattended";
}

export function triggeredTurnLine(ctx: Pick<ExtensionContext, "hasUI" | "ui"> | undefined, runId: string, idle: boolean): void {
	if (!ctx?.hasUI) return;
	ctx.ui.notify(idle ? `running triggered turn (trace ${runId.slice(0, 8)})` : queuedTriggeredTurn(runId), "info");
}

export function producerAlive(row: Pick<Row, "created_by" | "created_at">, probe: ProcessProbe = systemProbe): boolean {
	const by = row.created_by;
	return by.left === undefined && writerAlive(by.pid, by.procStart, row.created_at, probe);
}

export function showsTriggeredTurnLine(source: Row["source"]): boolean {
	return source.startsWith("cron:") || source.startsWith("cron-run:") || source.startsWith("push:");
}

type WindowCtx = Pick<ExtensionContext, "isIdle" | "mode" | "sessionManager" | "hasUI" | "ui" | "abort" | "hasPendingMessages">;

type WindowBinding = Pick<LeaseBinding, "here" | "hold" | "letGo"> & Partial<Pick<LeaseBinding, "otherHolderDelivers">>;

const noImages = (row: Row): ImageContent[] => {
	throw new Error(`request ${row.id} has images and this window has no way to read them`);
};

export interface ImageResizer {
	resizeImage: typeof resizeImage;
	formatDimensionNote: typeof formatDimensionNote;
}

const noResizer: ImageResizer = {
	resizeImage: () => Promise.reject(new Error("this window has no way to resize a request's images")),
	formatDimensionNote: () => undefined,
};

async function withResizedImages(text: string, images: readonly ImageContent[], resizer: ImageResizer): Promise<TurnContent> {
	const sent: ImageContent[] = [];
	const notes: string[] = [];
	for (const image of images) {
		const mimeType = supportedImageType(image.mimeType);
		if (!mimeType) {
			notes.push("[Image omitted: could not be converted to a supported inline image format.]");
			continue;
		}
		const resized = await resizer.resizeImage(Buffer.from(image.data, "base64"), mimeType);
		if (!resized) {
			notes.push("[Image omitted: could not be resized below the inline image size limit.]");
			continue;
		}
		sent.push({ type: "image", data: resized.data, mimeType: resized.mimeType });
		const note = resizer.formatDimensionNote(resized);
		if (note) notes.push(note);
	}
	return [{ type: "text", text: notes.length ? `${text}\n\n${notes.join("\n")}` : text }, ...sent];
}

function supportedImageType(mimeType: string): string | undefined {
	const base = mimeType.split(";")[0]?.trim().toLowerCase();
	if (base === "image/jpg") return "image/jpeg";
	return base === "image/png" || base === "image/jpeg" || base === "image/gif" || base === "image/webp" ? base : undefined;
}

type TurnContent = string | [{ type: "text"; text: string }, ...ImageContent[]];

function userTextOf(message: unknown): string | undefined {
	const value = message as { role?: unknown; content?: unknown } | undefined;
	if (!value || value.role !== "user") return undefined;
	const content = value.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	const text = (content.find((part) => part?.type === "text") as { text?: unknown } | undefined)?.text;
	return typeof text === "string" ? text : "";
}

const generation = (row: Pick<Row, "id" | "created_at">): string => JSON.stringify([row.id, row.created_at]);
const rowOf = (mark: RowMark): Pick<Row, "id" | "created_at"> => ({ id: mark.id, created_at: mark.at });
const inFlight = (slot: Slot): boolean => slot.whose === "append" || (slot.whose === "turn" && !slot.left) || (slot.whose === "person" && slot.phase.is !== "refused");

export class WindowExecutor implements Executor {
	private readonly pi: Pick<ExtensionAPI, "sendMessage" | "sendUserMessage">;
	private readonly binding: WindowBinding;
	private readonly ctx: () => WindowCtx | undefined;
	private slots: Slot[] = [];
	private readonly gone = new Map<string, Gone>();
	private running: ExecutorView["running"];
	private readonly rows: () => Row[];
	private readonly producedRows = new Map<string, string>();
	private current: CurrentTurn | undefined;
	private foreign = false;
	private compacting = false;
	private abortedAtStart: string | undefined;
	private startedThisRun = new Map<string, number>();
	private startedInLastRun: ReadonlyMap<string, number> = new Map();
	private messagesThisRun = 0;
	private lastForeign: number | undefined;
	private readonly resizing = new Set<string>();
	private sending = false;
	private readonly self: Producer;
	private readonly alive: (row: Row) => boolean;
	private readonly images: (row: Row) => ImageContent[];
	private readonly runs: () => readonly RunRecord[];
	private readonly resizer: ImageResizer;
	private readonly listed: ((runId: string) => boolean) | undefined;

	constructor(pi: Pick<ExtensionAPI, "sendMessage" | "sendUserMessage">, binding: WindowBinding, ctx: () => WindowCtx | undefined, self: Producer, alive: (row: Row) => boolean = producerAlive, rows: () => Row[] = () => [], images: (row: Row) => ImageContent[] = noImages, runs: () => readonly RunRecord[], resizer: ImageResizer = noResizer, listed?: (runId: string) => boolean) {
		this.listed = listed;
		this.rows = rows;
		this.runs = runs;
		this.resizer = resizer;
		this.pi = pi;
		this.binding = binding;
		this.ctx = ctx;
		this.self = self;
		this.alive = alive;
		this.images = images;
	}

	get handedOver(): ReadonlySet<string> {
		return new Set(this.slots.flatMap((slot) => (slot.whose !== "other" && inFlight(slot) ? [slot.mark.id] : [])));
	}

	get handedRows(): ReadonlyArray<Pick<Row, "id" | "created_at">> {
		return this.slots.flatMap((slot) => (slot.whose !== "other" && inFlight(slot) ? [rowOf(slot.mark)] : []));
	}

	holds(sessionId: string): boolean {
		const here = this.binding.here();
		const ctx = this.ctx();
		return !!ctx && here.sessionId === sessionId && here.holds && (ctx.mode === "tui" || ctx.mode === "rpc");
	}

	proof(lane: string): Proof {
		const ctx = this.ctx();
		return proofOf(lane, () => ctx?.sessionManager.getEntries() ?? [], this.runs);
	}

	delivered(row: Pick<Row, "id" | "created_at">): boolean {
		const proof = this.proof(this.binding.here().sessionId ?? "");
		const queued = this.rows().find((r) => r.id === row.id && r.created_at === row.created_at);
		return queued ? landed(queued, proof) : proof.has(row);
	}

	view(sessionId: string): ExecutorView {
		const rows = this.rows();
		const queued = new Set(rows.map((row) => row.id));
		const queuedNow = new Set(rows.map(generation));
		const ctx = this.ctx();
		const empty = !this.running && (ctx?.isIdle() ?? true) && ctx?.hasPendingMessages?.() === false;
		const next: Slot[] = [];
		for (const slot of this.slots) {
			if (slot.whose === "other") {
				if (!(empty && slot.behind)) next.push(slot);
				continue;
			}
			if (slot.whose === "turn") {
				if ((slot.at === "started" || (!slot.left && !slot.answer)) && this.delivered(rowOf(slot.mark))) continue;
				next.push(queuedNow.has(generation(rowOf(slot.mark))) || slot.left ? slot : { ...slot, left: true });
				continue;
			}
			if (this.delivered(rowOf(slot.mark))) {
				if (slot.whose === "person" && (slot.phase.is === "queued" || slot.phase.is === "opening")) next.push({ ...slot, left: true });
				continue;
			}
			if (slot.whose === "person") {
				if (empty && slot.phase.is === "queued") {
					this.gone.set(slot.mark.id, slot.stop ? "stopped" : "dropped");
					continue;
				}
				if (!queuedNow.has(generation(rowOf(slot.mark)))) {
					if (slot.stop && slot.phase.is !== "written" && slot.phase.is !== "writing") next.push({ ...slot, left: true, ...(slot.phase.is === "opening" ? {} : { phase: { is: "refused" } as const }) });
					else if (slot.phase.is === "refused") next.push({ ...slot, left: true });
					else if (slot.phase.is === "queued" || slot.phase.is === "opening") next.push({ ...slot, left: true });
					continue;
				}
			} else if (!queuedNow.has(generation(rowOf(slot.mark)))) continue;
			next.push(slot);
		}
		this.slots = next;
		for (const id of [...this.gone.keys()]) if (!queued.has(id)) this.gone.delete(id);
		const handed = this.handedOver;
		for (const id of [...this.producedRows.keys()]) if (!queued.has(id) && !handed.has(id)) this.producedRows.delete(id);
		this.letGoWhenFree();
		return {
			kind: "window",
			blocked: (row) => (row.wake === "turn" && this.compactingNow() ? "pi is compacting the conversation" : undefined),
			claimLive: (row) => (this.listed && isAnswerRow(row) ? answerClaimLive(row, { pid: this.self.pid, procStart: this.self.procStart }, this.listed) : claimAlive(row)),
			idle: ctx?.isIdle() ?? true,
			running: this.running,
			inFlight: new Set([...handed, ...this.resizing]),
			inFlightSince: new Map(this.slots.flatMap((slot) => (slot.whose === "person" && slot.phase.is === "pending" ? [[slot.mark.id, slot.phase.since] as const] : []))),
			unstarted: new Set([...this.slots.flatMap((slot) => (slot.whose === "turn" && slot.at === "unstarted" && !slot.left ? [slot.mark.id] : [])), ...this.resizing]),
			gone: this.gone,
			believed: (row) => this.producedRows.get(row.id) === requestFingerprint(row),
			producerAlive: (row) => this.alive(row),
			mine: (row) => this.binding.here().sessionId === row.lane && row.created_by.left === undefined && (sameProducer(row.created_by, this.self) || (row.source === "person" && this.producedRows.get(row.id) === requestFingerprint(row))),
			holderDelivers: this.binding.otherHolderDelivers?.(),
		};
	}

	produced(row: Row): void {
		this.producedRows.set(row.id, requestFingerprint(row));
		this.slots = this.slots.map((slot) => (slot.whose === "turn" && slot.mark.id === row.id && slot.at !== "started" ? { ...slot, cap: this.capOf(row) } : slot));
		if (this.current?.kind === "row" && this.current.id === row.id) this.current = this.capOf(row);
	}

	private capOf(row: Row): RowCap {
		const mode = modeOf("conversation", row.kind, row.source, row.wake);
		if (mode !== "attended" && mode !== "unattended") return { kind: "row", id: row.id, mode: "unattended" };
		if (mode === "attended" && this.producedRows.get(row.id) !== requestFingerprint(row)) return { kind: "row", id: row.id, mode: "unattended" };
		const tools = row.payload?.tools;
		const builtinTools = row.payload?.builtin_tools;
		return { kind: "row", id: row.id, mode, ...(tools === undefined ? {} : { tools }), ...(builtinTools === undefined ? {} : { builtinTools }) };
	}

	append(row: UnclaimedRow, wakeAgent: boolean): TurnSent {
		const mark = markFor(row);
		const message = { customType: "pi-loops:trigger", content: row.payload?.text ?? "", display: true, details: markDetails(mark) };
		if (wakeAgent && !this.binding.hold(stamp(Date.now()))) return "lease-lost";
		this.slots.push({ whose: "append", mark });
		try {
			if (wakeAgent) this.pi.sendMessage(message, { triggerTurn: true, deliverAs: "followUp" });
			else this.pi.sendMessage(message, { triggerTurn: false });
		} catch (err) {
			this.slots = this.slots.filter((slot) => slot.whose !== "append" || slot.mark.id !== row.id);
			this.letGoWhenFree();
			throw err;
		}
		return "sent";
	}

	turn(row: UnclaimedRow, now = Date.now()): TurnSent | Promise<TurnSent> {
		const text = row.payload?.text ?? "";
		const images = row.payload?.images?.length ? this.images(row) : undefined;
		if (row.source === "person" && this.ctx()?.mode === "rpc" && this.producedRows.get(row.id) === requestFingerprint(row)) return this.personTurn(row, text, images, now);
		if (!images?.length) return this.customTurn(row, text, now);
		return this.resizedTurn(row, text, images);
	}

	private async resizedTurn(row: UnclaimedRow, text: string, images: readonly ImageContent[]): Promise<TurnSent> {
		this.resizing.add(row.id);
		try {
			const content = await withResizedImages(text, images, this.resizer);
			if (!this.rows().some((queued) => queued.id === row.id)) throw new Error(`request ${row.id} left the queue while its images were resized`);
			if (this.compactingNow()) throw new Error("pi began to compact the conversation while the request's images were resized");
			return this.customTurn(row, content, Date.now());
		} finally {
			this.resizing.delete(row.id);
		}
	}

	private compactingNow(): boolean {
		return this.compacting && this.ctx()?.isIdle() === false;
	}

	private personTurn(row: UnclaimedRow, text: string, images: ImageContent[] | undefined, now: number): TurnSent {
		if (!this.binding.hold(stamp(now))) return "lease-lost";
		const idle = this.ctx()?.isIdle() ?? true;
		const slot: PersonSlot = { whose: "person", mark: markFor(row), text, phase: idle ? { is: "pending", since: now } : { is: "queued" }, echoed: false };
		const earlier = this.slots.find((s) => s.whose === "person" && s.mark.id === row.id && !s.left);
		this.slots = [...this.slots.filter((s) => s !== earlier), slot];
		this.sending = true;
		try {
			this.pi.sendUserMessage(images?.length ? [{ type: "text", text }, ...images] : text, { deliverAs: "followUp" });
		} catch (err) {
			this.slots = [...this.slots.filter((s) => s !== slot), ...(earlier ? [earlier] : [])];
			this.letGoWhenFree();
			throw err;
		} finally {
			this.sending = false;
		}
		return "sent";
	}

	answerFree(): string | undefined {
		const ctx = this.ctx();
		if (!ctx) return "the window has no conversation open";
		if (this.compactingNow()) return "pi is compacting the conversation";
		if (this.running || !ctx.isIdle()) return "pi is busy: it runs after the current turn";
		if (this.handedOver.size || this.resizing.size) return "pi has a turn of pi-loops to start first";
		return undefined;
	}

	answerTurn(row: ClaimedRow, prompt: string, cap: RowCap, now = Date.now()): TurnSent {
		return this.customTurn(row, prompt, now, cap, true);
	}

	private customTurn(row: Row, content: TurnContent, now: number, cap: RowCap = this.capOf(row), answer = false): TurnSent {
		if (!this.binding.hold(stamp(now))) return "lease-lost";
		const mark = markFor(row);
		const details: TurnDetails = { ...markDetails(mark), cap };
		const slot: TurnSlot = { whose: "turn", mark, at: (this.ctx()?.isIdle() ?? true) ? "unstarted" : "held", cap, handed: canonicalJson(content), ...(answer ? { answer: true as const } : {}), ...(!answer && row.source === "person" ? { person: true as const } : {}) };
		this.slots.push(slot);
		try {
			this.pi.sendMessage({ customType: TURN_TYPE, content, display: true, details }, { triggerTurn: true, deliverAs: "followUp" });
		} catch (err) {
			this.slots = this.slots.filter((s) => s !== slot);
			this.letGoWhenFree();
			throw err;
		}
		if (showsTriggeredTurnLine(row.source)) triggeredTurnLine(this.ctx(), row.id, true);
		return "sent";
	}

	foreignSinceStart(row: Pick<Row, "id" | "created_at">): boolean {
		const start = this.startedThisRun.get(generation(row));
		return start !== undefined && this.lastForeign !== undefined && this.lastForeign > start;
	}

	startedInSettledRun(row: Pick<Row, "id" | "created_at">): boolean {
		return this.startedInLastRun.has(generation(row));
	}

	currentTurn(): CurrentTurn | undefined {
		return this.current;
	}

	abort(): void {
		this.ctx()?.abort();
	}

	abortWhenStarted(id: string): void {
		this.slots = this.slots.map((slot) => (slot.whose !== "other" && slot.mark.id === id ? { ...slot, stop: true } : slot));
	}

	refused(id: string): void {
		if (this.gone.delete(id)) return;
		this.slots = this.slots.flatMap((slot) => (slot.whose === "other" || slot.whose === "turn" || slot.mark.id !== id ? [slot] : slot.whose === "person" ? [{ ...slot, phase: { is: "refused" } as const }] : []));
		this.letGoWhenFree();
	}

	compaction(running: boolean): void {
		this.compacting = running;
	}

	settled(aborted = false): string[] {
		this.current = undefined;
		this.startedInLastRun = this.startedThisRun;
		this.startedThisRun = new Map();
		this.messagesThisRun = 0;
		this.lastForeign = undefined;
		this.foreign = false;
		const queued = new Set(this.rows().map(generation));
		const slots = this.slots.map((slot) => ((slot.whose === "person" || slot.whose === "turn") && !slot.left && !queued.has(generation(rowOf(slot.mark))) ? { ...slot, left: true as const } : slot));
		const out = settleSlots(slots, { aborted, terminal: this.ctx()?.mode === "tui" }, (mark) => this.delivered(rowOf(mark)));
		this.slots = out.slots;
		for (const [id, why] of out.gone) this.gone.set(id, why);
		this.letGoWhenFree();
		return [...out.gone.keys()];
	}

	agentStarted(now: number): void {
		this.running = { startedAt: stamp(now) };
		this.slots = this.slots.map((slot): Slot => {
			if (slot.whose === "person" && slot.phase.is === "pending") return { ...slot, phase: { is: "opening" } };
			return slot.whose === "turn" && slot.at === "unstarted" ? { ...slot, at: "held" } : slot;
		});
	}

	inputSeen(input: Pick<InputEvent, "source" | "text" | "streamingBehavior">, now: number): boolean {
		this.slots = this.slots.map((slot) => (slot.whose === "person" && slot.phase.is === "pending" ? { ...slot, phase: { is: "pending", since: now } } : slot));
		if (input.source === "extension") {
			const ours = (slot: Slot): slot is PersonSlot => slot.whose === "person" && !slot.echoed && slot.phase.is !== "refused";
			const echo = this.sending ? this.slots.filter(ours).at(-1) : this.slots.find((slot) => ours(slot) && slot.text !== "" && input.text.startsWith(slot.text));
			if (echo) {
				this.slots = this.slots.map((slot) => (slot === echo ? { ...echo, echoed: true } : slot));
				return personInput(input.source, echo);
			}
			this.foreign = true;
		}
		const behind = input.streamingBehavior;
		if (this.running && !behind) return false;
		this.slots.push({ whose: "other", from: input.source === "extension" ? "extension" : "person", text: input.text, ...(behind ? { behind } : {}) });
		return personInput(input.source, undefined);
	}

	messageStarted(message: unknown, now = Date.now()): boolean {
		const turn = turnOn(message);
		const place = ++this.messagesThisRun;
		const foreign = (): void => void (this.lastForeign = place);
		if (turn) {
			const named = turn.mark;
			const content = canonicalJson((message as { content?: unknown }).content);
			const held = this.slots.filter((slot): slot is TurnSlot => slot.whose === "turn" && named !== undefined && slot.mark.id === named.id && slot.mark.at === named.at && slot.at !== "started" && slot.handed === content);
			const slot = held.find((s) => !s.stop) ?? held[0];
			this.slots = this.slots.map((s) => (s === slot ? { ...slot, at: "started" } : s));
			if (this.current?.kind !== "row") this.foreign = false;
			const row = named === undefined ? undefined : this.rows().find((r) => r.id === named.id && r.created_at === named.at);
			this.current = slot?.cap ?? (row ? this.capOf(row) : { kind: "row", id: named?.id ?? "unknown", mode: "unattended", tools: [] });
			if (this.running && named !== undefined) this.running = { ...this.running, requestId: named.id };
			if (slot) this.startedThisRun.set(generation(rowOf(slot.mark)), place);
			else foreign();
			this.abortedAtStart = slot?.stop ? generation(rowOf(slot.mark)) : undefined;
			if (slot?.stop) this.ctx()?.abort();
			return !slot?.stop && personInput("extension", slot);
		}
		const role = (message as { role?: unknown } | undefined)?.role;
		if (role === "custom") {
			const mark = markOn({ type: "custom_message", details: (message as { details?: unknown }).details });
			const ours = (message as { customType?: unknown }).customType === "pi-loops:trigger" && mark !== undefined && this.slots.some((slot) => slot.whose === "append" && slot.mark.id === mark.id && slot.mark.at === mark.at);
			if (!ours) foreign();
			return false;
		}
		if (role !== "user") return false;
		const theirs = this.foreign || this.slots.some((slot) => slot.whose === "other" && slot.from === "extension");
		if (!(this.current?.kind === "row" && theirs)) this.current = { kind: "person" };
		this.slots = this.slots.map((slot) => (slot.whose === "person" && slot.phase.is === "pending" ? { ...slot, phase: { is: "pending", since: now } } : slot));
		const text = userTextOf(message);
		if (text === undefined) return false;
		const claim = claimOf(text, this.slots);
		if (claim.by !== "person") foreign();
		this.slots = this.slots.flatMap((slot): Slot[] => {
			if (claim.by === "person" && slot === claim.slot) return [{ ...slot, phase: { is: "writing", claim } }];
			if (claim.by === "other" && slot === claim.slot) return [];
			return slot.whose === "person" && slot.phase.is === "opening" ? [{ ...slot, phase: { is: "queued" } }] : [slot];
		});
		if (claim.by !== "person") return false;
		if (this.running) this.running = { ...this.running, requestId: claim.slot.mark.id };
		if (claim.slot.stop) this.ctx()?.abort();
		return false;
	}

	messageEnded<M extends { role: string }>(message: M, _now = Date.now()): { message: M } | undefined {
		const turn = turnOn(message);
		if (turn) {
			const aborted = turn.mark !== undefined && generation({ id: turn.mark.id, created_at: turn.mark.at }) === this.abortedAtStart;
			this.abortedAtStart = undefined;
			if (!aborted) return undefined;
			const details = (message as M & { details: TurnDetails }).details;
			return { message: { ...message, details: { ...details, piLoopsRow: { ...details.piLoopsRow, aborted: true } } } };
		}
		if (message.role !== "user") return undefined;
		const writing = this.slots.find((slot): slot is PersonSlot => slot.whose === "person" && slot.phase.is === "writing");
		if (!writing || writing.phase.is !== "writing") return undefined;
		const claimed = writing.phase.claim.slot;
		this.slots = this.slots.map((slot) => (slot === writing ? { ...writing, phase: { is: "written" } } : slot));
		return { message: withMark(message, claimed.mark, claimed.stop === true) };
	}

	agentEnded(): void {
		this.running = undefined;
	}

	private letGoWhenFree(): void {
		if (!this.slots.some((slot) => inFlight(slot))) this.binding.letGo();
	}
}

export interface WindowAnswerDeps {
	readonly answers: Pick<Answers, "meet" | "close" | "repair">;
	readonly requests: Pick<RequestStore, "list" | "claim">;
	readonly runs: RunList;
	readonly executor: Pick<WindowExecutor, "holds" | "answerFree" | "answerTurn" | "startedInSettledRun" | "foreignSinceStart" | "handedOver">;
	here(): { readonly sessionId?: string; readonly cwd: string; readonly sessionFile?: string };
	jobs(): readonly LoopJob[];
	holder(): { readonly pid: number; readonly procStart: string | undefined };
	log(line: string): void;
}

export interface WindowAnswers {
	tick(now: number): Promise<MeetOutcome[]>;
	drain(now: number): Promise<MeetOutcome[]>;
	drainWith<T>(now: number, tick: boolean, engine: () => Promise<T>): Promise<T>;
	settled(aborted: boolean, now: number): Promise<void>;
	leave(now: number): Promise<void>;
	seat(cap: RowCap): AnswerSeatOffer | undefined;
}

interface AnswerTurn {
	readonly start: AnswerStart;
	readonly job: LoopJob | undefined;
	readonly cwd: string;
	readonly sessionId: string;
	readonly sessionFile: string | undefined;
	seed?: GuardSeed;
	rowCap?: RowCap;
	seat?: GuardSeat;
	handed: boolean;
	closing: boolean;
}

function capOffers(cap: ResolvedCap, tool: string): boolean {
	const tools = limitNames(cap.tools);
	if (tools && !tools.includes(tool) && !AUTOMATION_TOOLS.includes(tool)) return false;
	const builtins = limitNames(cap.builtinTools);
	return !(builtins && PI_BUILTIN_TOOL_NAMES.includes(tool) && !builtins.includes(tool));
}

type TurnOutcome = { readonly ok: true } | { readonly ok: false; readonly error: string; readonly aborted?: true; readonly byPerson?: true };

const STOPPED: TurnOutcome = { ok: false, error: STOPPED_BY_PERSON, aborted: true, byPerson: true };

function answerTurnRecord(turn: AnswerTurn, outcome: TurnOutcome, now: number): RunRecord {
	const { row, finding } = turn.start;
	const requestedBy = row.payload?.requested_by ?? finding.claimed_by;
	return {
		runId: row.run.id, row: row.id, jobId: turn.start.jobId, ...(turn.job?.name ? { jobName: turn.job.name } : {}), stateful: false, cwd: turn.seed?.cap.cwd ?? turn.cwd,
		pid: row.run.pid, startedAt: row.run.started_at, finishedAt: stamp(now), ok: outcome.ok, ...(outcome.ok ? {} : { error: outcome.error }),
		findings: 0, droppedFindings: 0, stateUpdated: false,
		sessionId: turn.sessionId, ...(turn.sessionFile ? { sessionFile: turn.sessionFile, resumed: turn.sessionFile } : {}),
		forSession: turn.job?.createdBy?.sessionId ?? turn.sessionId, cause: "answer",
		...(turn.start.grant ? { grant_used: turn.seat?.grantUsed ?? false } : {}),
		...(requestedBy ? { requestedBy: { sessionId: requestedBy } } : {}),
		...(!outcome.ok && outcome.aborted ? { aborted: true as const } : {}),
		...(!outcome.ok && outcome.byPerson ? { stoppedBy: "person" as const } : {}),
	};
}

export function createWindowAnswers(deps: WindowAnswerDeps): WindowAnswers {
	const turns = new Map<string, AnswerTurn>();
	const listed = (runId: string): boolean => deps.runs.get(runId) !== undefined;
	const heldLane = (): Lane | undefined => {
		const sessionId = deps.here().sessionId;
		const lane = sessionId === undefined ? undefined : parseLane(sessionId);
		return lane?.kind === "conversation" && deps.executor.holds(lane.id) ? lane : undefined;
	};

	function executorFor(lane: Lane): AnswerExecutor {
		const self = deps.holder();
		const why = (finding: { job_id?: string } | undefined): string | undefined => {
			if (!deps.executor.holds(lane.id)) return "this window does not hold the conversation";
			const noRun = deps.runs.held();
			if (noRun !== undefined) return noRun;
			const job = plainOf(deps.jobs(), lane, finding?.job_id);
			if (job && !job.enabled) return "its job is disabled";
			if (deps.runs.all().some((run) => run.answer?.lane === lane.id)) return "another answer runs in this conversation";
			return deps.executor.answerFree();
		};
		return {
			blocked: (_lane, finding) => why(finding),
			live: (row) => answerClaimLive(row, self, listed),
			claim: (row, finding, lock, at) => {
				if (why(finding) !== undefined) return undefined;
				const job = plainOf(deps.jobs(), lane, finding.job_id);
				const label = job ? (job.name ?? job.id) : `an answer in conversation ${shortSessionId(lane.id)}`;
				return deps.runs.claim(deps.requests, row, self, { jobId: job?.id ?? lane.id, label, promptPreview: previewRedacted(finding.text, 120), ctrl: new AbortController(), answer: { lane: lane.id, finding: finding.id } }, at, lock);
			},
			release: (runId) => void deps.runs.remove(runId),
		};
	}

	async function close(turn: AnswerTurn, outcome: TurnOutcome, now: number): Promise<void> {
		if (turn.closing) return;
		turn.closing = true;
		const { row } = turn.start;
		try {
			const closed = await deps.answers.close(row, now, answerTurnRecord(turn, outcome, now));
			deps.log(`answer ${row.id.slice(0, 12)} in ${row.lane}: ${closed.state}${outcome.ok ? "" : ` (${outcome.error})`}`);
		} catch (error) {
			deps.log(`answer ${row.id.slice(0, 12)} in ${row.lane}: could not close (${errorText(error)})`);
		} finally {
			deps.runs.remove(row.run.id);
			turns.delete(row.run.id);
		}
	}

	async function begin(start: AnswerStart, lane: Lane, now: number): Promise<void> {
		const here = deps.here();
		const job = plainOf(deps.jobs(), lane, start.finding.job_id);
		const turn: AnswerTurn = { start, job, cwd: here.cwd, sessionId: lane.id, sessionFile: here.sessionFile, handed: false, closing: false };
		turns.set(start.row.run.id, turn);
		const capped = narrowCap(heldCap(job, here.cwd), start.finding.ask?.run);
		if ("refused" in capped) return close(turn, { ok: false, error: `refused: the question was asked in ${capped.asked}, and this run would be in ${capped.cwd}` }, now);
		if (start.resume !== undefined && (here.sessionFile === undefined || path.resolve(start.resume.file) !== path.resolve(here.sessionFile))) return close(turn, { ok: false, error: `refused: the question's transcript ${start.resume.file} is not the conversation's file ${here.sessionFile ?? "(none)"}` }, now);
		const cap: ResolvedCap = capped;
		if (start.grant && !capOffers(cap, start.grant.call.tool)) return close(turn, { ok: false, error: `refused: ${start.grant.call.tool} is not among the tools the job declares now` }, now);
		turn.seed = { lane: lane.id, origin: conversationOrigin(start, lane.id, cap.cwd, job), cap, ...(start.grant ? { grant: start.grant } : {}) };
		const tools = limitNames(cap.tools);
		const builtinTools = limitNames(cap.builtinTools);
		const rowCap: RowCap = { kind: "row", id: start.row.id, mode: "unattended", ...(tools ? { tools } : {}), ...(builtinTools ? { builtinTools } : {}) };
		turn.rowCap = rowCap;
		let sent: TurnSent | undefined;
		let why = "this window could not hold the conversation";
		try {
			sent = deps.executor.answerTurn(start.row, answerPrompt(start.finding, start.row.id, now), rowCap, now);
		} catch (error) {
			why = errorText(error);
		}
		if (sent === "sent") turn.handed = true;
		else await close(turn, { ok: false, error: why }, now);
	}

	let queue: Promise<unknown> = Promise.resolve();
	const serial = <T>(work: () => Promise<T>): Promise<T> => {
		const next = queue.then(work);
		queue = next.catch(() => undefined);
		return next;
	};
	const repairHere = async (now: number): Promise<void> => {
		const lane = heldLane();
		if (!lane) return;
		try {
			await deps.answers.repair((candidate) => candidate.id === lane.id && deps.executor.holds(lane.id), now);
		} catch (error) {
			deps.log(`answers: the rows of open answers in ${lane.id} could not be checked: ${errorText(error)}`);
		}
	};
	const answersOnce = async (now: number, tick: boolean): Promise<MeetOutcome[]> => {
		if (tick) await repairHere(now);
		return drainOnce(now);
	};

	async function drainOnce(now: number): Promise<MeetOutcome[]> {
		const lane = heldLane();
		if (!lane) return [];
		const rows = deps.requests.list(lane.id).filter(isAnswerRow).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
		const out: MeetOutcome[] = [];
		for (const row of rows) {
			let met: MeetOutcome;
			try {
				met = await deps.answers.meet(lane, row.id, executorFor(lane), now);
			} catch (error) {
				deps.log(`answer ${row.id.slice(0, 12)} in ${lane.id}: ${errorText(error)}`);
				continue;
			}
			out.push(met);
			if (met.met === "E4") await begin(met.start, lane, now);
		}
		return out;
	}

	return {
		tick: (now) => serial(() => answersOnce(now, true)),
		drain: (now) => serial(() => answersOnce(now, false)),
		drainWith: (now, tick, engine) =>
			serial(async () => {
				try {
					await answersOnce(now, tick);
				} catch (error) {
					deps.log(`answers: ${errorText(error)}`);
				}
				return engine();
			}),
		async settled(aborted, now) {
			for (const turn of [...turns.values()]) {
				if (!turn.handed || turn.closing) continue;
				const { row } = turn.start;
				const end = answerTurnEnd(deps.executor.startedInSettledRun(row), deps.executor.handedOver.has(row.id));
				if (end === "waits") continue;
				if (aborted) await close(turn, STOPPED, now);
				else await close(turn, end === "ran" ? { ok: true } : { ok: false, error: "pi did not write the turn it was handed" }, now);
			}
		},
		async leave(now) {
			for (const turn of [...turns.values()]) await close(turn, { ok: false, error: "the window left the conversation", aborted: true }, now);
		},
		seat(cap) {
			const turn = turns.get(cap.id);
			const seed = turn?.seed;
			if (!turn || !seed || turn.closing || turn.rowCap !== cap || deps.executor.foreignSinceStart(turn.start.row)) return undefined;
			return { seed, seated: (seat) => void (turn.seat = seat), open: () => turns.get(cap.id) === turn && !turn.closing && !deps.executor.foreignSinceStart(turn.start.row) };
		},
	};
}



export function refusal(reason: string, by: "nobody" | "blind" = "nobody"): string {
	const who = by === "blind" ? "Nobody was asked, since a person could not see what this call would read or write" : "This scheduled turn ran with nobody answering";
	return `refused by pi-loops: ${reason}. ${who}; commands that can destroy data or the machine, and tools the job did not declare, are not allowed; do the safe part and report what you would need a human for.`;
}

export type TurnJob = Pick<LoopJob, "id" | "name" | "cwd" | "timeoutMs">;

export function turnJob(rowId: string, jobs: readonly LoopJob[], rows: readonly Pick<Row, "id" | "source">[], clock: Readonly<Record<string, JobClock>>): LoopJob | undefined {
	const source = rows.find((row) => row.id === rowId)?.source;
	const named = source?.match(/^cron(?:-run)?:(.+)$/)?.[1];
	if (source !== undefined) return named === undefined ? undefined : jobs.find((job) => job.id === named);
	return jobs.find((job) => !job.stateful && [clock[job.id]?.slot, clock[job.id]?.fired].some((at) => at !== undefined && plainRunId(job.id, at) === rowId));
}

export function windowSeed(cap: RowCap, sessionId: string, cwd: string, job: TurnJob | undefined): GuardSeed {
	const name = job ? (job.name ?? job.id) : undefined;
	const tools = { tools: cap.tools ? [...cap.tools] : undefined, builtinTools: cap.builtinTools ? [...cap.builtinTools] : undefined, timeoutMs: job?.timeoutMs };
	return {
		lane: sessionId,
		origin: { source: `cron:${name ?? cap.id}`, run_id: cap.id, cwd, ...(job ? { job_id: job.id } : {}), session_id: sessionId, who: name ?? "a scheduled prompt" },
		cap: heldCap(tools, cwd),
	};
}

export type WindowContext = { cwd?: string; sessionManager?: { getSessionId(): string; getSessionFile(): string | undefined } };

export interface AnswerSeatOffer {
	readonly seed: GuardSeed;
	seated(seat: GuardSeat): void;
	open(): boolean;
}

export interface WindowGuardDeps {
	current(): CurrentTurn | undefined;
	config(): GuardPolicy;
	log(line: string): void;
	inbox: Pick<Inbox, "list" | "fileOnce">;
	now(): number;
	jobOf(rowId: string, sessionId: string): TurnJob | undefined;
	answerTurn?(cap: RowCap): AnswerSeatOffer | undefined;
	seats?: GuardSeats;
	controlTarget?: GuardDeps["controlTarget"];
}

export function windowGuard(deps: WindowGuardDeps): (event: { toolName: string; toolCallId?: string; parentToolCallId?: string; input?: unknown }, ctx: WindowContext | undefined) => Promise<ToolCallEventResult | undefined> {
	const seats = deps.seats ?? new GuardSeats();
	let held: { session: object; cap: RowCap; seat?: GuardSeat; leave?: () => void; answer?: AnswerSeatOffer } | undefined;
	const seatOf = (cap: RowCap, ctx: WindowContext | undefined): GuardSeat | undefined => {
		const session = ctx?.sessionManager;
		if (held && held.session === session && held.cap === cap && (!held.answer || held.answer.open())) return held.seat;
		held?.leave?.();
		held = undefined;
		if (!session) return undefined;
		const sessionId = session.getSessionId();
		const file = session.getSessionFile();
		if (file === undefined || parseLane(sessionId)?.kind !== "conversation") {
			held = { session, cap };
			return undefined;
		}
		const answer = deps.answerTurn?.(cap);
		const job = answer ? undefined : deps.jobOf(cap.id, sessionId);
		const entered = seats.enter(session, file, answer?.seed ?? windowSeed(cap, sessionId, ctx?.cwd ?? job?.cwd ?? process.cwd(), job));
		held = { session, cap, seat: entered.seat, leave: () => void entered.leave(), ...(answer ? { answer } : {}) };
		answer?.seated(entered.seat);
		return entered.seat;
	};
	return async (event, ctx) => {
		let current: CurrentTurn | undefined;
		try {
			current = deps.current();
		} catch (err: any) {
			deps.log(`window guard failed on ${event.toolName}: ${errorText(err)}`);
			return { block: true, reason: refusal("the guard could not decide") };
		}
		try {
			const cfg = deps.config();
			if (!unattendedTurn(current)) return undefined;
			const trace = current.id.slice(0, 8);
			const call = { toolName: event.toolName, toolCallId: event.toolCallId ?? "", ...(event.parentToolCallId !== undefined ? { parentToolCallId: event.parentToolCallId } : {}), input: event.input, ...(ctx?.cwd ? { cwd: ctx.cwd } : {}) };
			const guard: GuardDeps = { inbox: deps.inbox, allowCommands: () => cfg.allowCommands, loopsDir: cfg.loopsDir ?? defaultLoopsDir(), now: deps.now, log: (line) => deps.log(`${line} in scheduled turn ${trace}`), ...(deps.controlTarget ? { controlTarget: deps.controlTarget } : {}) };
			const declared = { ...(current.tools ? { tools: current.tools } : {}), ...(current.builtinTools ? { builtinTools: current.builtinTools } : {}) };
			const notShown = (reason: string) => {
				deps.log(`refused ${event.toolName} in scheduled turn ${trace}: ${reason} (nobody asked: it cannot be shown)`);
				return { block: true as const, reason: refusal(reason, "blind") };
			};
			return await guardCall(call, seatOf(current, ctx), guard, { declared, notShown });
		} catch (err: any) {
			deps.log(`window guard failed on ${event.toolName}: ${errorText(err)}`);
			return unattendedTurn(current) ? { block: true, reason: refusal("the guard could not decide") } : undefined;
		}
	};
}
