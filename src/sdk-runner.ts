/**
 * The in-process sub-agent runner, on top of pi's SDK. A run is a new
 * `AgentSession` created inside the interactive pi process — fresh context, its own transcript
 * file, the job's cwd — that shares what the parent has live: the same MCP client instances (a
 * browser tab or database session opened here is the one the loop sees), the parent's `-e`
 * extensions, system prompt and skills, the parent's model unless the job pins one, and the
 * project's trust when the run is in the same project (or one the user trusted before). No child
 * process, nothing re-spawned.
 */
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
	/** The interactive session's current model (used when the job pins none, or when a pin stopped resolving). */
	getParentModel: () => Model<any> | undefined;
	/**
	 * The parent session's live model/auth runtime — an extension has it as `ctx.modelRegistry`.
	 * pi applies `--api-key` to that instance (`dist/main.js:642-651`) and `/login` mutates it, so a
	 * run that borrows it authenticates by the exact path the parent authenticated with, and a
	 * credential rotated in the chat is visible on the next tick. Without it the runner builds its
	 * own from `agentDir`, which is the same credentials by a longer route and one that misses both.
	 */
	getParentModelRuntime?: () => ModelRuntime | ModelRegistry | undefined;
	/** A warning about a project's runs that a window of that project should show (the host's notices). */
	notice?: (text: string, cwd: string) => void;
	/**
	 * The parent session's active tool names, handed to the sub-agent as its tool list. Without them
	 * pi falls back to its four-tool default, which both drops what the session has (grep, find,
	 * web_fetch…) and keeps what the session took away (`-xt`).
	 */
	getParentTools?: () => string[] | undefined;
	getParentThinking: () => string | undefined;
	/** The parent's live tools for this run: every MCP server's tools plus the automation tools at hop 1. */
	customTools: (req: SubagentRequest) => ToolDefinition<any, any>[] | Promise<ToolDefinition<any, any>[]>;
	/** Whether project-local resources in `cwd` may be loaded (the user trusted that project). */
	isTrusted: (cwd: string) => boolean;
	/** pi-loops' own package directory: the sub-session must not load a second copy of this extension. */
	ownDir: string;
	/** Command prefixes the dangerous-command gate lets through (`[danger] allow`). */
	allowCommands?: () => readonly string[];
	/**
	 * The guard's seats and what it files questions with: one per process, shared by the runner and
	 * the extension it adds to every sub-session. Without it no run has a seat, so a dangerous call is
	 * refused and nobody is asked.
	 */
	guard?: { seats: GuardSeats; deps: GuardDeps };
	/** The loops directory `wake_me` writes `clock.json` in; absent, the one this process uses (`defaultLoopsDir`). */
	loopsDir?: string;
	/**
	 * Today's automation spend and the cap it must stay under — `budgetState` from `job-status.ts`, read
	 * *while* a run is in flight rather than only before it is dispatched. A callback, not the
	 * scheduler itself: the scheduler owns the runner, and the runner must not own the scheduler
	 * back. Omitted (a test, a caller with no scheduler) → runs are not measured against a cap.
	 */
	budget?: () => DailyBudget;
	log?: (message: string) => void;
}

/** What `[limits] daily_budget_usd` has been spent against today, and the cap itself (0 = no cap). */
export interface DailyBudget {
	spent: number;
	cap: number;
}

type Thinking = Parameters<typeof createAgentSession>[0] extends { thinkingLevel?: infer T } | undefined ? T : never;

/**
 * The settings and resource loader of one sub-session. Trust is decided here and only here:
 * `SettingsManager.create` defaults a project to trusted (pi's CLI passes false explicitly), so
 * an untrusted cwd must be pinned to false or its `.pi/extensions` would run. pi-loops itself is
 * filtered out of the extension set; the sub-session gets the automation tools as customTools.
 */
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
		// pi-loops itself must not load a second time; the dangerous-command gate is added in its
		// place, because a sub-session is the one place where no user is watching the tool calls.
		extensionsOverride: (base) => {
			// One loaded set is shared by every run in this cwd (`loadedSubSessionResources`), so a
			// finished run's `session.dispose()` — which invalidates its ExtensionRunner and, through
			// it, the runtime the extensions captured at load time (`dist/core/extensions/loader.js:166-176`)
			// — must not make the next run's `pi.*` calls throw "stale ctx" for good. Per-runner
			// staleness, which is what that message is really about, is untouched. The cost is that
			// a `pi.*` action between runs reaches the most recently created session instead of
			// throwing; pi rebinds those to the live session on the next run (`runner.js:160-175`).
			// pi keeps the runtime's stale flag in a closure (`createExtensionRuntime`'s `state`, dist/core/extensions/
			// loader.js), not on the runtime object, so it cannot be read back and restored after `invalidate()`.
			// And `invalidate()` also unsubscribes every event-bus listener the shared extensions made when they
			// loaded, which the next run needs (pi-mcp-adapter's runtime tool calls, say). The shared runtime lives
			// as long as this loaded set, so it is never invalidated; each run's own ExtensionRunner still is.
			base.runtime.invalidate = () => {};
			const guard = deps.guard ?? seatlessGuard(deps);
			return { ...base, extensions: [...base.extensions.filter((e) => !isInsideDir(ownDir, e.resolvedPath) && !isInsideDir(ownDir, e.path)), subagentGuardExtension(guard.seats, guard.deps)] };
		},
	});
	return { settingsManager, loader, trusted };
}

/** The guard of a runner made with no `guard`: no seat is ever entered, so it reads no inbox and files nothing. */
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

/**
 * One loaded extension set, with the runs using it. A loop's or a check's set is one per (cwd,
 * trust, agent dir, parent flags, resource stamp); a held turn's is one per conversation. A set
 * replaced while a run still uses it shuts down when that run ends: shutting it at once closed the
 * running loop's MCP connections under it, whenever a `/model` anywhere rewrote settings.json.
 */
