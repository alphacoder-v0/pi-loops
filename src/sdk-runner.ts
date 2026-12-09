import * as fs from "node:fs";
import * as path from "node:path";
import { DefaultResourceLoader, type ModelRegistry, ModelRuntime, SessionManager, SettingsManager, createAgentSession, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { envFlag, defaultLoopsDir } from "./config.ts";
import { isInsideDir } from "./paths.ts";
import { previewRedacted } from "./redact.ts";
import { AUTOMATION_TOOLS, type GuardDeps, type GuardReport, GuardSeats, subagentGuardExtension } from "./guard.ts";
import { type ParentRuntimeFlags, type RunnerResult, type SubagentRequest, type SubagentRunner, failedRun, opensExisting } from "./runner.ts";
import type { ToolLimit } from "./ask.ts";
import { PI_BUILTIN_TOOL_NAMES } from "./mcp.ts";
import { projectNeedsTrust } from "./trust.ts";
import { wakeMeTool } from "./tools.ts";
import { clockStore } from "./clock.ts";
import { RequestStore } from "./requests.ts";
import { loopLane } from "./lane.ts";
import { JobStore } from "./store.ts";
import { errorText, providerErrorText } from "./error-text.ts";

export interface InProcessRunnerDeps {
	agentDir: string;
	parentFlags: ParentRuntimeFlags;
	getParentModel: () => Model<any> | undefined;
	getParentModelRuntime?: () => ModelRuntime | ModelRegistry | undefined;
	notice?: (text: string, cwd: string) => void;
	getParentTools?: () => string[] | undefined;
	getParentThinking: () => string | undefined;
	customTools: (req: SubagentRequest) => ToolDefinition<any, any>[] | Promise<ToolDefinition<any, any>[]>;
	isTrusted: (cwd: string) => boolean;
	ownDir: string;
	allowCommands?: () => readonly string[];
	guard?: { seats: GuardSeats; deps: GuardDeps };
	loopsDir?: string;
	budget?: () => DailyBudget;
	log?: (message: string) => void;
}

export interface DailyBudget {
	spent: number;
	cap: number;
}

type Thinking = Parameters<typeof createAgentSession>[0] extends { thinkingLevel?: infer T } | undefined ? T : never;

export function subSessionResources(req: Pick<SubagentRequest, "cwd">, deps: Pick<InProcessRunnerDeps, "agentDir" | "parentFlags" | "isTrusted" | "ownDir" | "log" | "allowCommands" | "guard">): SubSessionResources {
	const trusted = deps.isTrusted(req.cwd);
	const settingsManager = SettingsManager.create(req.cwd, deps.agentDir, { projectTrusted: trusted });
	const f = deps.parentFlags;
	const ownDir = deps.ownDir;
	const loader = new DefaultResourceLoader({
		cwd: req.cwd,
		agentDir: deps.agentDir,
		settingsManager,
		additionalExtensionPaths: f.extensionPaths,
		additionalSkillPaths: f.skillPaths,
		additionalPromptTemplatePaths: f.promptTemplatePaths,
		noExtensions: f.noExtensions,
		noSkills: f.noSkills,
		noContextFiles: f.noContextFiles,
		noPromptTemplates: f.noPromptTemplates,
		noThemes: true,
		systemPrompt: f.systemPrompt,
		appendSystemPrompt: f.appendSystemPrompt,
		extensionsOverride: (base) => {
			base.runtime.invalidate = () => {};
			const guard = deps.guard ?? seatlessGuard(deps);
			return { ...base, extensions: [...base.extensions.filter((e) => !isInsideDir(ownDir, e.resolvedPath) && !isInsideDir(ownDir, e.path)), subagentGuardExtension(guard.seats, guard.deps)] };
		},
	});
	return { settingsManager, loader, trusted };
}

function seatlessGuard(deps: Pick<InProcessRunnerDeps, "log" | "allowCommands">): { seats: GuardSeats; deps: GuardDeps } {
	const inbox: GuardDeps["inbox"] = {
		list: () => [],
		fileOnce: () => Promise.reject(new Error("this runner has no inbox for questions")),
	};
	return { seats: new GuardSeats(), deps: { inbox, allowCommands: () => deps.allowCommands?.() ?? [], now: Date.now, log: deps.log } };
}

export interface SubSessionResources {
	settingsManager: SettingsManager;
	loader: DefaultResourceLoader;
	trusted: boolean;
}

interface LoadedEntry {
	loading: Promise<SubSessionResources>;
	inUse: number;
	lastUsed: number;
	outdated: boolean;
	held: boolean;
	release: () => Promise<void>;
}
const loadedResources = new Map<string, LoadedEntry>();
const untrustedWarned = new Set<string>();
/** The key each (conversation, cwd, trust) set was last loaded under, so an outdated set is dropped rather than kept. */
const loadedKeyFor = new Map<string, string>();

export function resourceStamp(cwd: string, agentDir: string): string {
	const at = (file: string): number => {
		try {
			return fs.statSync(file).mtimeMs;
		} catch {
			return 0;
		}
	};
	const files: string[] = [];
	for (const root of [cwd, path.join(cwd, ".pi"), agentDir]) files.push(path.join(root, "AGENTS.md"), path.join(root, "CLAUDE.md"), path.join(root, "settings.json"));
	for (const dirName of [path.join(cwd, ".pi", "skills"), path.join(cwd, ".agents", "skills"), path.join(agentDir, "skills"), path.join(cwd, ".pi", "extensions"), path.join(agentDir, "extensions"), path.join(cwd, ".pi", "prompts"), path.join(agentDir, "prompts")]) {
		files.push(dirName);
		let entries: string[] = [];
		try {
			entries = fs.readdirSync(dirName);
		} catch {
			continue;
		}
		for (const e of entries) files.push(path.join(dirName, e), path.join(dirName, e, "SKILL.md"));
	}
	return files.map(at).join(",");
}

function releaseEntry(entry: LoadedEntry, cwd: string, deps: Pick<InProcessRunnerDeps, "log">): void {
	entry.release().catch((err: any) => deps.log?.(`resources released in ${cwd}: ${errorText(err)}`));
}

export async function loadedSubSessionResources(req: Pick<SubagentRequest, "cwd" | "sessionFile" | "trusted">, deps: Pick<InProcessRunnerDeps, "agentDir" | "parentFlags" | "isTrusted" | "ownDir" | "log" | "notice" | "allowCommands" | "guard">): Promise<{ resources: SubSessionResources; done: () => void }> {
	const held = req.sessionFile !== undefined;
	const trusted = (held && !!req.trusted) || deps.isTrusted(req.cwd);
	if (!held && !trusted && !untrustedWarned.has(req.cwd) && projectNeedsTrust(req.cwd)) {
		untrustedWarned.add(req.cwd);
		const message = `${req.cwd} is not trusted, so runs there get no project settings, skills or extensions (open pi in that directory and run /trust to change it)`;
		deps.log?.(message);
		deps.notice?.(message, req.cwd);
	}
	const stamp = held ? null : resourceStamp(req.cwd, deps.agentDir);
	const key = JSON.stringify([req.sessionFile ?? null, req.cwd, trusted, deps.agentDir, deps.ownDir, deps.parentFlags, stamp]);
	const slot = JSON.stringify([req.sessionFile ?? null, req.cwd, trusted]);
	const before = loadedKeyFor.get(slot);
	if (before !== undefined && before !== key) {
		const outdated = loadedResources.get(before);
		loadedResources.delete(before);
		if (outdated) {
			outdated.outdated = true;
			if (outdated.inUse === 0) releaseEntry(outdated, req.cwd, deps);
		}
	}
	loadedKeyFor.set(slot, key);
	if (held && !loadedResources.has(key)) await releaseLoadedResources({ keep: HELD_RESOURCES_MAX - 1 });
	let entry = loadedResources.get(key);
	if (!entry) {
		const loading = (async () => {
			const resources = subSessionResources(req, { ...deps, isTrusted: () => trusted });
			await resources.loader.reload();
			for (const e of resources.loader.getExtensions().errors) {
				deps.log?.(`${held ? "held-turn" : "sub-agent"} extension ${e.path}: ${e.error}`);
				if (!held) deps.notice?.(`a loop's extension ${e.path} did not load: ${e.error}`, req.cwd);
			}
			return resources;
		})();
		const created: LoadedEntry = { loading, inUse: 0, lastUsed: Date.now(), outdated: false, held, release: async () => shutdownResources(await loading.catch(() => undefined), req.cwd, deps) };
		loading.catch(() => {
			if (loadedResources.get(key) === created) loadedResources.delete(key);
		});
		loadedResources.set(key, created);
		entry = created;
	}
	const loaded = entry;
	loaded.inUse++;
	let returned = false;
	const done = () => {
		if (returned) return;
		returned = true;
		loaded.inUse = Math.max(0, loaded.inUse - 1);
		loaded.lastUsed = Date.now();
		if (loaded.outdated && loaded.inUse === 0) releaseEntry(loaded, req.cwd, deps);
	};
	try {
		return { resources: await loaded.loading, done };
	} catch (err) {
		done();
		throw err;
	}
}

export const HELD_IDLE_MS = 60 * 60 * 1000;
export const HELD_RESOURCES_MAX = 8;
const HELD_SHUTDOWN_MS = 10_000;

export async function releaseLoadedResources(opts: { now?: number; idleMs?: number; keep?: number } = {}): Promise<number> {
	const now = opts.now ?? Date.now();
	const idleMs = opts.idleMs ?? HELD_IDLE_MS;
	const keep = opts.keep ?? HELD_RESOURCES_MAX;
	const idle = [...loadedResources.entries()].filter(([, e]) => e.inUse === 0).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
	const victims = idle.filter(([, e]) => now - e.lastUsed >= idleMs);
	const heldCount = () => [...loadedResources.values()].filter((e) => e.held).length - victims.filter(([, e]) => e.held).length;
	for (const candidate of idle) {
		if (heldCount() <= keep) break;
		if (candidate[1].held && !victims.includes(candidate)) victims.push(candidate);
	}
	for (const [key] of victims) {
		loadedResources.delete(key);
		for (const [slot, k] of loadedKeyFor) if (k === key) loadedKeyFor.delete(slot);
	}
	await Promise.all(victims.map(([, e]) => e.release()));
	return victims.length;
}

async function shutdownResources(resources: SubSessionResources | undefined, cwd: string, deps: Pick<InProcessRunnerDeps, "agentDir" | "log">): Promise<void> {
	if (!resources) return;
	let session: { extensionRunner: { emit(event: { type: "session_shutdown"; reason: "quit" }): Promise<unknown> }; dispose(): void } | undefined;
	let timer: NodeJS.Timeout | undefined;
	const deadline = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), HELD_SHUTDOWN_MS);
		timer.unref();
	});
	try {
		const created = await Promise.race([createAgentSession({ cwd, agentDir: deps.agentDir, resourceLoader: resources.loader, settingsManager: resources.settingsManager, sessionManager: SessionManager.inMemory(cwd) }), deadline]);
		if (created === "timeout") return;
		session = created.session as unknown as typeof session;
		const sent = await Promise.race([session!.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }), deadline]);
		if (sent === "timeout") deps.log?.(`extensions loaded in ${cwd} did not finish session_shutdown within ${HELD_SHUTDOWN_MS / 1000}s`);
	} catch (err: any) {
		deps.log?.(`extensions loaded in ${cwd}: shutdown failed: ${errorText(err)}`);
	} finally {
		if (timer) clearTimeout(timer);
		if (session) disposeSubSession(session, deps.log);
	}
}

