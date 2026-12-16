/**
 * The extension as pi loads it, in a test: src/pi-loops.ts is the default export pi calls with its
 * ExtensionAPI, so nothing imports it to call a function. This calls it with a stand-in API that keeps
 * what it registers (commands, tools, handlers, renderers, flags), and with a stand-in context whose
 * UI records what a person would read. A test fires pi's events and runs commands through it, and
 * reads the stores, the entries the extension appended and the lines it said.
 *
 * Each harness has its own loops directory, agent directory, project and HOME (a launcher kept on an
 * interactive start is looked for under HOME's .local/bin, so a person's own is never rewritten), and
 * none of the variables a developer's shell may set that change what a window does (the page child's
 * claim, project hooks). PI_LOOPS_HOST=off: no pi-loops in the background is started. No provider is
 * reached: with `model`, the session's model is test/downstream/fake-model.mjs on loopback, which says
 * the one reply it is given (a goal's evaluator, a sub-agent).
 */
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
	/** The loops directory, the agent directory and the project the session runs in. */
	readonly dir: string;
	readonly agentDir: string;
	readonly cwd: string;
	/** What the extension registered with pi. */
	readonly commands: ReadonlyMap<string, { handler: (args: string, ctx: any) => unknown; getArgumentCompletions?: (prefix: string) => unknown; description?: string }>;
	readonly tools: ReadonlyMap<string, any>;
	readonly handlers: ReadonlyMap<string, readonly Handler[]>;
	/** The entries it appended to the session (`pi.appendEntry`), in order. */
	readonly entries: { type: string; data: unknown }[];
	/** What it said through the UI (`ctx.ui.notify`), and what it printed without one. */
	readonly said: Said[];
	/** What it handed pi to send into the conversation (`pi.sendMessage`, `pi.sendUserMessage`), in order. */
	readonly sent: { kind: "message" | "user"; content: unknown; options: unknown }[];
	/** Every `ctx.ui.confirm` it asked, with the title and body a person would read, in order. */
	readonly confirmations: { title: string; body: string }[];
	/** The status line's keys as it last set them (`ctx.ui.setStatus`). */
	readonly status: ReadonlyMap<string, string | undefined>;
	/** The context handed to every handler: the session, its UI and what pi answers about trust and idleness. */
	readonly ctx: any;
	/** Fire one of pi's events at every handler registered for it, in order. */
	fire(event: string, payload?: unknown): Promise<void>;
	/** Run `/<name> <args>` as pi runs a command. */
	command(name: string, args?: string): Promise<void>;
	/** Everything said or shown so far, as one text: notices and the views a command appended. */
	text(): string;
	/** session_shutdown, then the environment as it was. */
	stop(): Promise<void>;
}

export interface HarnessOptions {
	/** Whether the session has a UI (a terminal or the page): `hasUI` and `mode`. Default: an rpc session with a UI. */
	readonly mode?: "tui" | "rpc" | "print";
	/** What `ctx.isProjectTrusted()` answers. Default false. */
	readonly projectTrusted?: boolean;
	/** Files to write before the extension loads, relative to the loops directory (`loops/…`) or the project (`project/…`). */
	readonly files?: Readonly<Record<string, string>>;
	/** Answers to `ctx.ui.confirm` and `ctx.ui.select`, in order. Default: no and the first option. */
	readonly confirms?: boolean[];
	readonly selects?: (string | undefined)[];
	/** A stand-in model the session runs on: what it replies to every request. Without it the session has a model no request can reach. */
	readonly model?: { reply: string };
	/** Whether pi saved trust for exactly the project before the session starts. Default no. */
	readonly trustSaved?: boolean;
	/** Run on the session before session_start: entries a resumed session already has. */
	readonly beforeStart?: (sessionManager: SessionManager) => void;
}

let loaded: Promise<(pi: any) => void> | undefined;

/** Load the extension into a fresh loops directory, project and session, and fire session_start. */
/** The harness's temporary tree: the loops, agent, project and bin directories, plus the files the test asked for. */
function setupDirs(options: HarnessOptions): { root: string; dir: string; agentDir: string; cwd: string; bin: string } {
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
	return { root, dir, agentDir, cwd, bin };
}

/** The stand-in model: a loopback server pi reaches as provider `fake` through the agent directory's models.json. */
async function startFakeModel(root: string, agentDir: string, options: HarnessOptions): Promise<ChildProcess | undefined> {
	if (!options.model) return undefined;
	const portFile = path.join(root, "model.port");
	const modelServer = spawn(process.execPath, [path.join(process.cwd(), "test", "downstream", "fake-model.mjs"), portFile], { env: { ...process.env, FAKE_MODEL_REPLY: options.model.reply }, stdio: "ignore" });
	for (const end = Date.now() + 10_000; !fs.existsSync(portFile) || !fs.readFileSync(portFile, "utf8").trim(); ) {
		if (Date.now() > end) throw new Error("the stand-in model did not start");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	const port = fs.readFileSync(portFile, "utf8").trim();
	fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "fake", models: [{ id: "fake-model" }] } } }));
	return modelServer;
}

export async function loadExtension(options: HarnessOptions = {}): Promise<ExtensionHarness> {
	const { root, dir, agentDir, cwd, bin } = setupDirs(options);

	if (options.trustSaved) new ProjectTrustStore(agentDir).set(cwd, true);
	// The stand-in model: a loopback server pi reaches as provider `fake` through the agent directory's models.json.
	const modelServer = await startFakeModel(root, agentDir, options);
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
	const confirmations: { title: string; body: string }[] = [];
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
			confirm: async (title: string, body: string) => {
				confirmations.push({ title, body });
				return confirms.shift() ?? false;
			},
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
		confirmations,
		status,
		ctx,
		async fire(event, payload = {}) {
			// What the extension prints with no UI goes to the console: kept as said, at level "print".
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