interface LoadedEntry {
	skillsChanged?: () => boolean;
	loading: Promise<SubSessionResources>;
	inUse: number;
	lastUsed: number;
	outdated: boolean;
	/** Set for a held turn's conversation: only these count against `HELD_RESOURCES_MAX`. */
	held: boolean;
	release: () => Promise<void>;
}
const loadedResources = new Map<string, LoadedEntry>();
/** Projects we have already said are untrusted: say it once, not once per run. */
const untrustedWarned = new Set<string>();
/** The key each (conversation, cwd, trust) set was last loaded under, so an outdated set is dropped rather than kept. */
const loadedKeyFor = new Map<string, string>();

// A skill update can preserve the modification time, even when it replaces a file in place.
function modified(file: string): string {
	try {
		const stat = fs.statSync(file);
		return [stat.mtimeMs, stat.ctimeMs, stat.ino, stat.size].join(":");
	} catch {
		return "0";
	}
}

/** A new sibling changes its containing directory, even when every selected file stays the same. */
function skillEdits(loader: SubSessionResources["loader"]) {
	const watched = new Set<string>();
	for (const { filePath, baseDir } of loader.getSkills().skills) {
		watched.add(filePath);
		if (path.basename(filePath) === "SKILL.md") watched.add(path.dirname(baseDir));
	}
	const files = [...watched];
	const times = files.map(modified);
	return () => files.some((file, i) => modified(file) !== times[i]);
}

/**
 * What a sub-session's resources are read from, as file metadata: the project's and pi's
 * AGENTS.md and settings, and their skills, extensions and prompts. A missing file counts as 0.
 */
export function resourceStamp(cwd: string, agentDir: string): string {
	const files: string[] = [];
	for (const root of [cwd, path.join(cwd, ".pi"), agentDir]) files.push(path.join(root, "AGENTS.md"), path.join(root, "CLAUDE.md"), path.join(root, "settings.json"));
	for (const dirName of [path.join(cwd, ".pi", "skills"), path.join(cwd, ".agents", "skills"), path.join(agentDir, "skills"), path.join(cwd, ".pi", "extensions"), path.join(agentDir, "extensions"), path.join(cwd, ".pi", "prompts"), path.join(agentDir, "prompts")]) {
		files.push(dirName);
		let entries: string[] = [];
		try {
			entries = fs.readdirSync(dirName);
		} catch {
			continue; // no such directory
		}
		for (const e of entries) files.push(path.join(dirName, e));
	}
	return files.map(modified).join(",");
}

/** A loaded set no run uses any more: its extensions get their `session_shutdown`, logged if that fails. */
function releaseEntry(entry: LoadedEntry, cwd: string, deps: Pick<InProcessRunnerDeps, "log">): void {
	entry.release().catch((err: any) => deps.log?.(`resources released in ${cwd}: ${errorText(err)}`));
}

/** Said once per project: pi's trust prompt offers "trust the parent folder", which records the
 * parent and deletes the child entry, and "this session only", which records nothing — so a run can
 * silently lose the project's AGENTS.md, skills, extensions and settings. */
function warnUntrusted(cwd: string, deps: Pick<InProcessRunnerDeps, "log" | "notice">): void {
	if (untrustedWarned.has(cwd) || !projectNeedsTrust(cwd)) return;
	untrustedWarned.add(cwd);
	const message = `${cwd} is not trusted, so runs there get no project settings, skills or extensions (open pi in that directory and run /trust to change it)`;
	deps.log?.(message);
	deps.notice?.(message, cwd);
}

/** The set a slot's key replaces, marked outdated and released once the runs using it have ended:
 * its extensions get their session_shutdown, or each edit would leave a live copy behind. */
function evictOutdated(slot: string, key: string, cwd: string, deps: Pick<InProcessRunnerDeps, "log" | "notice" | "guard">): void {
	const before = loadedKeyFor.get(slot);
	if (before === undefined) return;
	const outdated = loadedResources.get(before);
	if (before === key && !outdated?.skillsChanged?.()) return;
	loadedResources.delete(before);
	if (!outdated) return;
	outdated.outdated = true;
	if (outdated.inUse === 0) releaseEntry(outdated, cwd, deps);
}

/**
 * The loaded resources for one run, loaded once and then shared. pi re-invokes every extension
 * factory on each `reload()` and keys its module cache by a single process-global cwd
 * (`dist/core/extensions/loader.js:115-129`), so loading per run both re-instantiates the parent's
 * extensions — `pi -e ./browser.ts` opens a browser every tick, and that run's `session_shutdown`
 * closes the one the interactive session is still using, since the module (and whatever it holds)
 * is shared — and wipes that cache whenever a run's cwd differs from this process's. Sharing one
 * loaded set per cwd is the trade, and this is its cost: runs that overlap in one cwd share
 * extension instances, and an extension file edited on disk needs a pi restart to take effect.
 *
 * A held turn (`req.sessionFile`) gets a set of its own conversation instead, kept for that
 * conversation's later turns: one set per conversation, not per cwd, so a `pi.*` action from an
 * extension between turns can only reach another turn of the same conversation, never a loop's
 * throwaway session or someone else's chat. At most `HELD_RESOURCES_MAX` conversations keep one.
 *
 * The trust decision is part of the key, so a loader built for a trusted project can never be
 * handed to an untrusted cwd. Every set is released after an hour idle and when the host stops.
 */