export function unwrapModelRuntime(source: ModelRuntime | ModelRegistry | undefined): ModelRuntime | undefined {
	if (!source) return undefined;
	if (typeof (source as ModelRuntime).getModel === "function") return source as ModelRuntime;
	const inner = (source as unknown as { runtime?: ModelRuntime }).runtime;
	return typeof inner?.getModel === "function" ? inner : undefined;
}

export function resolveRunModel(
	pinned: string | undefined,
	parentModel: Model<any> | undefined,
	runtime: { getModel(provider: string, modelId: string): Model<any> | undefined; hasConfiguredAuth(provider: string): boolean },
): { model?: Model<any>; warning?: string; error?: string } {
	if (!pinned) return { model: parentModel };
	const [provider, ...rest] = pinned.split("/");
	const model = runtime.getModel(provider, rest.join("/"));
	if (model && runtime.hasConfiguredAuth(model.provider)) return { model };
	const reason = model ? "no auth configured" : "model no longer exists";
	if (parentModel) return { model: parentModel, warning: `pinned model ${pinned} is unavailable (${reason}); using ${parentModel.provider}/${parentModel.id}` };
	return { error: `model ${pinned} is not available (${reason}) and the session has none (check /model or /login)` };
}

export function keepBuiltins(active: string[], builtins: string[]): string[] {
	return [...new Set([...active.filter((t) => !PI_BUILTIN_TOOL_NAMES.includes(t)), ...builtins])];
}

