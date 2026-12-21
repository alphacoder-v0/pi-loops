/**
 * `~/.pi/agent/loops/config.toml`:
 *
 *   allow_project_hooks = false
 *   [triggers]
 *   poll_interval_secs = 600
 *   run_timeout_secs = 900        # optional cap on a check/action sub-agent
 *   [cron]
 *   catch_up = true               # fire the tick a loop missed while the host was not running (false wins over --catchup)
 *   max_concurrent_runs = 3       # legacy fallback for the shared automation queue
 *   [hooks]
 *   mode = "sync"                 # sync = awaited inline; async = queued off the turn
 *   [host]
 *   auto = true                   # a pi window starts the always-on host when there is automation to run
 *   [limits]
 *   daily_budget_usd = 5.0        # stop dispatching once today's automation has cost this much (0 = no cap)
 *   [danger]
 *   allow = ["rm -rf /var/cache/x"]  # command prefixes an unattended run may use anyway
 *   [page]
 *   port = 4173                   # the browser page's port; unset, the default loops directory gets 4173 and any other a free port
 *   host = "127.0.0.1"            # anything but loopback puts the page on the local network, unencrypted
 *   allow_host = ["box.example"]  # names the page answers to besides loopback and a tailnet's
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseToml } from "./toml.ts";
import { errorText } from "./error-text.ts";

export interface LoopsConfig {
	allowProjectHooks: boolean;
	triggerPollIntervalSecs: number;
	triggerRunTimeoutMs?: number;
	cronCatchUp: boolean;
	maxConcurrentRuns: number;
	/** Global automation admission limit. Falls back to `[cron] max_concurrent_runs`. */
	maxActiveRuns: number;
	/** An explicit queue section keeps one scheduled run behind an active loop. */
	queueOverlaps?: boolean;
	hooksMode: "sync" | "async";
	/** Let a pi window start the always-on host when there is a loop, a rule or a push server to run. */
	hostAuto: boolean;
	/** Stop dispatching once automation has spent this much today (local time). 0 = no cap. */
	dailyBudgetUsd: number;
	/** Command prefixes an unattended run may use despite the dangerous-command gate. */
	allowCommands: string[];
	/** The browser page: its port, the address it binds, the extra names it answers to. */
	pagePort: number;
	/** Whether `[page] port` was set in the file: then every loops directory uses it (`pageBindPort`). */
	pagePortSet: boolean;
	pageHost: string;
	pageAllowHosts: string[];
	errors: string[];
}

/**
 * The loops directory pi-loops uses when nobody moved it: `loops` under pi's agent directory, even
 * when `PI_LOOPS_DIR` points elsewhere. Only that one gets the host's fixed page port and a login
 * unit; a moved directory is a test run or a second setup.
 */
export function homeLoopsDir(agentDir: string): string {
	return path.join(agentDir, "loops");
}

export function defaultLoopsDir(agentDir?: string): string {
	if (process.env.PI_LOOPS_DIR) return process.env.PI_LOOPS_DIR;
	return path.join(agentDir ?? piAgentDir(), "loops");
}

/**
 * pi's agent directory, by pi's rule (its `getAgentDir`): `PI_CODING_AGENT_DIR` with a leading `~`
 * expanded, else `~/.pi/agent`. Here so that `pi-loops` does not load pi's SDK, about a second, for
 * a path; test/store.test.ts holds it to the SDK's answer.
 */
export function piAgentDir(): string {
	const env = process.env.PI_CODING_AGENT_DIR;
	return env ? expandHome(env) : path.join(os.homedir(), ".pi", "agent");
}

/** A leading `~` (alone or before `/`) as the home directory: a path no shell expanded on its way here. */
export function expandHome(p: string): string {
	return p.replace(/^~(?=$|\/)/, os.homedir());
}

export const DEFAULT_TRIGGER_POLL_INTERVAL_SECS = 10 * 60;
export const DEFAULT_MAX_CONCURRENT_RUNS = 3;
export const DEFAULT_PAGE_PORT = 4173;