export async function loadedSubSessionResources(req: Pick<SubagentRequest, "cwd" | "sessionFile" | "trusted">, deps: Pick<InProcessRunnerDeps, "agentDir" | "parentFlags" | "isTrusted" | "ownDir" | "log" | "notice" | "allowCommands" | "guard">): Promise<{ resources: SubSessionResources; done: () => void }> {
	const held = req.sessionFile !== undefined;
	// Loops and checks: saved trust for this exact directory only. A held turn's owner trust goes to its own loader.
	const trusted = (held && !!req.trusted) || deps.isTrusted(req.cwd);
	// Worth saying out loud once per project: pi's trust prompt offers "trust the parent folder",
	// which records the parent and deletes the child entry, and "this session only", which records
	// nothing — so a run can silently lose the project's AGENTS.md, skills, extensions and settings.
	if (!held && !trusted) warnUntrusted(req.cwd, deps);
	// The files a loop's set was loaded from, by modification time: a background process lives for days,
	// and an AGENTS.md or a skill edited meanwhile must reach the next run, as a new window's would.
	const stamp = held ? null : resourceStamp(req.cwd, deps.agentDir);
	const key = JSON.stringify([req.sessionFile ?? null, req.cwd, trusted, deps.agentDir, deps.ownDir, deps.parentFlags, stamp]);
	// Per conversation, directory and trust: a trusted and an untrusted run in one directory do not evict each other.
	const slot = JSON.stringify([req.sessionFile ?? null, req.cwd, trusted]);
	evictOutdated(slot, key, req.cwd, deps);
	loadedKeyFor.set(slot, key);
	if (held && !loadedResources.has(key)) await releaseLoadedResources({ keep: HELD_RESOURCES_MAX - 1 });
	// Read after that await: another load of this key may have begun meanwhile, and it is shared, so no
	// set is left out of the map, never to get its session_shutdown.
	let entry = loadedResources.get(key);
	if (!entry) {
		const loading = (async () => {
			const resources = subSessionResources(req, { ...deps, isTrusted: () => trusted });
			await resources.loader.reload();
			// Once per load, not once per run: the errors are a property of the extension set.
			for (const e of resources.loader.getExtensions().errors) {
				deps.log?.(`${held ? "held-turn" : "sub-agent"} extension ${e.path}: ${e.error}`);
				if (!held) deps.notice?.(`a loop's extension ${e.path} did not load: ${e.error}`, req.cwd);
			}
			return resources;
		})();
		const created: LoadedEntry = { loading, inUse: 0, lastUsed: Date.now(), outdated: false, held, release: async () => shutdownResources(await loading.catch(() => undefined), req.cwd, deps) };
		loading.catch(() => {
			if (loadedResources.get(key) === created) loadedResources.delete(key); // a failed load (a package install, say) must not be cached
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
		const resources = await loaded.loading;
		if (!held) loaded.skillsChanged ??= skillEdits(resources.loader);
		return { resources, done };
	} catch (err) {
		done();
		throw err;
	}
}

/** A set is released after this long without a run. */
export const HELD_IDLE_MS = 60 * 60 * 1000;
/** At most this many conversations keep their held-turn resources at once. */
export const HELD_RESOURCES_MAX = 8;
/** How long a release may take to send `session_shutdown` before it gives up waiting. */
const HELD_SHUTDOWN_MS = 10_000;

/**
 * Release cached sets that no run is using: those idle for `idleMs`, then the least recently used
 * conversations' sets until at most `keep` of those remain. The background process lives for weeks,
 * and a project whose loops were removed kept its extensions' timers and sockets until then.
 * `{ idleMs: 0, keep: 0 }` releases everything idle (the host stopping). Returns how many were released.
 */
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
	// In parallel: each release is bounded on its own, and the host stopping waits on all of them.
	await Promise.all(victims.map(([, e]) => e.release()));
	return victims.length;
}

/**
 * Tell a released set's extensions to shut down, then drop it: a throwaway in-memory session built on
 * that set sends `session_shutdown`, and is disposed whatever happens. Bounded, because an extension
 * that never answers must not hold up the host.
 */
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

/**
 * The parent's `ctx.modelRegistry` is only a synchronous facade over the session's `ModelRuntime`
 * (`dist/core/model-registry.d.ts`), and `createAgentSession` needs the runtime itself — unwrap it
 * here so the caller can hand over whichever it has.
 */
export function unwrapModelRuntime(source: ModelRuntime | ModelRegistry | undefined): ModelRuntime | undefined {
	if (!source) return undefined;
	if (typeof (source as ModelRuntime).getModel === "function") return source as ModelRuntime;
	const inner = (source as unknown as { runtime?: ModelRuntime }).runtime;
	return typeof inner?.getModel === "function" ? inner : undefined;
}

/**
 * The model for one run. A job that pins no model reads the parent's live model when it fires, so
 * a loop follows the session it was set up in. A job may pin one, but a pin that stopped resolving
 * — provider removed, credential deleted, model renamed — must not fail this tick and every tick
 * after it forever; it falls back to the session's model and says so. `getModel` alone is not
 * enough: pi's own restore path pairs it with `hasConfiguredAuth` (`dist/core/sdk.js:89`), or a
 * model still in the catalogue with no credential blows up inside `session.prompt()`.
 */
export function resolveRunModel(
	pinned: string | undefined,
	parentModel: Model<any> | undefined,
	runtime: { getModel(provider: string, modelId: string): Model<any> | undefined; hasConfiguredAuth(provider: string): boolean },
): { model?: Model<any>; warning?: string; error?: string } {
	if (!pinned) return { model: parentModel };
	const [provider, ...rest] = pinned.split("/");
	const model = runtime.getModel(provider, rest.join("/"));
	if (model && runtime.hasConfiguredAuth(model.provider)) return { model };
	const reason = model ? "no auth configured" : "model no longer exists"; // pi's own wording (`dist/core/model-resolver.js:547`)
	if (parentModel) return { model: parentModel, warning: `pinned model ${pinned} is unavailable (${reason}); using ${parentModel.provider}/${parentModel.id}` };
	return { error: `model ${pinned} is not available (${reason}) and the session has none (check /model or /login)` };
}

/** `active` with its built-in tools replaced by `builtins`; every other tool is left as it is. */
export function keepBuiltins(active: string[], builtins: string[]): string[] {
	return [...new Set([...active.filter((t) => !PI_BUILTIN_TOOL_NAMES.includes(t)), ...builtins])];
}

/** Whether `file` is a regular file itself: not a link, a FIFO or a directory. */
function regularFile(file: string): boolean {
	try {
		return fs.lstatSync(file).isFile();
	} catch {
		return false; // gone since the check above
	}
}

/** The tools a run is made with, then `keep`: the cut of its active tools, which only takes tools away. */
export interface RunTools {
	tools?: string[];
	builtinTools?: string[];
	keep(active: readonly string[]): string[];
}

/**
 * The tools of a run. A request with a guard seat has the tools of its cap and nothing of its own:
 * a list is the allowlist or the built-ins the session is made with (when both are lists, a built-in
 * the built-ins leave out is taken out of the allowlist); `within` cuts what the session gives, after
 * it is made. A request with no seat keeps its own `tools` and `builtinTools`. One tool is added to a
 * cap's list: the pi-loops tool a grant admits (src/guard.ts `AUTOMATION_TOOLS`), which a declared
 * list never names and the guard's declared check lets through, so a yes to it can run. Nothing else
 * is added.
 */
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

/**
 * A request as it runs: a seated one takes its cwd, timeout, model and thinking level from its cap,
 * whatever else it names. A model or a thinking level the cap does not pin is the transcript's own
 * when the request opens one, and the request's (the session's) for a new one.
 */
export function asCapped(req: SubagentRequest): SubagentRequest {
	const cap = req.guard?.cap;
	if (!cap) return req;
	const existing = opensExisting(req) !== undefined;
	const model = cap.model ?? (existing ? undefined : req.model);
	const thinking = cap.thinking ?? (existing ? undefined : req.thinking);
	const { model: _model, thinking: _thinking, ...rest } = req;
	return { ...rest, cwd: cap.cwd, timeoutMs: cap.timeoutMs, ...(model === undefined ? {} : { model }), ...(thinking === undefined ? {} : { thinking }) } as SubagentRequest;
}

/**
 * The tools a loop's run has whatever its job's `--tools` say, as every run has the guard: `wake_me`,
 * bound to the run's own job (design 3.3). None for any other run: a check, a checker, a
 * conversation's turn.
 */
export function loopRunTools(req: Pick<SubagentRequest, "kind" | "jobId" | "runId">, loopsDir: string): ToolDefinition<any, any>[] {
	if (req.kind !== "loop" || !req.jobId || !req.runId) return [];
	const jobId = req.jobId;
	const jobs = new JobStore(loopsDir);
	const requests = new RequestStore(loopsDir);
	const lane = loopLane(jobId);
	return [wakeMeTool({ jobId, runId: req.runId, job: () => jobs.load().find((job) => job.id === jobId), clock: clockStore(loopsDir), runs: () => jobs.allRuns(), rows: () => (lane ? requests.list(lane) : []) })];
}

/** `run` with `names` added to its list and never cut: a run's own tools are not the job's to declare. */
export function withOwnTools(run: RunTools, names: readonly string[]): RunTools {
	if (!names.length) return run;
	return { ...run, ...(run.tools ? { tools: [...new Set([...run.tools, ...names])] } : {}), keep: (active) => [...new Set([...run.keep(active), ...active.filter((t) => names.includes(t))])] };
}

/**
 * The tool allowlist for one run. A job's own `--tools` is an allowlist over what the parent has
 * (never a way to gain a tool the session gave up), and keeps the custom tools it names; with no
 * `--tools` the run inherits the parent's active set, and the custom tools (this run's MCP servers
 * and the automation tools) are added, because pi's allowlist filters those too. With no parent
 * session (pi-loops in the background has none), `--tools` keeps every tool it names, and no
 * `--tools` is pi's own default.
 */
export function subSessionTools(req: Pick<SubagentRequest, "tools">, parentTools: string[] | undefined, customTools: Array<{ name: string }>): string[] | undefined {
	const custom = customTools.map((t) => t.name);
	if (req.tools) return [...new Set(req.tools.filter((t) => !parentTools || parentTools.includes(t) || custom.includes(t)))];
	if (!parentTools) return undefined; // no parent session (the headless host): pi's own default
	return [...new Set([...parentTools, ...custom])];
}

/**
 * Why a run in flight has to stop, or undefined while it may go on. `[limits] daily_budget_usd` is
 * a *daily total*, so a run is measured against what today has already cost plus everything this
 * process has in flight, its own cost included: consulted only at the entrance, the cap would bound
 * the rate of dispatch rather than the bill. `cap <= 0` is "no cap", which is the default.
 */
export function budgetStopReason(budget: DailyBudget | undefined, inFlightCost: number): string | undefined {
	if (!budget || !(budget.cap > 0)) return undefined;
	if (budget.spent + inFlightCost < budget.cap) return undefined;
	const money = (n: number) => `$${n.toFixed(2)}`;
	// The first 80 characters are all `/cron runs` shows, so the cap and the word budget come first:
	// a run stopped on purpose must not be read as a run that broke.
	return `stopped by today's ${money(budget.cap)} daily budget (${money(budget.spent)} already spent, ${money(inFlightCost)} in flight); raise [limits] daily_budget_usd or wait for midnight`;
}

/**
 * What this process has spent that the run log does not know about yet. The cap is measured against
 * the run log, and a record only lands there when the run finishes: without this every run in
 * flight would be measured as if the ones beside it were free, and three runs admitted in the same
 * tick could each spend the whole cap.
 */
export interface InFlightCosts {
	/** Register a run's live cost. The returned function retires it once the run is over. */
	enter(runId: string | undefined, cost: () => number): () => void;
	/** Uncommitted spend as this run must see it: every live run, plus this run's finished siblings. */
	total(runId: string | undefined): number;
}

export function createInFlightCosts(remember = 64): InFlightCosts {
	const live = new Set<() => number>();
	// A run's own finished sub-agents: `--verify` makes the checker a second sub-agent of the same
	// run (same `runId`), and it must not be measured as though the maker before it had been free.
	// Read only by a request carrying that id, which cannot double-count: the run's record — the
	// thing that would count the maker a second time — is not written until its checker is done.
	// Nothing tells the runner when that happens, so the map is simply bounded instead of cleared.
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

/** What a run had to do to get through, counted off the session's events (nobody else sees them). */
export interface RunTelemetry {
	warning?: string;
	retries: number;
	compactions: number;
	/**
	 * The model's last reply ended at its output limit (`cutAfter`). pi takes such a reply out of the
	 * conversation to compact and ask again, so when no reply comes back, this is the only trace of it.
	 */
	cut?: boolean;
}

/** `cut` after one event of the run: each reply of the model sets it, so a whole reply after a cut one clears it. */
export function cutAfter(cut: boolean | undefined, e: { type?: string; message?: { role?: string; stopReason?: string } }): boolean | undefined {
	return e.type === "message_end" && e.message?.role === "assistant" ? e.message.stopReason === "length" : cut;
}

type SessionStats = { tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }; cost: number; assistantMessages: number };

/**
 * Where a held turn started: the conversation it opened already had messages and a cost, and pi's
 * stats add up the whole file. Everything this run reports is measured from here.
 */
export interface RunBaseline {
	messages: number;
	stats: SessionStats;
}

/** This run's share of a session's stats: everything, or what was added since `base`. */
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

/**
 * A reply the model ended at its output limit is cut, and so are the tags in it: the run failed, as
 * pi's print mode exits 1 for it. So is a run whose cut reply pi took out to try again, when no
 * reply came back (`RunTelemetry.cut`). A held turn's cut reply is not a failure: see `collect`.
 */
export const LENGTH_STOP_MESSAGE = "the reply was cut at the model's output token limit";

/** The run's last assistant reply: its text joined, and its stop reason. Only the messages scanned are this turn's. */
function replyScan(messages: any[]): { assistant: any; text: string; stopReason: string | undefined } {
	const assistant = [...messages].reverse().find((message) => message?.role === "assistant");
	const text = assistant ? (assistant.content as any[]).filter((b) => b?.type === "text").map((b) => b.text).join("\n") : "";
	return { assistant, text, stopReason: assistant?.stopReason };
}

/** The warning the record carries: the run's own, then the cut a held turn absorbed. */
function warningOf(telemetry: RunTelemetry | undefined, cut: boolean, cutFails: boolean): string | undefined {
	return [telemetry?.warning, cut && !cutFails ? LENGTH_STOP_MESSAGE : undefined].filter(Boolean).join("; ") || undefined;
}

/** The replying model's `provider/model`, when there was a reply. */
function modelOf(assistant: any): string | undefined {
	return assistant ? `${assistant.provider}/${assistant.model}` : undefined;
}

/** Whether the run counts as ok: nothing stopped it, its reply is there, and no failure mark. */
function outcomeOk(input: { budgetStop: boolean; timedOut: boolean; aborted: boolean; thrown?: string; stopReason?: string; cutFails: boolean; hasReply: boolean }): boolean {
	return !input.budgetStop && !input.timedOut && !input.aborted && !input.thrown && input.stopReason !== "error" && input.stopReason !== "aborted" && !input.cutFails && input.hasReply;
}

/** The stop reason the record carries: a budget stop reports the abort it performed; a timeout reports the failure it is. */
function stopReasonOf(budgetStop: boolean, timedOut: boolean, stopReason: string | undefined): string | undefined {
	if (budgetStop) return "aborted";
	if (timedOut) return "error";
	return stopReason;
}

/** Why the run failed, in the order the schedulers read it: a deliberate stop, a throw, the deadline, an abort, the provider, the cut. */
function failureMessage(input: { budgetStopMessage?: string; thrown?: string; timedOut: boolean; timeoutMs?: number; aborted: boolean; stopReason?: string; providerError: string; cut: boolean }): string | undefined {
	if (input.budgetStopMessage != null) return input.budgetStopMessage;
	if (input.thrown !== undefined) return input.thrown;
	if (input.timedOut && input.timeoutMs !== undefined) return `timed out after ${Math.round(input.timeoutMs / 1000)}s`;
	if (input.aborted) return "aborted";
	if (input.stopReason === "error") return input.providerError;
	if (input.cut) return LENGTH_STOP_MESSAGE;
	return undefined;
}

/** A finished (or failed) sub-session, reduced to what the schedulers record. */
export function collect(
	session: { messages: unknown[]; sessionId: string; sessionFile: string | undefined; getSessionStats(): SessionStats; agent: { state: { errorMessage?: string } } },
	req: Pick<SubagentRequest, "signal" | "timeoutMs"> & Partial<Pick<SubagentRequest, "kind">>,
	timedOut: boolean,
	thrown?: string,
	telemetry?: RunTelemetry,
	/** Set when the daily budget stopped this run: it outranks the abort it had to use to do it. */
	budgetStopMessage?: string,
	baseline?: RunBaseline,
): RunnerResult {
	// Only this run's messages: in a conversation that already had answers, the last one before this
	// turn is not this turn's reply, and a turn that produced none must not borrow it.
	const reply = replyScan((session.messages as any[]).slice(baseline?.messages ?? 0));
	const { assistant, text, stopReason } = reply;
	// The last reply the model gave, kept or taken out by pi; a tool call before it is not a reply to it.
	const cut = stopReason === "length" || telemetry?.cut === true;
	// A held turn is a turn of the conversation, as it is in a window, where pi shows a cut reply and the turn ends.
	const cutFails = cut && req.kind !== "held";
	const stats = session.getSessionStats();
	const aborted = req.signal?.aborted ?? false;
	const errorMessage = failureMessage({ budgetStopMessage, thrown, timedOut, timeoutMs: req.timeoutMs, aborted, stopReason, providerError: providerErrorText(assistant?.errorMessage ?? session.agent.state.errorMessage ?? "model error"), cut });
	const ok = outcomeOk({ budgetStop: !!budgetStopMessage, timedOut, aborted, thrown, stopReason, cutFails, hasReply: !!assistant });
	return {
		ok,
		exitCode: ok ? 0 : 1,
		timedOut,
		text,
		errorMessage: ok ? undefined : (errorMessage ?? "the sub-agent produced no reply"),
		// A budget stop is deliberate, so it reports the abort it performed rather than whatever the
		// model was in the middle of: the schedulers read `aborted` as "this was not the job failing"
		// — the slot goes back, the failure streak is untouched and a one-shot is not retired — which
		// is exactly right for a run the cap ended, and is what an abort mid-call reports anyway.
		// A timeout is the opposite: the job did fail, so it must not report the abort that the
		// deadline used to stop it. The slot is spent and the failure is counted.
		stopReason: stopReasonOf(!!budgetStopMessage, timedOut, stopReason),
		warning: warningOf(telemetry, cut, cutFails),
		model: modelOf(assistant),
		// A run that silently retried five times or compacted twice must not look like a clean one.
		retries: telemetry?.retries,
		compactions: telemetry?.compactions,
		usage: usageSince(stats, baseline?.stats),
		sessionId: session.sessionId,
		sessionFile: session.sessionFile,
	};
}

// Node converts delays above this limit to 1 ms. Arm long deadlines in parts.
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

/** Resolved when the run's deadline or its abort signal fires; raced against every setup step. */
const STOPPED = Symbol("stopped");
/** How often a held turn looks whether a window took its conversation back, between events. */
const HELD_CHECK_MS = 2_000;

/**
 * End of one run. No `session_shutdown`: the extension instances are shared with the runs that
 * follow and, through pi's process-global module cache, with the parent's own instances — a
 * sub-run's shutdown would close the browser the interactive session is still using, and a run is
 * a guest in this process rather than its owner. `dispose()` stays: it is per-session (abort,
 * listeners, that session's own resources).
 */
export function disposeSubSession(session: { dispose(): void }, log?: (message: string) => void): void {
	try {
		session.dispose();
	} catch (err: any) {
		log?.(`sub-agent dispose: ${errorText(err)}`);
	}
}

/** What the background's own model runtime is built from, as a stamp: its agent dir's auth.json and models.json (size and mtime, or none). A change of either rebuilds it. */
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
	// Conversations whose held turns stopped coming give their extensions back within the idle window.
	// So do the loops' shared sets that no run has used for as long.
	const sweep = setInterval(() => {
		releaseLoadedResources().catch((err: any) => deps.log?.(`idle resources: ${errorText(err)}`));
	}, 10 * 60 * 1000);
	sweep.unref();
	// Only a fallback for the headless host, which has no interactive session to borrow from. It
	// reads the credentials and the models of *this* agent dir, and is rebuilt when either changes on
	// disk, so a rotated key, a fresh `pi login` or a model added to models.json is picked up without
	// restarting the host.
	const authPath = path.join(deps.agentDir, "auth.json");
	const modelsPath = path.join(deps.agentDir, "models.json");
	let own: { stamp: string; runtime: Promise<ModelRuntime> } | undefined;
	const ownRuntime = () => {
		const stamp = agentFilesStamp(deps.agentDir);
		if (own?.stamp !== stamp) {
			const entry: { stamp: string; runtime: Promise<ModelRuntime> } = {
				stamp,
				runtime: ModelRuntime.create({ authPath, modelsPath }).catch((err) => {
					if (own === entry) own = undefined; // a failed creation must not be cached forever
					throw err;
				}),
			};
			own = entry;
		}
		return own.runtime;
	};
	const modelRuntime = async (): Promise<ModelRuntime> => unwrapModelRuntime(deps.getParentModelRuntime?.()) ?? (await ownRuntime());
	// Shared by every run this runner starts, so each one is measured against what the others are
	// spending right now and not only against what the run log has already been told.
	const inFlight = createInFlightCosts();

	/** `out.guard` is set in the `finally`, after the result is made: the guard's report covers the whole run. */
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
			// pi's abort can reject (a provider connection already torn down); the run is over either
			// way, and an unhandled rejection here would end the parent session, not just the run.
			void session?.abort().catch(() => undefined);
		};
		// The deadline covers resource loading and session creation too, not just the prompt.
		const cancelDeadline = runDeadline(req.timeoutMs, () => {
			timedOut = true;
			onAbort();
		});
		// A quiet tool (a long `sleep`, a build) sends no events, so the per-event check below would
		// see a window take the conversation back only when it ends, and the turn would go on writing
		// into a conversation a person is now using. A held turn also looks on a clock.
		const holdCheck = req.stillHolds
			? setInterval(() => {
					try {
						if (takenBack || req.stillHolds!()) return;
					} catch {
						return; // a lease that cannot be read now is not one taken away: the next look decides
					}
					takenBack = true;
					onAbort();
				}, HELD_CHECK_MS)
			: undefined;
		holdCheck?.unref();
		req.signal?.addEventListener("abort", onAbort, { once: true });
		// This run's own live cost, and its place in what the process has in flight. Retired in the
		// `finally` below, before the session is disposed, so its final cost is still readable there.
		let baseline: RunBaseline | undefined;
		const runCost = () => {
			try {
				return Math.max(0, (session?.getSessionStats().cost ?? 0) - (baseline?.stats.cost ?? 0));
			} catch {
				return 0; // a half-built or already disposed session has nothing to report
			}
		};
		const retireCost = inFlight.enter(req.runId, runCost);
		/**
		 * Whether the daily budget has to stop this run — and if so, stops it. The abort is the
		 * timeout's: pi's `session.abort()`, the same `stopped` race, the same `collect()` at the end,
		 * so the run is recorded with its cost, the slot is handed back and the schedule keeps its
		 * next appointment. Only the reason differs, and it has to: `/cron runs` would otherwise show
		 * a deliberate stop exactly like a job that broke.
		 */
		const overBudget = (): boolean => {
			if (budgetStopMessage) return true;
			let budget: DailyBudget | undefined;
			try {
				budget = deps.budget?.();
			} catch {
				return false; // an unreadable run log must not fail the run (`budgetState` reads it too)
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
		// Until the session exists there is nothing for `abort()` to reach, and setup is not quick:
		// `loader.reload()` shells out to npm/git for a project's `settings.json` packages, so a
		// stalled clone would hold the job's running claim and a concurrency slot forever. So every
		// setup step is raced against the run's own deadline, not only the model call after them.
		// The step itself keeps running detached — an npm install cannot be cancelled — but the run
		// gives its slot back on time and the finished load still lands in the shared cache.
		const untilStopped = async <T>(work: T | Promise<T>): Promise<T | typeof STOPPED> => Promise.race([work, stopped]);
		const telemetry: RunTelemetry = { retries: 0, compactions: 0 };
		try {
			// Before anything is bought: the day can go over between the dispatcher admitting this run
			// and the run reaching here, because the runs admitted with it are spending in parallel.
			// Setting up is not free either — loading a project's packages shells out to npm/git.
			if (overBudget()) return stoppedResult();
			// The transcript to resume is gone: the run fails here.
			if (req.resume !== undefined && !fs.existsSync(req.resume.file)) return failedRun(`the transcript to resume is gone: ${req.resume.file}`);
			const existing = opensExisting(req);
			let model: Model<any> | undefined;
			// The run's model: the parent's, or the pinned one out of the catalogue. A failure here is
			// the run's result, so the caller returns it unchanged.
			const resolveModel = async (): Promise<RunnerResult | undefined> => {
				try {
					const parent = deps.getParentModel();
					// Only a pinned model needs the catalogue; the parent's model is already resolved.
					let resolved: ReturnType<typeof resolveRunModel> = { model: parent };
					if (req.model) resolved = resolveRunModel(req.model, parent, await modelRuntime());
					else if (existing) resolved = { model: undefined }; // a conversation or a transcript keeps the model it was using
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
				return undefined;
			};

			let customTools: Awaited<ReturnType<typeof deps.customTools>> | undefined;
			let resources: Awaited<Awaited<ReturnType<typeof loadedSubSessionResources>>["resources"]> | undefined;
			let allowed: ReturnType<typeof withOwnTools> | undefined;
			// The run's tools and resource set, borrowed and handed back however the run ends.
			// A stopped setup is the run's stopped result; anything else is undefined, to continue.
			const loadResources = async (): Promise<(RunnerResult & {}) | undefined> => {
				const shared = await untilStopped(deps.customTools(req));
				if (shared === STOPPED) return stoppedResult();
				const own = loopRunTools(req, deps.loopsDir ?? defaultLoopsDir());
				customTools = [...shared, ...own];
				// A held turn runs in someone's conversation, so its loaded set is that conversation's own;
				// both kinds of set stub `invalidate` (`subSessionResources`).
				// A held turn borrows its conversation's cached set and hands it back however the run ends.
				// A loop's run borrows the shared set the same way, so a newer set does not shut this one under it.
				const load = loadedSubSessionResources(req, deps);
				releaseHeld = () => void load.then((h) => h.done()).catch(() => undefined);
				const loaded = await untilStopped(load.then((h) => h.resources));
				if (loaded === STOPPED) return stoppedResult();
				resources = loaded;
				allowed = withOwnTools(capTools(req), own.map((tool) => tool.name));
				return undefined;
			};
			// The run's session: the file it opens is checked the moment before pi opens it, the manager
			// proves it is the conversation it was chosen for, and the created session is capped to the
			// tools the job may use. A failure or a stopped setup is the run's result.
			// The files pi is about to open, checked the moment before: still regular files, and the
			// manager that opens them still proves the session they were chosen for.
			const checkedManager = (): RunnerResult | ReturnType<typeof SessionManager.inMemory> => {
				// The file `laneTranscript` chose may have been swapped since: just before pi opens it, it is
				// still a regular file and no link; once open, it is still the session it was chosen for.
				if (req.resume !== undefined && !regularFile(req.resume.file)) return failedRun(`the transcript to resume is no longer a regular file: ${req.resume.file}`);
				// A held turn's conversation the same way: pi opens a path that is gone as a new session there,
				// and would write that file. Its session id is the proof that it is the conversation.
				if (req.sessionFile !== undefined && !regularFile(req.sessionFile)) return failedRun(`the conversation's file is gone or is no longer a regular file: ${req.sessionFile}`);
				// This request's own manager: the guard knows the run by this object, not by its file's path.
				const sessionManager = existing ? SessionManager.open(existing) : req.sessionDir ? SessionManager.create(req.cwd, req.sessionDir) : SessionManager.inMemory(req.cwd);
				if (req.resume !== undefined && sessionManager.getSessionId() !== req.resume.sessionId) return failedRun(`the transcript to resume opened as another session (${sessionManager.getSessionId()}, not ${req.resume.sessionId}): ${req.resume.file}`);
				if (req.sessionFile !== undefined && sessionManager.getSessionId() !== req.sessionId) return failedRun(`the conversation's file opened as another session (${sessionManager.getSessionId()}, not ${req.sessionId}): ${req.sessionFile}`);
				return sessionManager;
			};
			// The created session's tools capped to what the job may use, its baseline measured, its
			// guard seat taken before the first prompt.
			const configureSession = (sessionManager: ReturnType<typeof SessionManager.inMemory>): void => {
				// The built-in tools of the chat the job was made in, and no more: a run in the background has
				// no `--tools` of its own. Extension, MCP and automation tools stay as they are.
				if (allowed!.builtinTools && !allowed!.tools) session!.setActiveToolsByName(keepBuiltins(session!.getActiveToolNames(), allowed!.builtinTools));
				// A cap's `within`: of what the session gives, only these.
				const active = session!.getActiveToolNames();
				const kept = allowed!.keep(active);
				if (kept.length !== active.length) session!.setActiveToolsByName(kept);
				// A held turn or a resumed run opens a session that already has a history and a cost: measure from here.
				if (existing) baseline = { messages: session!.messages.length, stats: session!.getSessionStats() };
				if (session!.sessionFile) req.onSessionFile?.(session!.sessionFile);
				// Before the prompt: the guard finds this run by its session manager from the first call on.
				if (req.guard && deps.guard && session!.sessionFile) leaveSeat = deps.guard.seats.enter(sessionManager, session!.sessionFile, req.guard).leave;
			};
			const openSession = async (): Promise<RunnerResult | undefined> => {
				const checked = checkedManager();
				// A failed check is the run's result; anything else is the manager that passed it.
				if (typeof (checked as RunnerResult).ok === "boolean") return checked as RunnerResult;
				const sessionManager = checked as ReturnType<typeof SessionManager.inMemory>;
				const created = await untilStopped(
					createAgentSession({
						cwd: req.cwd,
						agentDir: deps.agentDir,
						model,
						thinkingLevel: (req.thinking ?? (existing ? undefined : deps.getParentThinking())) as Thinking,
						tools: subSessionTools(allowed!, deps.getParentTools?.(), customTools!),
						customTools: customTools!,
						resourceLoader: resources!.loader,
						sessionManager,
						settingsManager: resources!.settingsManager,
						modelRuntime: await modelRuntime(),
						sessionStartEvent: { type: "session_start", reason: "new" },
					}),
				);
				if (created === STOPPED) return stoppedResult();
				session = created.session;
				configureSession(sessionManager);
				return undefined;
			};


			const modelFailed = await resolveModel();
			if (modelFailed) return modelFailed;
			const loadFailed = await loadResources();
			if (loadFailed) return loadFailed;
			const openFailed = await openSession();
			if (openFailed) return openFailed;
			// openSession returned, so the run has its session; the closure's assignment is invisible
			// to the compiler, not to the flow.
			const running = session!;

			// Nobody else watches this session, so what the run had to do to get through is only
			// visible here: silent provider retries and context compactions.
			// PI_LOOPS_DEBUG=1 traces what the run actually did:
			// enough to recognise a retry storm, a tool loop or a run that produced nothing, without
			// opening the transcript. It goes to the same log the rest of the diagnostics do.
			const debug = envFlag("LOOPS_DEBUG");
			const label = `${req.kind}/${(req.jobId ?? req.traceId ?? "?").slice(0, 12)}`;
			// What one event does to the run's telemetry and its debug trace. A turn's end is also the
			// budget check: once per turn, not per event, because a completed turn is the smallest step
			// whose cost has actually landed in the session's stats (`getSessionStats` adds up its
			// entries), and the point where stopping wastes nothing that was already paid for. Checking
			// on every event would re-read the whole session for deltas that cannot have changed.
			const traceTool = (e: any): void => {
				if (!debug) return;
				if (e.type === "tool_execution_start") deps.log?.(`debug ${label}: ${e.toolName} ${previewRedacted(JSON.stringify(e.args ?? {}), 160)}`);
				if (e.type === "tool_execution_end") deps.log?.(`debug ${label}: ${e.toolName} ${e.isError ? "FAILED" : "ok"}`);
			};
			const watchEvent = (e: any): void => {
				if (e.type === "auto_retry_start") {
					telemetry.retries++;
					if (debug) deps.log?.(`debug ${label}: provider retry`);
					return;
				}
				if (e.type === "message_end") {
					telemetry.cut = cutAfter(telemetry.cut, e);
					return;
				}
				if (e.type === "compaction_end" && !e.aborted) {
					telemetry.compactions++;
					if (debug) deps.log?.(`debug ${label}: context compacted`);
					return;
				}
				if (e.type === "turn_end") {
					overBudget();
					return;
				}
				traceTool(e);
			};
			unsubscribe = running.subscribe((e: any) => {
				// The per-event lease check of a held turn. pi persists at message and tool boundaries, so
				// stopping at the first event after a window took the conversation bounds what is written
				// after it to what pi writes when a turn is aborted: the result of the tool that was
				// running, and the turn's error. They are on a branch of their own: the window's next
				// entry is a sibling.
				if (req.stillHolds && e.type !== "message_update" && !takenBack && !req.stillHolds()) {
					takenBack = true;
					onAbort();
					return;
				}
				watchEvent(e);
			});
			if (debug) deps.log?.(`debug ${label}: started in ${req.cwd} on ${model?.provider}/${model?.id}`);
			// The parent's extensions get their session_start (they may register tools or state there),
			// exactly as pi's own headless modes bind them.
			const bound = await untilStopped(running.bindExtensions({ mode: "print", onError: (e) => deps.log?.(`sub-agent extension ${e.extensionPath} ${e.event}: ${e.error}`) }));
			if (bound === STOPPED) return stoppedResult();
			// Setup can take seconds; the runs beside this one were spending throughout. Check with the
			// session in hand, before the first token is bought, then once per turn from the subscriber.
			if (overBudget()) return collect(running, req, timedOut, undefined, telemetry, budgetStopMessage, baseline);
			await running.prompt(req.prompt);
			return collect(running, req, timedOut, undefined, telemetry, budgetStopMessage, baseline);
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