function regularFile(file: string): boolean {
	try {
		return fs.lstatSync(file).isFile();
	} catch {
		return false;
	}
}

export interface RunTools {
	tools?: string[];
	builtinTools?: string[];
	keep(active: readonly string[]): string[];
}

export function capTools(req: Pick<SubagentRequest, "tools" | "builtinTools" | "guard">): RunTools {
	const cap = req.guard?.cap;
	if (!cap) return { tools: req.tools, builtinTools: req.builtinTools, keep: (active) => [...active] };
	const list = (limit: ToolLimit): string[] | undefined => (Array.isArray(limit) ? [...limit] : undefined);
	const within = (limit: ToolLimit): readonly string[] | undefined => (limit !== "session" && !Array.isArray(limit) ? (limit as { within: readonly string[] }).within : undefined);
	const grantedTool = req.guard?.grant?.call.tool;
	const granted = grantedTool !== undefined && AUTOMATION_TOOLS.includes(grantedTool) ? grantedTool : undefined;
	const withGranted = (names: readonly string[] | undefined): string[] | undefined => (names && granted !== undefined && !names.includes(granted) ? [...names, granted] : names ? [...names] : undefined);
	const builtins = list(cap.builtinTools);
	const allow = withGranted(list(cap.tools));
	const tools = allow && builtins ? allow.filter((t) => !PI_BUILTIN_TOOL_NAMES.includes(t) || builtins.includes(t)) : allow;
	const cutAll = withGranted(within(cap.tools));
	const cutBuiltins = within(cap.builtinTools);
	return {
		...(tools ? { tools } : {}),
		...(builtins && !tools ? { builtinTools: builtins } : {}),
		keep: (active) => active.filter((t) => (!cutAll || cutAll.includes(t)) && (!cutBuiltins || !PI_BUILTIN_TOOL_NAMES.includes(t) || cutBuiltins.includes(t))),
	};
}

