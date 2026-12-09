import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { bashOnlySyntax, dangerousCommandReason } from "./danger.ts";
import { BoundedText } from "./hooks.ts";
import { plainLine, redact } from "./redact.ts";
import { defaultLoopsDir } from "./config.ts";
import { errorText } from "./error-text.ts";
import { type ShellSpawn, endTree, shellSpawn, spawnShell } from "./platform.ts";

export interface PathGate {
	kind: "path";
	of: string;
	raw: string;
	resolved: string;
}

export interface CommandGate {
	kind: "command";
	command: string;
}

export const GATE_COMMAND_MAX = 1000;

export interface GatePolicy {
	loopsDir: string;
	allowCommands?: readonly string[];
}

export function defaultGatePolicy(): GatePolicy {
	return { loopsDir: defaultLoopsDir() };
}

export function gateRefusal(command: string, policy: GatePolicy = defaultGatePolicy()): string | undefined {
	const bashOnly = bashOnlySyntax(command);
	if (bashOnly) return `a gate cannot hold ${bashOnly}: the dangerous-command policy cannot read what it runs`;
	return dangerousCommandReason(command, undefined, policy.allowCommands ?? [], policy.loopsDir);
}

export function gateShown(text: string): string {
	return redact(plainLine(text));
}

export function gateCommandWhy(command: string, policy: GatePolicy = defaultGatePolicy()): string | undefined {
	if (!command.trim()) return "a gate needs a command";
	if (command.length > GATE_COMMAND_MAX) return `a gate command is at most ${GATE_COMMAND_MAX} characters`;
	if (gateShown(command) !== command) {
		return plainLine(command) !== command
			? "a gate is one line a person can read: it holds a line break, a control character or an invisible one"
			: "a gate cannot hold a secret: part of this command reads as one, and pi-loops would hide it wherever it shows the gate, so nobody could see all of what runs";
	}
	const refused = gateRefusal(command, policy);
	return refused ? `the gate would be refused when it runs: ${refused}` : undefined;
}

export function commandGateOf(value: unknown): CommandGate | undefined {
	const g = value as Partial<CommandGate> | undefined;
	return g?.kind === "command" && typeof g.command === "string" && g.command.trim() ? { kind: "command", command: g.command } : undefined;
}

export interface CommandReading {
	command: string;
	exit?: number | null;
	stdout?: string;
	why?: string;
	refused?: string;
}

export function commandReadingOf(raw: string): CommandReading | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	const r = parsed as Partial<CommandReading> | null;
	return r && typeof r.command === "string" ? (r as CommandReading) : undefined;
}

export function readingLines(r: CommandReading): string[] {
	const command = `command: ${gateShown(r.command)}`;
	const failed = r.refused !== undefined ? `refused: ${r.refused}` : r.why;
	if (failed !== undefined) return [command, `the gate failed (${failed}), so it did not hold this run; look for yourself what changed`];
	const out = r.stdout ?? "";
	return [command, `exit code: ${r.exit ?? "none"}`, out.trim() ? "output:" : "output: (none)", ...(out.trim() ? out.replace(/\n$/, "").split("\n") : [])];
}

export function readingDigest(r: CommandReading): string | undefined {
	return typeof r.exit === "number" && r.why === undefined && r.refused === undefined && typeof r.stdout === "string" ? commandDigest(r.exit, r.stdout) : undefined;
}

export const GATE_LOOK_EVERY_MS = 60_000;

export interface Precheck {
	v: 1;
	of: string;
	raw: string;
	resolved: string;
}

export type PathState = "present" | "absent" | "unknown";

export type Look = { kind: "path"; state: PathState } | { kind: "command"; digest: string; output: string } | { kind: "failed"; why: string };

export function gateDecision(seen: string | undefined, look: Look): "wake" | "hold" {
	if (look.kind === "path") return look.state === "absent" ? "hold" : "wake";
	if (look.kind === "command") return look.digest === seen ? "hold" : "wake";
	return "wake";
}

export interface Reading {
	look: Look;
	raw: string;
}

export function pathReading(gate: PathGate, state: PathState): Reading {
	return { look: { kind: "path", state }, raw: JSON.stringify({ path: gate.raw, resolved: gate.resolved, state }) };
}

export function precheckOf(gate: PathGate): Precheck {
	return { v: 1, of: gate.of, raw: gate.raw, resolved: gate.resolved };
}

export type PathOnly = { gate: PathGate } | { why: string };

const NETWORK = /^(?:\/\/|\/net\/|\/Network\/)/;
const NETWORK_WHY = "a network path needs the model";

export const PATH_MAX_BYTES = 1024;
export const LOOK_TIMEOUT_MS = 2000;

const EN_VERBS = ["exists", "appears", "is created", "shows up", "is there", "is present"];
const ZH_VERBS = ["存在", "出现", "被创建", "生成"];
const ZH_NOUNS = ["文件", "目录"];
const EN_LEADS = ["when ", "if ", "once "];
const ZH_LEADS = ["当", "如果", "一旦"];
const ZH_TAILS = ["的时候", "时", "后"];
const EN_NOUN = /^(?:the\s+)?(?:(?:file|directory|folder|path)\s+)?/i;

