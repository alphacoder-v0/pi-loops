import { createSyntheticSourceInfo, type Extension } from "@earendil-works/pi-coding-agent";
import { type AskOrigin, type Call, ASK_COMMAND_MAX_CHARS, canonicalJson, ASKS_OPEN_PER_LANE, ASKS_PER_TURN, type Grant, NO_HOLDS_MS, type ResolvedCap, callKey, inputHash, questionFinding, questionOpen } from "./ask.ts";
import { HUMAN_ONLY, UNREADABLE, REWRITTEN, dangerousCommandReason, gitSetupPathReason, pathToolReason } from "./danger.ts";
import type { Inbox, InboxEntry as Finding } from "./inbox.ts";
import { cardText } from "./redact.ts";
import { type LaneId, parseLane } from "./lane.ts";
import { PI_BUILTIN_TOOL_NAMES } from "./mcp.ts";
import { stamp } from "./schedule.ts";
import { defaultLoopsDir } from "./config.ts";
import { errorText } from "./error-text.ts";

export interface ToolCallFacts {
	toolName: string;
	toolCallId: string;
	parentToolCallId?: string;
	input?: unknown;
	cwd?: string;
	target?: string;
}

export interface GuardTurn {
	declared?: { readonly tools?: readonly string[]; readonly builtinTools?: readonly string[] };
	resumable: boolean;
	lane?: LaneId;
	granted?: Grant;
	open: ReadonlyMap<string, string>;
	refused: ReadonlyMap<string, string>;
	asked: number;
	conversationTurn?: true;
}

export type WhyNot =
	| { why: "no"; date: string }
	| { why: "turn-cap" }
	| { why: "lane-cap" }
	| { why: "too-long" }
	| { why: "not-as-written" }
	| { why: "outside-tools" }
	| { why: "person-only" }
	| { why: "ambiguous" }
	| { why: "not-shown" }
	| { why: "no-transcript" };

export type Question = { kind: "call"; call: Call };

export function unhandledAsk(kind: never): never {
	throw new Error(`a question of kind ${String(kind)} has no handler`);
}

export type CallVerdict =
	| { kind: "allow"; grantUsed?: true }
	| { kind: "granted"; ask: string }
	| { kind: "question"; ask: Question }
	| { kind: "asked"; ask: string }
	| { kind: "refuse"; reason: string; whyNot: WhyNot };

function commandOf(call: Pick<ToolCallFacts, "toolName" | "input">): string | undefined {
	if (call.toolName !== "bash" && call.toolName !== "powershell") return undefined;
	const command = (call.input as { command?: unknown } | undefined)?.command;
	return typeof command === "string" ? command : undefined;
}

export interface GuardPolicy {
	allowCommands: readonly string[];
	loopsDir?: string;
}

export const READ_ONLY_AUTOMATION_TOOLS: readonly string[] = ["cron_list", "list_triggers"];
export const SELF_GATED_AUTOMATION_TOOLS: readonly string[] = ["cron_create", "new_trigger"];
export const CONTROL_PLANE_TOOLS: readonly string[] = ["cron_remove", "set_cron_job_state", "remove_trigger", "set_trigger_state"];
export const AUTOMATION_TOOLS: readonly string[] = [...READ_ONLY_AUTOMATION_TOOLS, ...SELF_GATED_AUTOMATION_TOOLS, ...CONTROL_PLANE_TOOLS];

function controlPlaneShown(call: Pick<ToolCallFacts, "toolName" | "input" | "target">): string | undefined {
	if (!CONTROL_PLANE_TOOLS.includes(call.toolName)) return undefined;
	return `${call.toolName} ${canonicalJson(call.input ?? {})}${call.target === undefined ? "" : ` (${call.target})`}`;
}

function outsideTools(tool: string, declared: GuardTurn["declared"]): string | undefined {
	if (declared?.tools) {
		if (!declared.tools.includes(tool) && !AUTOMATION_TOOLS.includes(tool)) return `${tool} is not among the tools the job declared (${declared.tools.join(", ") || "none"})`;
	} else if (declared?.builtinTools && PI_BUILTIN_TOOL_NAMES.includes(tool) && !declared.builtinTools.includes(tool)) {
		return `${tool} is not among the built-in tools the job declared (${declared.builtinTools.join(", ") || "none"})`;
	}
	return undefined;
}