export function asCapped(req: SubagentRequest): SubagentRequest {
	const cap = req.guard?.cap;
	if (!cap) return req;
	const existing = opensExisting(req) !== undefined;
	const model = cap.model ?? (existing ? undefined : req.model);
	const thinking = cap.thinking ?? (existing ? undefined : req.thinking);
	const { model: _model, thinking: _thinking, ...rest } = req;
	return { ...rest, cwd: cap.cwd, timeoutMs: cap.timeoutMs, ...(model === undefined ? {} : { model }), ...(thinking === undefined ? {} : { thinking }) } as SubagentRequest;
}

export function loopRunTools(req: Pick<SubagentRequest, "kind" | "jobId" | "runId">, loopsDir: string): ToolDefinition<any, any>[] {
	if (req.kind !== "loop" || !req.jobId || !req.runId) return [];
	const jobId = req.jobId;
	const jobs = new JobStore(loopsDir);
	const requests = new RequestStore(loopsDir);
	const lane = loopLane(jobId);
	return [wakeMeTool({ jobId, runId: req.runId, job: () => jobs.load().find((job) => job.id === jobId), clock: clockStore(loopsDir), runs: () => jobs.allRuns(), rows: () => (lane ? requests.list(lane) : []) })];
}

export function withOwnTools(run: RunTools, names: readonly string[]): RunTools {
	if (!names.length) return run;
	return { ...run, ...(run.tools ? { tools: [...new Set([...run.tools, ...names])] } : {}), keep: (active) => [...new Set([...run.keep(active), ...active.filter((t) => names.includes(t))])] };
}