/** Whether the page bound to `host` is reached from this machine alone. */
export function pageOnLoopback(host: string): boolean {
	return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

/**
 * The address this machine reaches the page at, bound to `host` on `port`: a wildcard bind (`0.0.0.0`,
 * `::`) and `localhost` on 127.0.0.1, any other address as itself, an IPv6 one in brackets.
 */
export function pageLocalUrl(host: string, port: number): string {
	const at = host === "0.0.0.0" || host === "::" || host === "localhost" ? "127.0.0.1" : host;
	return `http://${at.includes(":") ? `[${at}]` : at}:${port}/`;
}

/**
 * The port the browser page binds. `PI_LOOPS_PAGE_PORT` (0 to 65535) wins; then `[page] port` when the
 * file sets it, for any loops directory; unset, the default loops directory gets the fixed port a
 * bookmark can rely on and any other directory (a test run, a second setup) a free one, so two never
 * fight over one.
 */
export function pageBindPort(config: Pick<LoopsConfig, "pagePort" | "pagePortSet">, where: { defaultDir: boolean; env?: string }): number {
	const env = Number(where.env);
	if (where.env && Number.isInteger(env) && env >= 0 && env <= 65535) return env;
	if (config.pagePortSet) return config.pagePort;
	return where.defaultDir ? config.pagePort : 0;
}

/** `pageBindPort` for the loops directory `dir`, with this process's `PI_LOOPS_PAGE_PORT`: what pi-loops binds and what `pi-loops` says it binds. */
export function pagePortOf(config: Pick<LoopsConfig, "pagePort" | "pagePortSet">, dir: string, agentDir: string): number {
	return pageBindPort(config, { defaultDir: path.resolve(dir) === path.resolve(homeLoopsDir(agentDir)), env: process.env.PI_LOOPS_PAGE_PORT });
}

/**
 * An on/off environment override, read the way a person would write one: `PI_<NAME>=1` or `=true`,
 * either case. One reader for all of them, so a spelling that works in one place works everywhere.
 * Anything that is not `1` or `true` is off, so a typo fails closed.
 */
export function envFlag(name: string): boolean {
	const value = process.env[`PI_${name}`];
	return value === "1" || value?.toLowerCase() === "true";
}

/**
 * `PI_LOOPS_HOST`, one variable with two meanings, read here only. `off` (any case): this process
 * never starts pi-loops in the background. `on` (`1` or `true`, as `envFlag` reads them): a `pi -p`
 * run makes sure pi-loops runs in the background, as a window does. Unset or anything else: neither.
 */
export function hostEnv(): "off" | "on" | undefined {
	if (process.env.PI_LOOPS_HOST?.toLowerCase() === "off") return "off";
	return envFlag("LOOPS_HOST") ? "on" : undefined;
}

function positiveIntSetting(cfg: LoopsConfig, file: string, section: string, key: string, v: unknown, apply: (n: number) => void): void {
	if (v === undefined) return;
	if (typeof v === "number" && v >= 1) apply(Math.floor(v));
	else cfg.errors.push(`${section}: ignoring invalid ${key} in ${file}: \`[${section}] ${key}\` must be at least 1`);
}

function triggerSettings(doc: Record<string, unknown>, cfg: LoopsConfig, file: string): void {
	const t = doc.triggers as any;
	if (t && t.poll_interval_secs !== undefined) {
		if (typeof t.poll_interval_secs === "number" && t.poll_interval_secs >= 1) cfg.triggerPollIntervalSecs = Math.floor(t.poll_interval_secs);
		else cfg.errors.push(`triggers: ignoring invalid poll interval in ${file}: \`[triggers] poll_interval_secs\` must be at least 1`);
	}
	positiveIntSetting(cfg, file, "triggers", "run_timeout_secs", t?.run_timeout_secs, (n) => (cfg.triggerRunTimeoutMs = n * 1000));
}

function cronSettings(doc: Record<string, unknown>, cfg: LoopsConfig, file: string): void {
	const c = doc.cron as any;
	if (c && c.catch_up !== undefined) {
		if (typeof c.catch_up === "boolean") cfg.cronCatchUp = c.catch_up;
		else cfg.errors.push(`cron: ignoring invalid catch_up in ${file}: must be true or false`);
	}
	positiveIntSetting(cfg, file, "cron", "max_concurrent_runs", c?.max_concurrent_runs, (n) => {
		cfg.maxConcurrentRuns = n;
		cfg.maxActiveRuns = n;
	});
}

function queueSettings(doc: Record<string, unknown>, cfg: LoopsConfig, file: string): void {
	const q = doc.queue;
	if (!q || typeof q !== "object" || Array.isArray(q)) return;
	const limit = (q as Record<string, unknown>).max_active_runs;
	if (limit !== undefined) {
		if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) {
			cfg.errors.push(`queue: ignoring invalid max_active_runs in ${file}: use a positive integer`);
			return;
		}
		cfg.maxActiveRuns = limit;
	}
	cfg.queueOverlaps = true;
}

function dangerSettings(doc: Record<string, unknown>, cfg: LoopsConfig, file: string): void {
	const dg = doc.danger as any;
	if (!dg || dg.allow === undefined) return;
	if (Array.isArray(dg.allow) && dg.allow.every((x: unknown) => typeof x === "string")) cfg.allowCommands = dg.allow as string[];
	else cfg.errors.push(`danger: ignoring invalid allow in ${file}: [danger] allow must be a list of command prefixes`);
}

