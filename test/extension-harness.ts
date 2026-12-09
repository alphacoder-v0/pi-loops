import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { ProjectTrustStore, SessionManager } from "@earendil-works/pi-coding-agent";
import { tmp } from "./tmp.ts";

type Handler = (event: any, ctx: any) => unknown;

export interface Said {
	readonly text: string;
	readonly level: string;
}

export interface ExtensionHarness {
	readonly dir: string;
	readonly agentDir: string;
	readonly cwd: string;
	readonly commands: ReadonlyMap<string, { handler: (args: string, ctx: any) => unknown; getArgumentCompletions?: (prefix: string) => unknown; description?: string }>;
	readonly tools: ReadonlyMap<string, any>;
	readonly handlers: ReadonlyMap<string, readonly Handler[]>;
	readonly entries: { type: string; data: unknown }[];
	readonly said: Said[];
	readonly sent: { kind: "message" | "user"; content: unknown; options: unknown }[];
	readonly status: ReadonlyMap<string, string | undefined>;
	readonly ctx: any;
	fire(event: string, payload?: unknown): Promise<void>;
	command(name: string, args?: string): Promise<void>;
	text(): string;
	stop(): Promise<void>;
}

export interface HarnessOptions {
	readonly mode?: "tui" | "rpc" | "print";
	readonly projectTrusted?: boolean;
	readonly files?: Readonly<Record<string, string>>;
	readonly confirms?: boolean[];
	readonly selects?: (string | undefined)[];
	readonly model?: { reply: string };
	readonly trustSaved?: boolean;
	readonly beforeStart?: (sessionManager: SessionManager) => void;
}

let loaded: Promise<(pi: any) => void> | undefined;

export async function loadExtension(options: HarnessOptions = {}): Promise<ExtensionHarness> {
	const root = tmp("pi-loops-ext-");
	const dir = path.join(root, "loops");
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "project");
	const bin = path.join(root, "bin");
	for (const d of [dir, agentDir, cwd, bin]) fs.mkdirSync(d, { recursive: true });
	for (const [name, content] of Object.entries(options.files ?? {})) {
		const [base, ...rest] = name.split("/");
		const file = path.join(base === "loops" ? dir : base === "project" ? cwd : root, ...rest);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, content);
	}

	if (options.trustSaved) new ProjectTrustStore(agentDir).set(cwd, true);
	let modelServer: ChildProcess | undefined;
	if (options.model) {
		const portFile = path.join(root, "model.port");
		modelServer = spawn(process.execPath, [path.join(process.cwd(), "test", "downstream", "fake-model.mjs"), portFile], { env: { ...process.env, FAKE_MODEL_REPLY: options.model.reply }, stdio: "ignore" });
		for (const end = Date.now() + 10_000; !fs.existsSync(portFile) || !fs.readFileSync(portFile, "utf8").trim(); ) {
			if (Date.now() > end) throw new Error("the stand-in model did not start");
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		const port = fs.readFileSync(portFile, "utf8").trim();
		fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "fake", models: [{ id: "fake-model" }] } } }));
	}
	const env: Record<string, string | undefined> = { HOME: root, PI_LOOPS_DIR: dir, PI_CODING_AGENT_DIR: agentDir, PI_LOOPS_HOST: "off", PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`, PI_LOOPS_PAGE_CHILD: undefined, PI_ALLOW_PROJECT_HOOKS: undefined };
	const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
	for (const [k, v] of Object.entries(env)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}

	const commands = new Map<string, any>();
	const tools = new Map<string, any>();
	const handlers = new Map<string, Handler[]>();
	const entries: { type: string; data: unknown }[] = [];
	const said: Said[] = [];
	const status = new Map<string, string | undefined>();
	const sent: { kind: "message" | "user"; content: unknown; options: unknown }[] = [];
	const flags = new Map<string, unknown>();
	const pi = {
		on: (event: string, handler: Handler) => void handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		registerCommand: (name: string, spec: any) => void commands.set(name, spec),
		registerTool: (tool: any) => void tools.set(tool.name, tool),
		registerMessageRenderer: () => undefined,
		registerEntryRenderer: () => undefined,
		registerFlag: (name: string, spec: any) => void flags.set(name, spec?.default),
		getFlag: (name: string) => flags.get(name),
		appendEntry: (type: string, data: unknown) => void entries.push({ type, data }),
		getActiveTools: () => ["read", "bash", "edit", "write"],
		getAllTools: () => [...tools.values()],
		exec: async () => ({ stdout: "", stderr: "", code: 0 }),
		sendUserMessage: (content: unknown, options: unknown) => void sent.push({ kind: "user", content, options }),
		sendMessage: (content: unknown, options: unknown) => void sent.push({ kind: "message", content, options }),
	};

	const mode = options.mode ?? "rpc";
	const sessionManager = SessionManager.create(cwd, path.join(agentDir, "sessions", "--project--"));
	options.beforeStart?.(sessionManager);
	const confirms = [...(options.confirms ?? [])];
	const selects = [...(options.selects ?? [])];
	const ctx = {
		cwd,
		mode,
		hasUI: mode !== "print",
		model: options.model ? { provider: "fake", id: "fake-model" } : { provider: "test", id: "stand-in" },
		thinkingLevel: "off",
		sessionManager,
		isProjectTrusted: () => options.projectTrusted ?? false,
		isIdle: () => true,
		switchSession: async () => undefined,
		ui: {
			notify: (text: string, level = "info") => void said.push({ text, level }),
			confirm: async () => confirms.shift() ?? false,
			select: async (_title: string, items: string[]) => (selects.length ? selects.shift() : items[0]),
			setStatus: (key: string, text: string | undefined) => void status.set(key, text),
			setWidget: () => undefined,
		},
	};

	const restore = () => {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	};
	const log = console.log;
	try {
		loaded ??= import("../src/pi-loops.ts").then((m) => m.default as (pi: any) => void);
		(await loaded)(pi);
	} catch (err) {
		restore();
		throw err;
	}

	const harness: ExtensionHarness = {
		dir,
		agentDir,
		cwd,
		commands,
		tools,
		handlers,
		entries,
		said,
		sent,
		status,
		ctx,
		async fire(event, payload = {}) {
			console.log = (...args: unknown[]) => void said.push({ text: args.join(" "), level: "print" });
			try {
				for (const handler of handlers.get(event) ?? []) await handler({ type: event, ...(payload as object) }, ctx);
			} finally {
				console.log = log;
			}
		},
		async command(name, args = "") {
			const spec = commands.get(name);
			if (!spec) throw new Error(`no command /${name} registered`);
			console.log = (...a: unknown[]) => void said.push({ text: a.join(" "), level: "print" });
			try {
				await spec.handler(args, ctx);
			} finally {
				console.log = log;
			}
		},
		text() {
			const views = entries.filter((e) => e.type === "pi-loops:view").map((e) => {
				const v = e.data as { title: string; lines: string[] };
				return [v.title, ...v.lines].join("\n");
			});
			return [...said.map((s) => s.text), ...views].join("\n");
		},
		async stop() {
			try {
				await harness.fire("session_shutdown", { reason: "quit" });
			} finally {
				modelServer?.kill();
				restore();
			}
		},
	};
	try {
		await harness.fire("session_start", { reason: "startup" });
	} catch (err) {
		restore();
		throw err;
	}
	return harness;
}