function policyNeed(call: Pick<ToolCallFacts, "toolName" | "input" | "target">, cwd: string | undefined, cfg: GuardPolicy, conversationTurn?: true, lane?: LaneId): string | undefined {
	const loop = lane === undefined ? undefined : parseLane(lane);
	const own = cfg.loopsDir === undefined ? undefined : pathToolReason(call, cwd, cfg.loopsDir, undefined, loop?.kind === "loop" ? loop.id.slice(1) : undefined);
	if (own !== undefined) return own;
	const git = gitSetupPathReason(call, cwd);
	if (git !== undefined) return git;
	const shown = conversationTurn ? controlPlaneShown(call) : undefined;
	if (shown !== undefined) return `changes what pi-loops runs: ${shown}`;
	const command = commandOf(call);
	return command === undefined ? undefined : dangerousCommandReason(command, undefined, cfg.allowCommands, cfg.loopsDir, process.platform, "tool-call");
}

export function judgeCall(call: ToolCallFacts, turn: GuardTurn, cfg: GuardPolicy): CallVerdict {
	const outside = outsideTools(call.toolName, turn.declared);
	if (outside) return { kind: "refuse", reason: outside, whyNot: { why: "outside-tools" } };
	const command = commandOf(call);
	const reason = policyNeed(call, call.cwd, cfg, turn.conversationTurn, turn.lane);
	if (reason === UNREADABLE || reason === REWRITTEN) return { kind: "refuse", reason, whyNot: { why: "ambiguous" } };
	if (reason === HUMAN_ONLY) return { kind: "refuse", reason, whyNot: { why: "person-only" } };
	const hash = inputHash(call.input);
	const nested = call.parentToolCallId !== undefined;
	const controlPlane = turn.conversationTurn === true && CONTROL_PLANE_TOOLS.includes(call.toolName);
	const granted = !nested && turn.granted !== undefined && turn.granted.call.tool === call.toolName && turn.granted.call.input_sha256 === hash && (!controlPlane || turn.granted.call.reason === reason);
	if (reason === undefined) return granted ? { kind: "allow", grantUsed: true } : { kind: "allow" };
	if (nested) return { kind: "refuse", reason, whyNot: { why: "no-transcript" } };
	if (granted) return { kind: "granted", ask: turn.granted!.ask };
	const key = callKey(call.toolName, hash);
	const date = turn.refused.get(key);
	if (date !== undefined) return { kind: "refuse", reason, whyNot: { why: "no", date } };
	const open = turn.open.get(key);
	if (open !== undefined) return { kind: "asked", ask: open };
	const whyNot = whyNotAsked(command ?? (turn.conversationTurn ? controlPlaneShown(call) : undefined), turn);
	if (whyNot) return { kind: "refuse", reason, whyNot };
	return { kind: "question", ask: { kind: "call", call: { tool: call.toolName, tool_call_id: call.toolCallId, command, input_sha256: hash, reason } } };
}

export interface CapWords {
	readonly model: string;
	readonly person: string;
}

export function capWords(declared: GuardTurn["declared"]): CapWords {
	const control = CONTROL_PLANE_TOOLS.slice(0, -1).join(", ") + ` or ${CONTROL_PLANE_TOOLS[CONTROL_PLANE_TOOLS.length - 1]}`;
	const say = (who: string): string => {
		const asks = `A dangerous command that permits approval is not run: pi-loops asks ${who}, in the conversation and in the inbox, and the turn goes on without it.`;
		const controlAsks = `A call of ${control} is asked about the same way.`;
		if (declared?.tools) return [asks, controlAsks, "A command outside the list or another built-in tool outside it is refused, and so is a tool of another extension or an MCP server.", "pi-loops' other tools run."].join(" ");
		if (declared?.builtinTools) return [asks, controlAsks, "A command outside the list or another built-in tool outside it is refused.", "pi-loops' other tools, and a tool of another extension or an MCP server, run."].join(" ");
		return [asks, controlAsks].join(" ");
	};
	return { model: say("the person"), person: say("you") };
}

function whyNotAsked(shown: string | undefined, turn: GuardTurn): WhyNot | undefined {
	if (!turn.resumable || turn.lane === undefined) return { why: "no-transcript" };
	if (shown === undefined) return { why: "not-shown" };
	if ([...shown].length > ASK_COMMAND_MAX_CHARS) return { why: "too-long" };
	if (cardText(shown) !== shown) return { why: "not-as-written" };
	if (turn.asked >= ASKS_PER_TURN) return { why: "turn-cap" };
	if (turn.open.size >= ASKS_OPEN_PER_LANE) return { why: "lane-cap" };
	return undefined;
}