export function subSessionTools(req: Pick<SubagentRequest, "tools">, parentTools: string[] | undefined, customTools: Array<{ name: string }>): string[] | undefined {
	const custom = customTools.map((t) => t.name);
	if (req.tools) return [...new Set(req.tools.filter((t) => !parentTools || parentTools.includes(t) || custom.includes(t)))];
	if (!parentTools) return undefined;
	return [...new Set([...parentTools, ...custom])];
}

export function budgetStopReason(budget: DailyBudget | undefined, inFlightCost: number): string | undefined {
	if (!budget || !(budget.cap > 0)) return undefined;
	if (budget.spent + inFlightCost < budget.cap) return undefined;
	const money = (n: number) => `$${n.toFixed(2)}`;
	return `stopped by today's ${money(budget.cap)} daily budget (${money(budget.spent)} already spent, ${money(inFlightCost)} in flight); raise [limits] daily_budget_usd or wait for midnight`;
}

export interface InFlightCosts {
	enter(runId: string | undefined, cost: () => number): () => void;
	total(runId: string | undefined): number;
}

export function createInFlightCosts(remember = 64): InFlightCosts {
	const live = new Set<() => number>();
	const finished = new Map<string, number>();
	return {
		enter(runId, cost) {
			live.add(cost);
			return () => {
				if (!live.delete(cost)) return;
				if (!runId) return;
				finished.set(runId, (finished.get(runId) ?? 0) + cost());
				const oldest = finished.keys().next();
				if (finished.size > remember && !oldest.done) finished.delete(oldest.value);
			};
		},
		total(runId) {
			let sum = runId ? (finished.get(runId) ?? 0) : 0;
			for (const cost of live) sum += cost();
			return sum;
		},
	};
}

export interface RunTelemetry {
	warning?: string;
	retries: number;
	compactions: number;
	cut?: boolean;
}

export function cutAfter(cut: boolean | undefined, e: { type?: string; message?: { role?: string; stopReason?: string } }): boolean | undefined {
	return e.type === "message_end" && e.message?.role === "assistant" ? e.message.stopReason === "length" : cut;
}

type SessionStats = { tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }; cost: number; assistantMessages: number };

export interface RunBaseline {
	messages: number;
	stats: SessionStats;
}

export function usageSince(stats: SessionStats, base?: SessionStats): RunnerResult["usage"] {
	const less = (a: number, b = 0) => Math.max(0, a - b);
	return {
		input: less(stats.tokens.input, base?.tokens.input),
		output: less(stats.tokens.output, base?.tokens.output),
		cacheRead: less(stats.tokens.cacheRead, base?.tokens.cacheRead),
		cacheWrite: less(stats.tokens.cacheWrite, base?.tokens.cacheWrite),
		cost: less(stats.cost, base?.cost),
		turns: less(stats.assistantMessages, base?.assistantMessages),
	};
}

export const LENGTH_STOP_MESSAGE = "the reply was cut at the model's output token limit";

export function collect(
	session: { messages: unknown[]; sessionId: string; sessionFile: string | undefined; getSessionStats(): SessionStats; agent: { state: { errorMessage?: string } } },
	req: Pick<SubagentRequest, "signal" | "timeoutMs"> & Partial<Pick<SubagentRequest, "kind">>,
	timedOut: boolean,
	thrown?: string,
	telemetry?: RunTelemetry,
	budgetStopMessage?: string,
	baseline?: RunBaseline,
): RunnerResult {
	const messages = (session.messages as any[]).slice(baseline?.messages ?? 0);
	const assistant = [...messages].reverse().find((message) => message?.role === "assistant");
	const text = assistant ? (assistant.content as any[]).filter((b) => b?.type === "text").map((b) => b.text).join("\n") : "";
	const stopReason: string | undefined = assistant?.stopReason;
	const cut = stopReason === "length" || telemetry?.cut === true;
	const cutFails = cut && req.kind !== "held";
	const stats = session.getSessionStats();
	const aborted = req.signal?.aborted ?? false;
	const errorMessage = budgetStopMessage ?? thrown ?? (timedOut && req.timeoutMs !== undefined ? `timed out after ${Math.round(req.timeoutMs / 1000)}s` : aborted ? "aborted" : stopReason === "error" ? providerErrorText(assistant?.errorMessage ?? session.agent.state.errorMessage ?? "model error") : cut ? LENGTH_STOP_MESSAGE : undefined);
	const ok = !budgetStopMessage && !timedOut && !aborted && !thrown && stopReason !== "error" && stopReason !== "aborted" && !cutFails && !!assistant;
	return {
		ok,
		exitCode: ok ? 0 : 1,
		timedOut,
		text,
		errorMessage: ok ? undefined : (errorMessage ?? "the sub-agent produced no reply"),
		stopReason: budgetStopMessage ? "aborted" : timedOut ? "error" : stopReason,
		warning: [telemetry?.warning, cut && !cutFails ? LENGTH_STOP_MESSAGE : undefined].filter(Boolean).join("; ") || undefined,
		model: assistant ? `${assistant.provider}/${assistant.model}` : undefined,
		retries: telemetry?.retries,
		compactions: telemetry?.compactions,
		usage: usageSince(stats, baseline?.stats),
		sessionId: session.sessionId,
		sessionFile: session.sessionFile,
	};
}