export function pathOnlyCondition(condition: string, at: { cwd: string; home: string }): PathOnly {
	let s = condition.trim().replace(/\s+/g, " ");
	if (!s) return { why: "the condition is empty" };
	s = s.replace(/[.。!！]$/, "").trim();
	const lower = s.toLowerCase();
	const enLead = EN_LEADS.find((w) => lower.startsWith(w));
	if (enLead) s = s.slice(enLead.length).trim();
	else {
		const zhLead = ZH_LEADS.find((w) => s.startsWith(w));
		if (zhLead) s = s.slice(zhLead.length).trim();
	}
	const zhTail = ZH_TAILS.find((w) => s.endsWith(w));
	if (zhTail) s = s.slice(0, -zhTail.length).trim();
	s = s.replace(EN_NOUN, "");

	const token = pathToken(s);
	if ("why" in token) return token;
	const rest = token.rest.trim();
	const verbWhy = verbOnly(rest);
	if (verbWhy) return { why: verbWhy };
	const bad = badPath(token.path);
	if (bad) return { why: bad };
	const resolved = resolvePath(token.path, at);
	if (NETWORK.test(resolved)) return { why: NETWORK_WHY };
	return { gate: { kind: "path", of: condition, raw: token.path, resolved } };
}

function pathToken(s: string): { path: string; rest: string } | { why: string } {
	const q = s[0];
	if (q === '"' || q === "'" || q === "`") {
		const end = s.indexOf(q, 1);
		if (end < 0) return { why: "a quote is not closed" };
		const p = s.slice(1, end);
		if (!p.trim()) return { why: "the quotes hold no path" };
		return { path: p, rest: s.slice(end + 1) };
	}
	const m = /^[^\s"'`]+/.exec(s);
	if (!m) return { why: "no path at the start of the condition" };
	let p = m[0];
	let rest = s.slice(p.length);
	for (const verb of ZH_VERBS) {
		const i = p.indexOf(verb);
		if (i > 0) {
			rest = p.slice(i) + rest;
			p = p.slice(0, i);
			break;
		}
	}
	return { path: p, rest };
}

function verbOnly(rest: string): string | undefined {
	if (!rest) return "no verb: say that the path exists or appears";
	const lower = rest.toLowerCase();
	for (const verb of EN_VERBS) {
		if (lower === verb) return undefined;
		if (lower.startsWith(`${verb} `)) return `an extra clause after "${verb}" needs the model`;
	}
	let zh = rest;
	const noun = ZH_NOUNS.find((n) => zh.startsWith(n));
	if (noun) zh = zh.slice(noun.length).trim();
	for (const verb of ZH_VERBS) {
		if (zh === verb) return undefined;
		if (zh.startsWith(verb)) return `an extra clause after "${verb}" needs the model`;
	}
	return "not only that the path exists or appears";
}

function badPath(p: string): string | undefined {
	if (Buffer.byteLength(p, "utf8") > PATH_MAX_BYTES) return `the path is longer than ${PATH_MAX_BYTES} bytes`;
	if (/[\u0000-\u001f\u007f]/.test(p)) return "the path holds a control character";
	if (p.includes("://")) return "a URL is not a local path";
	if (NETWORK.test(p)) return NETWORK_WHY;
	if (/[*?[\]{}]/.test(p.replace(/^\$\{HOME\}/, ""))) return "a glob matches many paths, not one";
	if (/\$(?!HOME\/|\{HOME\}\/)/.test(p) || /.\$/.test(p)) return "only $HOME is expanded; another variable needs the model";
	if (/^~[^/]/.test(p)) return "only your own home (~/) is expanded";
	if (/^(?:~\/|\$HOME\/|\$\{HOME\}\/|\/|\.\.?\/)/.test(p)) return undefined;
	if (p.includes("/")) return undefined;
	if (/^[^/]+\.[A-Za-z0-9]{1,10}$/.test(p)) return undefined;
	return "not clearly a path: give it a /, a ~/ or a file extension";
}

function resolvePath(p: string, at: { cwd: string; home: string }): string {
	const home = /^(?:~|\$HOME|\$\{HOME\})\//.exec(p);
	if (home) return path.join(at.home, p.slice(home[0].length));
	return path.resolve(at.cwd, p);
}

export function gateOf(rule: { condition: string; gate?: unknown; precheck?: unknown }): PathGate | CommandGate | undefined {
	if (rule.gate !== undefined) {
		const command = commandGateOf(rule.gate);
		if (command) return command;
		const g = rule.gate as Partial<PathGate>;
		return g?.kind === "path" && applies(g, rule.condition) ? { kind: "path", of: g.of!, raw: g.raw!, resolved: g.resolved! } : undefined;
	}
	const w = rule.precheck as Partial<Precheck> | undefined;
	return w?.v === 1 && applies(w, rule.condition) ? { kind: "path", of: w.of!, raw: w.raw!, resolved: w.resolved! } : undefined;
}

function applies(w: { of?: unknown; raw?: unknown; resolved?: unknown }, condition: string): boolean {
	return w.of === condition && typeof w.raw === "string" && typeof w.resolved === "string" && path.isAbsolute(w.resolved);
}

export async function lookAt(g: PathGate, opts: { timeoutMs?: number; stat?: (p: string) => Promise<unknown> } = {}): Promise<PathState> {
	const stat = opts.stat ?? ((p: string) => fs.promises.stat(p));
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<PathState>((resolve) => {
		timer = setTimeout(() => resolve("unknown"), opts.timeoutMs ?? LOOK_TIMEOUT_MS);
	});
	const looked = stat(g.resolved).then(
		(): PathState => "present",
		(err: any): PathState => (err?.code === "ENOENT" || err?.code === "ENOTDIR" ? "absent" : "unknown"),
	);
	try {
		return await Promise.race([looked, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

export const LOOKS_IN_FLIGHT_MAX = 2;

export class PathLooks {
	private readonly rules = new Set<string>();
	private readonly paths = new Set<string>();
	private readonly opts: { timeoutMs?: number; stat?: (p: string) => Promise<unknown>; max?: number };
	constructor(opts: { timeoutMs?: number; stat?: (p: string) => Promise<unknown>; max?: number } = {}) {
		this.opts = opts;
	}

	look(ruleId: string, g: PathGate): Promise<PathState> {
		if (this.rules.has(ruleId) || this.paths.has(g.resolved) || this.paths.size >= (this.opts.max ?? LOOKS_IN_FLIGHT_MAX)) return Promise.resolve("unknown");
		this.rules.add(ruleId);
		this.paths.add(g.resolved);
		const stat = this.opts.stat ?? ((p: string) => fs.promises.stat(p));
		const settled = () => {
			this.rules.delete(ruleId);
			this.paths.delete(g.resolved);
		};
		const tracked = (p: string) => {
			const pending = stat(p);
			pending.then(settled, settled);
			return pending;
		};
		return lookAt(g, { timeoutMs: this.opts.timeoutMs, stat: tracked });
	}
}

export function lookLine(look: PathState | undefined, nextLookAt: number | undefined, clock: (ms: number) => string): string {
	if (look === "present") return "the file is there · the next look asks the model";
	if (look === "unknown") return "could not look at the path · checked by the model";
	const wait = "no model call until the file exists";
	return nextLookAt === undefined ? wait : `next look ${clock(nextLookAt)} · ${wait}`;
}

export const COMMAND_TIMEOUT_MS = 5000;
export const COMMAND_OUTPUT_CHARS = 4000;

export function commandDigest(exitCode: number, stdout: string): string {
	return createHash("sha256").update(`${exitCode}\n${stdout}`).digest("hex");
}

export interface CommandLookOptions {
	cwd: string;
	timeoutMs?: number;
	policy?: GatePolicy;
	refuse?: (command: string) => string | undefined;
}

export async function lookCommand(command: string, opts: CommandLookOptions): Promise<Reading> {
	const refusal = opts.refuse ? opts.refuse(command) : (gateRefusal(command, opts.policy) ?? gateCommandWhy(command, opts.policy));
	if (refusal) return { look: { kind: "failed", why: `refused: ${refusal}` }, raw: JSON.stringify({ command: gateShown(command), refused: refusal }) };
	const timeoutMs = opts.timeoutMs ?? COMMAND_TIMEOUT_MS;
	let how: ShellSpawn;
	try {
		how = await shellSpawn(command);
	} catch (err: any) {
		return { look: { kind: "failed", why: `could not start: ${errorText(err)}` }, raw: JSON.stringify({ command, exit: null, stdout: "", why: `could not start: ${errorText(err)}` }) };
	}
	return new Promise<Reading>((resolve) => {
		const stdout = new BoundedText(COMMAND_OUTPUT_CHARS);
		let done = false;
		let timer: NodeJS.Timeout | undefined;
		const failed = (why: string, exit: number | null) => finish({ look: { kind: "failed", why }, raw: JSON.stringify({ command, exit, stdout: stdout.text(), why }) });
		let proc: ChildProcess | undefined;
		const killGroup = () => {
			if (proc) endTree(proc);
		};
		const finish = (reading: Reading) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			killGroup();
			resolve(reading);
		};
		try {
			proc = spawnShell(how, opts.cwd, { stdout: "pipe", stderr: "ignore" });
		} catch (err: any) {
			failed(`could not start: ${errorText(err)}`, null);
			return;
		}
		proc.stdout?.on("data", (d: Buffer) => stdout.push(d));
		timer = setTimeout(() => failed(`timed out after ${timeoutMs / 1000}s`, null), timeoutMs);
		proc.on("error", (err) => failed(`could not start: ${err.message}`, null));
		proc.on("close", (code) => {
			if (code === null) return failed("ended by a signal", null);
			if (code >= 126) return failed(`exited ${code}`, code);
			const out = Array.from(stdout.text()).slice(0, COMMAND_OUTPUT_CHARS).join("");
			finish({ look: { kind: "command", digest: commandDigest(code, out), output: out }, raw: JSON.stringify({ command, exit: code, stdout: out }) });
		});
	});
}