function whyNotWords(whyNot: WhyNot): string {
	switch (whyNot.why) {
		case "no":
			return `a person said no to this on ${whyNot.date}`;
		case "turn-cap":
			return `this turn already has ${ASKS_PER_TURN} questions waiting for a person`;
		case "lane-cap":
			return `${ASKS_OPEN_PER_LANE} questions from here already wait for a person`;
		case "too-long":
			return `the command is too long to show a person whole (${ASK_COMMAND_MAX_CHARS} characters at most): put it in a script in the project`;
		case "not-as-written":
			return "the command cannot be shown as written";
		case "outside-tools":
			return "the job does not permit this tool";
		case "ambiguous":
			return "use a command whose action is clear";
		case "person-only":
			return "a person must do this directly";
		case "not-shown":
			return "a person cannot see on the card what this call would read or write, so a yes would be blind";
		case "no-transcript":
			return "this session keeps no transcript an answer could resume";
	}
}

function askedMessage(reason: string): string {
	return `asked a person: ${reason}. pi-loops did not run this and put the question in front of them. Do not wait for the answer and do not try another way to do the same thing. Finish what does not need it.`;
}

function refusedMessage(reason: string, whyNot: string): string {
	return `refused by pi-loops: ${reason}. Nobody was asked: ${whyNot}. Finish what does not need it, and report what you would need a person for.`;
}

function unattendedMessage(reason: string): string {
	return `refused by pi-loops: ${reason}. This run is unattended, so commands that can destroy data or the machine are not allowed; do the safe part and report what you would need a human for.`;
}

export interface GuardSeed {
	readonly lane: LaneId;
	readonly origin: AskOrigin;
	readonly cap: ResolvedCap;
	readonly grant?: Grant;
}

export interface GuardReport {
	grant_used?: boolean;
	asked: string[];
}

export interface GuardSeat {
	readonly seed: GuardSeed;
	readonly sessionId: string;
	readonly sessionFile: string;
	readonly lane: LaneId;
	readonly cap: ResolvedCap;
	asked: string[];
	grantUsed: boolean;
}

export class GuardSeats {
	private readonly seats = new WeakMap<object, GuardSeat>();

	enter(session: { getSessionId(): string }, sessionFile: string, seed: GuardSeed): { seat: GuardSeat; leave(): GuardReport } {
		if (this.seats.has(session)) throw new Error(`a run already has the guard's seat for ${sessionFile}`);
		const seat: GuardSeat = { seed, sessionId: session.getSessionId(), sessionFile, lane: seed.lane, cap: seed.cap, asked: [], grantUsed: false };
		this.seats.set(session, seat);
		return {
			seat,
			leave: () => {
				if (this.seats.get(session) === seat) this.seats.delete(session);
				return { ...(seed.grant ? { grant_used: seat.grantUsed } : {}), asked: [...seat.asked] };
			},
		};
	}

	of(session: object | undefined): GuardSeat | undefined {
		return session === undefined ? undefined : this.seats.get(session);
	}
}

export function guardTurn(seat: GuardSeat | undefined, findings: readonly Finding[], now: number, declared?: GuardTurn["declared"]): GuardTurn {
	const open = new Map<string, string>();
	const refused = new Map<string, string>();
	for (const f of seat ? findings : []) {
		if (!f.ask || f.ask.lane !== seat!.lane) continue;
		const key = callKey(f.ask.call.tool, f.ask.call.input_sha256);
		if (f.id === seat!.seed.grant?.finding) continue;
		if (questionOpen(f)) open.set(key, f.ask.id);
		else if (f.status === "dismissed" && f.dismissed_at !== undefined && now - Date.parse(f.dismissed_at) < NO_HOLDS_MS) refused.set(key, f.dismissed_at.slice(0, 10));
	}
	return {
		...(declared ? { declared } : {}),
		resumable: seat !== undefined,
		...(seat ? { lane: seat.lane } : {}),
		...(seat?.seed.grant && !seat.grantUsed ? { granted: seat.seed.grant } : {}),
		open,
		refused,
		asked: seat?.asked.length ?? 0,
	};
}

export interface GuardDeps {
	inbox: Pick<Inbox, "list" | "fileOnce">;
	allowCommands(): readonly string[];
	loopsDir?: string;
	now(): number;
	log?(message: string): void;
	controlTarget?(tool: string, input: unknown, cwd: string | undefined): string | undefined;
}

export type Blocked = { block: true; reason: string };