function runDeadline(ms: number | undefined, expire: () => void): (() => void) | undefined {
	if (ms === undefined) return undefined;
	const maxDelay = 2_147_483_647;
	const end = performance.now() + ms;
	let timer: NodeJS.Timeout;
	function arm(remaining: number): void {
		timer = remaining > maxDelay
			? setTimeout(() => arm(end - performance.now()), maxDelay)
			: setTimeout(expire, remaining);
		timer.unref();
	}
	arm(ms);
	return () => clearTimeout(timer);
}

const STOPPED = Symbol("stopped");
const HELD_CHECK_MS = 2_000;

export function disposeSubSession(session: { dispose(): void }, log?: (message: string) => void): void {
	try {
		session.dispose();
	} catch (err: any) {
		log?.(`sub-agent dispose: ${errorText(err)}`);
	}
}

export function agentFilesStamp(agentDir: string): string {
	const stampOf = (file: string) => {
		try {
			const s = fs.statSync(file);
			return `${s.size}:${s.mtimeMs}`;
		} catch {
			return "none";
		}
	};
	return `${stampOf(path.join(agentDir, "auth.json"))}|${stampOf(path.join(agentDir, "models.json"))}`;
}

export function createInProcessRunner(deps: InProcessRunnerDeps): SubagentRunner {
	const sweep = setInterval(() => {
		releaseLoadedResources().catch((err: any) => deps.log?.(`idle resources: ${errorText(err)}`));
	}, 10 * 60 * 1000);
	sweep.unref();
	const authPath = path.join(deps.agentDir, "auth.json");
	const modelsPath = path.join(deps.agentDir, "models.json");
	let own: { stamp: string; runtime: Promise<ModelRuntime> } | undefined;
	const ownRuntime = () => {
		const stamp = agentFilesStamp(deps.agentDir);
		if (own?.stamp !== stamp) {
			const entry: { stamp: string; runtime: Promise<ModelRuntime> } = {
				stamp,
				runtime: ModelRuntime.create({ authPath, modelsPath }).catch((err) => {
					if (own === entry) own = undefined;
					throw err;
				}),
			};
			own = entry;
		}
		return own.runtime;
	};
	const modelRuntime = async (): Promise<ModelRuntime> => unwrapModelRuntime(deps.getParentModelRuntime?.()) ?? (await ownRuntime());
	const inFlight = createInFlightCosts();

	const runOnce = async (req: SubagentRequest, out: { guard?: GuardReport }): Promise<RunnerResult> => {
		let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
		let unsubscribe: (() => void) | undefined;
		let releaseHeld: (() => void) | undefined;
		let leaveSeat: (() => GuardReport) | undefined;
		let timedOut = false;
		let takenBack = false;
		let budgetStopMessage: string | undefined;
		let stop = () => {};
		const stopped = new Promise<typeof STOPPED>((resolve) => {
			stop = () => resolve(STOPPED);
		});
		const onAbort = () => {
			stop();
			void session?.abort().catch(() => undefined);
		};
		const cancelDeadline = runDeadline(req.timeoutMs, () => {
			timedOut = true;
			onAbort();
		});
		const holdCheck = req.stillHolds
			? setInterval(() => {
					try {
						if (takenBack || req.stillHolds!()) return;
					} catch {
						return;
					}
					takenBack = true;
					onAbort();
				}, HELD_CHECK_MS)
			: undefined;
		holdCheck?.unref();
		req.signal?.addEventListener("abort", onAbort, { once: true });
		let baseline: RunBaseline | undefined;
		const runCost = () => {
			try {
				return Math.max(0, (session?.getSessionStats().cost ?? 0) - (baseline?.stats.cost ?? 0));
			} catch {
				return 0;
			}
		};
		const retireCost = inFlight.enter(req.runId, runCost);
		const overBudget = (): boolean => {
			if (budgetStopMessage) return true;
			let budget: DailyBudget | undefined;
			try {
				budget = deps.budget?.();
			} catch {
				return false;
			}
			const reason = budgetStopReason(budget, inFlight.total(req.runId));
			if (!reason) return false;
			budgetStopMessage = reason;
			deps.log?.(reason);
			onAbort();
			return true;
		};
		const stoppedEarly = () => (takenBack ? failedRun("taken back: a window opened this conversation", { stopReason: "aborted" }) : budgetStopMessage ? failedRun(budgetStopMessage, { stopReason: "aborted" }) : timedOut && req.timeoutMs !== undefined ? failedRun(`timed out after ${Math.round(req.timeoutMs / 1000)}s`, { timedOut: true }) : req.signal?.aborted ? failedRun("aborted", { stopReason: "aborted" }) : undefined);
		const stoppedResult = () => stoppedEarly() ?? failedRun("aborted", { stopReason: "aborted" });
		const untilStopped = async <T>(work: T | Promise<T>): Promise<T | typeof STOPPED> => Promise.race([work, stopped]);
		const telemetry: RunTelemetry = { retries: 0, compactions: 0 };
		try {
			if (overBudget()) return stoppedResult();
			if (req.resume !== undefined && !fs.existsSync(req.resume.file)) return failedRun(`the transcript to resume is gone: ${req.resume.file}`);
			const existing = opensExisting(req);
			let model: Model<any> | undefined;
			try {
				const parent = deps.getParentModel();
				let resolved: ReturnType<typeof resolveRunModel> = { model: parent };
				if (req.model) resolved = resolveRunModel(req.model, parent, await modelRuntime());
				else if (existing) resolved = { model: undefined };
				if (resolved.error) return failedRun(resolved.error);
				model = resolved.model;
				if (resolved.warning) {
					telemetry.warning = resolved.warning;
					deps.log?.(resolved.warning);
				}
				if (!model && !existing) return failedRun("no model is available for the sub-agent (the session has none and the job pins none)");
			} catch (err: any) {
				return failedRun(`model runtime: ${errorText(err)}`);
			}

			const shared = await untilStopped(deps.customTools(req));
			if (shared === STOPPED) return stoppedResult();
			const own = loopRunTools(req, deps.loopsDir ?? defaultLoopsDir());
			const customTools = [...shared, ...own];
			const load = loadedSubSessionResources(req, deps);
			releaseHeld = () => void load.then((h) => h.done()).catch(() => undefined);
			const resources = await untilStopped(load.then((h) => h.resources));
			if (resources === STOPPED) return stoppedResult();
			const allowed = withOwnTools(capTools(req), own.map((tool) => tool.name));
			if (req.resume !== undefined && !regularFile(req.resume.file)) return failedRun(`the transcript to resume is no longer a regular file: ${req.resume.file}`);
			if (req.sessionFile !== undefined && !regularFile(req.sessionFile)) return failedRun(`the conversation's file is gone or is no longer a regular file: ${req.sessionFile}`);
			const sessionManager = existing ? SessionManager.open(existing) : req.sessionDir ? SessionManager.create(req.cwd, req.sessionDir) : SessionManager.inMemory(req.cwd);
			if (req.resume !== undefined && sessionManager.getSessionId() !== req.resume.sessionId) return failedRun(`the transcript to resume opened as another session (${sessionManager.getSessionId()}, not ${req.resume.sessionId}): ${req.resume.file}`);
			if (req.sessionFile !== undefined && sessionManager.getSessionId() !== req.sessionId) return failedRun(`the conversation's file opened as another session (${sessionManager.getSessionId()}, not ${req.sessionId}): ${req.sessionFile}`);
			const created = await untilStopped(
				createAgentSession({
					cwd: req.cwd,
					agentDir: deps.agentDir,
					model,
					thinkingLevel: (req.thinking ?? (existing ? undefined : deps.getParentThinking())) as Thinking,
					tools: subSessionTools(allowed, deps.getParentTools?.(), customTools),
					customTools,
					resourceLoader: resources.loader,
					sessionManager,
					settingsManager: resources.settingsManager,
					modelRuntime: await modelRuntime(),
					sessionStartEvent: { type: "session_start", reason: "new" },
				}),
			);
			if (created === STOPPED) return stoppedResult();
			session = created.session;
			if (allowed.builtinTools && !allowed.tools) session.setActiveToolsByName(keepBuiltins(session.getActiveToolNames(), allowed.builtinTools));
			const active = session.getActiveToolNames();
			const kept = allowed.keep(active);
			if (kept.length !== active.length) session.setActiveToolsByName(kept);
			if (existing) baseline = { messages: session.messages.length, stats: session.getSessionStats() };
			if (session.sessionFile) req.onSessionFile?.(session.sessionFile);
			if (req.guard && deps.guard && session.sessionFile) leaveSeat = deps.guard.seats.enter(sessionManager, session.sessionFile, req.guard).leave;

			const debug = envFlag("LOOPS_DEBUG");
			const label = `${req.kind}/${(req.jobId ?? req.traceId ?? "?").slice(0, 12)}`;
			unsubscribe = session.subscribe((e: any) => {
				if (req.stillHolds && e.type !== "message_update" && !takenBack && !req.stillHolds()) {
					takenBack = true;
					onAbort();
					return;
				}
				if (e.type === "auto_retry_start") {
					telemetry.retries++;
					if (debug) deps.log?.(`debug ${label}: provider retry`);
				} else if (e.type === "message_end") {
					telemetry.cut = cutAfter(telemetry.cut, e);
				} else if (e.type === "compaction_end" && !e.aborted) {
					telemetry.compactions++;
					if (debug) deps.log?.(`debug ${label}: context compacted`);
				} else if (e.type === "turn_end") {
					overBudget();
				} else if (debug && e.type === "tool_execution_start") deps.log?.(`debug ${label}: ${e.toolName} ${previewRedacted(JSON.stringify(e.args ?? {}), 160)}`);
				else if (debug && e.type === "tool_execution_end") deps.log?.(`debug ${label}: ${e.toolName} ${e.isError ? "FAILED" : "ok"}`);
			});
			if (debug) deps.log?.(`debug ${label}: started in ${req.cwd} on ${model?.provider}/${model?.id}`);
			const bound = await untilStopped(session.bindExtensions({ mode: "print", onError: (e) => deps.log?.(`sub-agent extension ${e.extensionPath} ${e.event}: ${e.error}`) }));
			if (bound === STOPPED) return stoppedResult();
			if (overBudget()) return collect(session, req, timedOut, undefined, telemetry, budgetStopMessage, baseline);
			await session.prompt(req.prompt);
			return collect(session, req, timedOut, undefined, telemetry, budgetStopMessage, baseline);
		} catch (err: any) {
			const message = errorText(err);
			if (session) return collect(session, req, timedOut, message, telemetry, budgetStopMessage, baseline);
			return failedRun(budgetStopMessage ?? message, { warning: telemetry.warning });
		} finally {
			cancelDeadline?.();
			clearInterval(holdCheck);
			stop();
			retireCost();
			unsubscribe?.();
			req.signal?.removeEventListener("abort", onAbort);
			if (session) disposeSubSession(session, deps.log);
			releaseHeld?.();
			if (leaveSeat) out.guard = leaveSeat();
		}
	};

	return async (req: SubagentRequest): Promise<RunnerResult> => {
		const out: { guard?: GuardReport } = {};
		const result = await runOnce(asCapped(req), out);
		return out.guard ? { ...result, guard: out.guard } : result;
	};
}
