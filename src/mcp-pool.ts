import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { McpSource, loadProjectMcpConfig, mcpToolDefinitions, type McpNotification, type McpServerConfig } from "./mcp.ts";
import { realpathish } from "./paths.ts";
import { previewRedacted } from "./redact.ts";
import { errorText } from "./error-text.ts";

export interface McpPoolOptions {
	isTrusted: (cwd: string) => boolean;
	log?: (message: string) => void;
	resolveToken?: (ref: string) => string | undefined;
	onNotification?: (cwd: string, cfg: McpServerConfig, notification: McpNotification, source: McpSource) => void;
}

interface Entry {
	sources: McpSource[];
	defs: Array<{ name: string; def: ToolDefinition<any, any>; server: string }>;
	ready: Promise<void>;
	lastUsed: number;
	watched?: boolean;
	byOwner?: boolean;
}

const MAX_POOLED_PROJECTS = 8;

export class McpPool {
	private readonly entries = new Map<string, Entry>();
	private readonly warned = new Set<string>();
	private warnedOverCap = false;
	private readonly opts: McpPoolOptions;
	constructor(opts: McpPoolOptions) {
		this.opts = opts;
	}

	async toolsFor(cwd: string, taken: Set<string>, trusted?: boolean): Promise<ToolDefinition<any, any>[]> {
		if (!cwd) return [];
		const exact = this.opts.isTrusted(cwd);
		if (!trusted && !exact) {
			const stale = this.entries.get(cwd);
			if (stale && (!stale.byOwner || trusted === false)) {
				this.entries.delete(cwd);
				void Promise.all(stale.sources.map((s) => s.stop())).catch(() => undefined);
			}
			if (!this.warned.has(cwd)) {
				this.warned.add(cwd);
				this.opts.log?.(`project MCP config in ${cwd} ignored: project is not trusted`);
			}
			return [];
		}
		const entry = this.entries.get(cwd) ?? this.connect(cwd, !exact);
		if (exact) entry.byOwner = false;
		entry.lastUsed = Date.now();
		await entry.ready;
		const out: ToolDefinition<any, any>[] = [];
		for (const { name, def, server } of entry.defs) {
			const unique = taken.has(name) ? `${server}_${name}` : name;
			if (taken.has(unique)) {
				this.opts.log?.(`tool ${name} from ${server} (${cwd}) is not available: both ${name} and ${unique} are taken`);
				continue;
			}
			taken.add(unique);
			out.push(unique === name ? def : { ...def, name: unique });
		}
		return out;
	}

	private connect(cwd: string, byOwner = false): Entry {
		const entry: Entry = { sources: [], defs: [], ready: Promise.resolve(), lastUsed: Date.now(), byOwner };
		this.warned.delete(cwd);
		this.evictIfFull();
		this.entries.set(cwd, entry);
		const loaded = loadProjectMcpConfig(cwd);
		for (const d of loaded.diagnostics) this.opts.log?.(d);
		if (!loaded.servers.length) return entry;
		const waits: Promise<void>[] = [];
		for (const cfg of loaded.servers) {
			let settle!: () => void;
			waits.push(new Promise<void>((r) => (settle = r)));
			const source = new McpSource(cfg, {
				onConnected: async (src) => {
					try {
						const tools = await src.listTools();
						const taken = new Set(entry.defs.map((d) => d.name));
						entry.defs.push(...mcpToolDefinitions(src, tools, taken, []).map((d) => ({ ...d, server: cfg.name })));
						this.opts.log?.(`mcp ${cfg.name} (${cwd}): ${tools.length} tool(s)`);
					} catch (err: any) {
						src.status.lastError = `tools/list failed: ${errorText(err)}`;
					} finally {
						settle();
					}
				},
				onNotification: (n) => {
					if (this.accepts(cwd)) this.opts.onNotification?.(cwd, cfg, n, source);
				},
				resolveToken: this.opts.resolveToken,
				log: (msg) => this.opts.log?.(`mcp ${cfg.name} (${cwd}): ${previewRedacted(msg, 200)}`),
			});
			entry.sources.push(source);
			source.start();
			const timer = setTimeout(settle, 10_000);
			timer.unref?.();
		}
		entry.ready = Promise.all(waits).then(() => undefined);
		return entry;
	}

	watch(cwds: readonly string[]): void {
		if (!this.opts.onNotification) return;
		// One spelling per project (a trailing slash, a symlink): otherwise each got its own servers.
		const wanted = [...new Set(cwds.filter(Boolean).map((cwd) => realpathish(cwd)))].filter((cwd) => this.opts.isTrusted(cwd)).sort();
		if (wanted.length > MAX_POOLED_PROJECTS && !this.warnedOverCap) {
			this.warnedOverCap = true;
			this.opts.log?.(`${wanted.length} projects have rules and push servers; only the first ${MAX_POOLED_PROJECTS} are kept connected`);
		}
		const keep = new Set(wanted.slice(0, MAX_POOLED_PROJECTS));
		for (const [cwd, entry] of [...this.entries]) {
			if (!entry.watched || keep.has(cwd)) continue;
			this.entries.delete(cwd);
			void Promise.all(entry.sources.map((s) => s.stop())).catch(() => undefined);
		}
		for (const cwd of keep) {
			const entry = this.entries.get(cwd) ?? this.connect(cwd);
			entry.watched = true;
			entry.lastUsed = Date.now();
		}
	}

	accepts(cwd: string): boolean {
		return this.opts.isTrusted(cwd);
	}

	private evictIfFull(): void {
		while (this.entries.size >= MAX_POOLED_PROJECTS) {
			const oldest = [...this.entries.entries()].sort((a, b) => Number(!!a[1].watched) - Number(!!b[1].watched) || a[1].lastUsed - b[1].lastUsed)[0];
			if (!oldest) return;
			this.entries.delete(oldest[0]);
			this.opts.log?.(`disconnected ${oldest[0]}'s MCP servers (pool limit ${MAX_POOLED_PROJECTS})`);
			void Promise.all(oldest[1].sources.map((s) => s.stop())).catch(() => undefined);
		}
	}

	async stopAll(): Promise<void> {
		const sources = [...this.entries.values()].flatMap((e) => e.sources);
		this.entries.clear();
		await Promise.all(sources.map((s) => s.stop()));
	}
}