function limitSettings(doc: Record<string, unknown>, cfg: LoopsConfig, file: string): void {
	const lim = doc.limits as any;
	if (!lim || lim.daily_budget_usd === undefined) return;
	const n = lim.daily_budget_usd;
	if (typeof n === "number" && Number.isFinite(n) && n >= 0) cfg.dailyBudgetUsd = n;
	else cfg.errors.push(`limits: ignoring invalid daily_budget_usd in ${file}: must be a number of dollars ≥ 0 (0 = no cap)`);
}

function hostSettings(doc: Record<string, unknown>, cfg: LoopsConfig, file: string): void {
	const ho = doc.host as any;
	if (!ho || ho.auto === undefined) return;
	if (typeof ho.auto === "boolean") cfg.hostAuto = ho.auto;
	else cfg.errors.push(`[host] auto: ignoring an invalid value in ${file}: must be true or false`);
}

function retiredEngineSettings(doc: Record<string, unknown>, cfg: LoopsConfig, file: string): void {
	// [engine] held one key, retired in 0.24.3: the table is read and each key in it ignored, with a line.
	const en = doc.engine as any;
	if (!en || typeof en !== "object") return;
	for (const key of Object.keys(en)) cfg.errors.push(`[engine] ${key}: no longer a setting in 0.24.3; a scheduled turn that wants a dangerous command asks you in /inbox. Remove the line from ${file}`);
}

function pagePortSetting(pg: any, cfg: LoopsConfig, file: string): void {
	if (pg.port === undefined) return;
	if (Number.isInteger(pg.port) && pg.port >= 1 && pg.port <= 65535) {
		cfg.pagePort = pg.port;
		cfg.pagePortSet = true;
	} else cfg.errors.push(`[page] port: ignoring an invalid value in ${file}: must be a port number from 1 to 65535`);
}

function pageHostSetting(pg: any, cfg: LoopsConfig, file: string): void {
	if (pg.host === undefined) return;
	if (typeof pg.host === "string" && pg.host.trim()) cfg.pageHost = pg.host.trim();
	else cfg.errors.push(`[page] host: ignoring an invalid value in ${file}: must be an address to bind, such as "127.0.0.1"`);
}

function pageAllowHostsSetting(pg: any, cfg: LoopsConfig, file: string): void {
	if (pg.allow_host === undefined) return;
	if (Array.isArray(pg.allow_host) && pg.allow_host.every((x: unknown) => typeof x === "string")) cfg.pageAllowHosts = pg.allow_host as string[];
	else cfg.errors.push(`[page] allow_host: ignoring an invalid value in ${file}: must be a list of host names`);
}

function pageSettings(doc: Record<string, unknown>, cfg: LoopsConfig, file: string): void {
	const pg = doc.page as any;
	if (!pg) return;
	pagePortSetting(pg, cfg, file);
	pageHostSetting(pg, cfg, file);
	pageAllowHostsSetting(pg, cfg, file);
}

function hookSettings(doc: Record<string, unknown>, cfg: LoopsConfig, file: string): void {
	const h = doc.hooks as any;
	if (!h || h.mode === undefined) return;
	if (h.mode === "sync" || h.mode === "async") cfg.hooksMode = h.mode;
	else cfg.errors.push(`hooks: ignoring invalid mode in ${file}: \`[hooks] mode\` must be "sync" or "async"`);
}

export function loadConfig(dir: string): LoopsConfig {
	const cfg: LoopsConfig = { allowProjectHooks: false, triggerPollIntervalSecs: DEFAULT_TRIGGER_POLL_INTERVAL_SECS, cronCatchUp: true, maxConcurrentRuns: DEFAULT_MAX_CONCURRENT_RUNS, maxActiveRuns: DEFAULT_MAX_CONCURRENT_RUNS, hooksMode: "sync", hostAuto: true, dailyBudgetUsd: 0, allowCommands: [], pagePort: DEFAULT_PAGE_PORT, pagePortSet: false, pageHost: "127.0.0.1", pageAllowHosts: [], errors: [] };
	const file = path.join(dir, "config.toml");
	try {
		const doc = parseToml(fs.readFileSync(file, "utf8"));
		if (doc.allow_project_hooks === true) cfg.allowProjectHooks = true;
		triggerSettings(doc, cfg, file);
		cronSettings(doc, cfg, file);
		queueSettings(doc, cfg, file);
		dangerSettings(doc, cfg, file);
		limitSettings(doc, cfg, file);
		hostSettings(doc, cfg, file);
		retiredEngineSettings(doc, cfg, file);
		pageSettings(doc, cfg, file);
		hookSettings(doc, cfg, file);
	} catch (err: any) {
		if (err?.code !== "ENOENT") cfg.errors.push(`${file}: ${errorText(err)}`);
	}
	if (envFlag("ALLOW_PROJECT_HOOKS")) cfg.allowProjectHooks = true;
	return cfg;
}
