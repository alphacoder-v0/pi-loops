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
	hooksMode: "sync" | "async";
	hostAuto: boolean;
	dailyBudgetUsd: number;
	allowCommands: string[];
	pagePort: number;
	pagePortSet: boolean;
	pageHost: string;
	pageAllowHosts: string[];
	errors: string[];
}

export function homeLoopsDir(agentDir: string): string {
	return path.join(agentDir, "loops");
}

export function defaultLoopsDir(agentDir?: string): string {
	if (process.env.PI_LOOPS_DIR) return process.env.PI_LOOPS_DIR;
	return path.join(agentDir ?? piAgentDir(), "loops");
}

export function piAgentDir(): string {
	const env = process.env.PI_CODING_AGENT_DIR;
	return env ? expandHome(env) : path.join(os.homedir(), ".pi", "agent");
}

export function expandHome(p: string): string {
	return p.replace(/^~(?=$|\/)/, os.homedir());
}

export const DEFAULT_TRIGGER_POLL_INTERVAL_SECS = 10 * 60;
export const DEFAULT_MAX_CONCURRENT_RUNS = 3;
export const DEFAULT_PAGE_PORT = 4173;

export function pageOnLoopback(host: string): boolean {
	return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

export function pageLocalUrl(host: string, port: number): string {
	const at = host === "0.0.0.0" || host === "::" || host === "localhost" ? "127.0.0.1" : host;
	return `http://${at.includes(":") ? `[${at}]` : at}:${port}/`;
}

export function pageBindPort(config: Pick<LoopsConfig, "pagePort" | "pagePortSet">, where: { defaultDir: boolean; env?: string }): number {
	const env = Number(where.env);
	if (where.env && Number.isInteger(env) && env >= 0 && env <= 65535) return env;
	if (config.pagePortSet) return config.pagePort;
	return where.defaultDir ? config.pagePort : 0;
}

export function pagePortOf(config: Pick<LoopsConfig, "pagePort" | "pagePortSet">, dir: string, agentDir: string): number {
	return pageBindPort(config, { defaultDir: path.resolve(dir) === path.resolve(homeLoopsDir(agentDir)), env: process.env.PI_LOOPS_PAGE_PORT });
}

export function envFlag(name: string): boolean {
	const value = process.env[`PI_${name}`];
	return value === "1" || value?.toLowerCase() === "true";
}

export function hostEnv(): "off" | "on" | undefined {
	if (process.env.PI_LOOPS_HOST?.toLowerCase() === "off") return "off";
	return envFlag("LOOPS_HOST") ? "on" : undefined;
}

export function loadConfig(dir: string): LoopsConfig {
	const cfg: LoopsConfig = { allowProjectHooks: false, triggerPollIntervalSecs: DEFAULT_TRIGGER_POLL_INTERVAL_SECS, cronCatchUp: true, maxConcurrentRuns: DEFAULT_MAX_CONCURRENT_RUNS, hooksMode: "sync", hostAuto: true, dailyBudgetUsd: 0, allowCommands: [], pagePort: DEFAULT_PAGE_PORT, pagePortSet: false, pageHost: "127.0.0.1", pageAllowHosts: [], errors: [] };
	const file = path.join(dir, "config.toml");
	const positiveInt = (section: string, key: string, v: unknown, apply: (n: number) => void) => {
		if (v === undefined) return;
		if (typeof v === "number" && v >= 1) apply(Math.floor(v));
		else cfg.errors.push(`${section}: ignoring invalid ${key} in ${file}: \`[${section}] ${key}\` must be at least 1`);
	};
	try {
		const doc = parseToml(fs.readFileSync(file, "utf8"));
		if (doc.allow_project_hooks === true) cfg.allowProjectHooks = true;
		const t = doc.triggers as any;
		if (t && t.poll_interval_secs !== undefined) {
			if (typeof t.poll_interval_secs === "number" && t.poll_interval_secs >= 1) cfg.triggerPollIntervalSecs = Math.floor(t.poll_interval_secs);
			else cfg.errors.push(`triggers: ignoring invalid poll interval in ${file}: \`[triggers] poll_interval_secs\` must be at least 1`);
		}
		positiveInt("triggers", "run_timeout_secs", t?.run_timeout_secs, (n) => (cfg.triggerRunTimeoutMs = n * 1000));
		const c = doc.cron as any;
		if (c && c.catch_up !== undefined) {
			if (typeof c.catch_up === "boolean") cfg.cronCatchUp = c.catch_up;
			else cfg.errors.push(`cron: ignoring invalid catch_up in ${file}: must be true or false`);
		}
		positiveInt("cron", "max_concurrent_runs", c?.max_concurrent_runs, (n) => (cfg.maxConcurrentRuns = n));
		const dg = doc.danger as any;
		if (dg && dg.allow !== undefined) {
			if (Array.isArray(dg.allow) && dg.allow.every((x: unknown) => typeof x === "string")) cfg.allowCommands = dg.allow as string[];
			else cfg.errors.push(`danger: ignoring invalid allow in ${file}: [danger] allow must be a list of command prefixes`);
		}
		const lim = doc.limits as any;
		if (lim && lim.daily_budget_usd !== undefined) {
			const n = lim.daily_budget_usd;
			if (typeof n === "number" && Number.isFinite(n) && n >= 0) cfg.dailyBudgetUsd = n;
			else cfg.errors.push(`limits: ignoring invalid daily_budget_usd in ${file}: must be a number of dollars ≥ 0 (0 = no cap)`);
		}
		const ho = doc.host as any;
		if (ho && ho.auto !== undefined) {
			if (typeof ho.auto === "boolean") cfg.hostAuto = ho.auto;
			else cfg.errors.push(`[host] auto: ignoring an invalid value in ${file}: must be true or false`);
		}
		const en = doc.engine as any;
		if (en && typeof en === "object") {
			for (const key of Object.keys(en)) cfg.errors.push(`[engine] ${key}: no longer a setting in 0.24.3; a scheduled turn that wants a dangerous command asks you in /inbox. Remove the line from ${file}`);
		}
		const pg = doc.page as any;
		if (pg && pg.port !== undefined) {
			if (Number.isInteger(pg.port) && pg.port >= 1 && pg.port <= 65535) {
				cfg.pagePort = pg.port;
				cfg.pagePortSet = true;
			} else cfg.errors.push(`[page] port: ignoring an invalid value in ${file}: must be a port number from 1 to 65535`);
		}
		if (pg && pg.host !== undefined) {
			if (typeof pg.host === "string" && pg.host.trim()) cfg.pageHost = pg.host.trim();
			else cfg.errors.push(`[page] host: ignoring an invalid value in ${file}: must be an address to bind, such as "127.0.0.1"`);
		}
		if (pg && pg.allow_host !== undefined) {
			if (Array.isArray(pg.allow_host) && pg.allow_host.every((x: unknown) => typeof x === "string")) cfg.pageAllowHosts = pg.allow_host as string[];
			else cfg.errors.push(`[page] allow_host: ignoring an invalid value in ${file}: must be a list of host names`);
		}
		const h = doc.hooks as any;
		if (h && h.mode !== undefined) {
			if (h.mode === "sync" || h.mode === "async") cfg.hooksMode = h.mode;
			else cfg.errors.push(`hooks: ignoring invalid mode in ${file}: \`[hooks] mode\` must be "sync" or "async"`);
		}
	} catch (err: any) {
		if (err?.code !== "ENOENT") cfg.errors.push(`${file}: ${errorText(err)}`);
	}
	if (envFlag("ALLOW_PROJECT_HOOKS")) cfg.allowProjectHooks = true;
	return cfg;
}