export interface WindowCall {
	declared?: GuardTurn["declared"];
	notShown(reason: string): Blocked;
}

export async function guardCall(call: ToolCallFacts, seat: GuardSeat | undefined, deps: GuardDeps, window?: WindowCall): Promise<Blocked | undefined> {
	const block = (reason: string, message: string): Blocked => {
		deps.log?.(`blocked a ${call.toolName} call: ${reason}`);
		return { block: true, reason: message };
	};
	let verdict: CallVerdict;
	try {
		const cfg: GuardPolicy = { allowCommands: deps.allowCommands(), loopsDir: deps.loopsDir ?? defaultLoopsDir() };
		const conversation = conversationTurn(seat, window);
		if (conversation && CONTROL_PLANE_TOOLS.includes(call.toolName) && deps.controlTarget) {
			const target = deps.controlTarget(call.toolName, call.input, call.cwd);
			if (target !== undefined) call = { ...call, target };
		}
		const turnOf = (findings: readonly Finding[]): GuardTurn => ({ ...guardTurn(seat, findings, deps.now(), window?.declared), ...(conversation ? { conversationTurn: true as const } : {}) });
		verdict = judgeCall(call, turnOf([]), cfg);
		if (verdict.kind !== "allow" && verdict.kind !== "granted") verdict = judgeCall(call, turnOf(seat ? deps.inbox.list() : []), cfg);
	} catch (err: any) {
		return block("the guard could not decide", refusedMessage("the guard could not decide", `the guard failed (${errorText(err)})`));
	}
	switch (verdict.kind) {
		case "allow":
			if (verdict.grantUsed && seat) seat.grantUsed = true;
			return undefined;
		case "granted":
			if (seat) seat.grantUsed = true;
			return undefined;
		case "question": {
			const ask = verdict.ask;
			switch (ask.kind) {
				case "call": {
					const reason = ask.call.reason;
					try {
						const { id, entry } = questionFinding(ask.call, seat!, seat!.seed.origin, stamp(deps.now()));
						await deps.inbox.fileOnce(entry, id);
						seat!.asked.push(entry.ask!.id);
					} catch (err: any) {
						return block(reason, refusedMessage(reason, `the question could not be filed (${errorText(err)})`));
					}
					return block(reason, askedMessage(reason));
				}
				default:
					return unhandledAsk(ask.kind);
			}
		}
		case "asked": {
			const reason = askedReason(call, deps, conversationTurn(seat, window), seat?.lane);
			return block(reason, askedMessage(reason));
		}
		case "refuse":
			if (window && verdict.whyNot.why === "not-shown") return window.notShown(verdict.reason);
			return block(verdict.reason, verdict.whyNot.why === "no-transcript" ? unattendedMessage(verdict.reason) : refusedMessage(verdict.reason, whyNotWords(verdict.whyNot)));
	}
}

function askedReason(call: ToolCallFacts, deps: GuardDeps, conversation: boolean, lane: LaneId | undefined): string {
	return policyNeed(call, call.cwd, { allowCommands: deps.allowCommands(), loopsDir: deps.loopsDir ?? defaultLoopsDir() }, conversation ? true : undefined, lane) ?? call.toolName;
}

function conversationTurn(seat: GuardSeat | undefined, window: WindowCall | undefined): boolean {
	return window !== undefined || (seat !== undefined && parseLane(seat.lane)?.kind === "conversation");
}

export const GUARD_PATH = "<pi-loops sub-agent guard>";

export function subagentGuardExtension(seats: GuardSeats, deps: GuardDeps): Extension {
	const handler = async (...args: unknown[]) => {
		const event = args[0] as { toolName: string; toolCallId: string; parentToolCallId?: string; input?: unknown };
		const ctx = args[1] as { sessionManager?: object; cwd?: string } | undefined;
		return guardCall({ toolName: event.toolName, toolCallId: event.toolCallId, parentToolCallId: event.parentToolCallId, input: event.input, ...(ctx?.cwd ? { cwd: ctx.cwd } : {}) }, seats.of(ctx?.sessionManager), deps);
	};
	return {
		path: GUARD_PATH,
		resolvedPath: GUARD_PATH,
		hidden: true,
		sourceInfo: createSyntheticSourceInfo(GUARD_PATH, { source: "pi-loops" }),
		handlers: new Map([["tool_call", [handler]]]),
		tools: new Map(),
		messageRenderers: new Map(),
		entryRenderers: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	} as unknown as Extension;
}
