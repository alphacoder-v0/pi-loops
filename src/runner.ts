import * as fs from "node:fs";
import * as path from "node:path";
import type { GuardReport, GuardSeed } from "./guard.ts";

export interface RunnerUsage {
	input: number;
	output: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost: number;
	turns: number;
}

export interface RunnerResult {
	ok: boolean;
	timedOut: boolean;
	text: string;
	errorMessage?: string;
	stopReason?: string;
	warning?: string;
	model?: string;
	retries?: number;
	compactions?: number;
	usage: RunnerUsage;
	sessionId?: string;
	sessionFile?: string;
	exitCode?: number;
	guard?: GuardReport;
}

export type Reopen =
	| { readonly sessionFile?: undefined; readonly sessionId?: undefined; readonly resume?: undefined }
	| { readonly sessionFile: string; readonly sessionId: string; readonly resume?: undefined }
	| { readonly sessionFile?: undefined; readonly sessionId?: undefined; readonly resume: Resume };

export interface Resume {
	readonly file: string;
	readonly sessionId: string;
}

interface RequestFields {
	cwd: string;
	prompt: string;
	model?: string;
	thinking?: string;
	tools?: string[];
	builtinTools?: string[];
	trusted?: boolean;
	onSessionFile?: (file: string) => void;
	timeoutMs?: number;
	signal?: AbortSignal;
	sessionDir?: string;
	hop: number;
	parentSessionId?: string;
	parentCwd?: string;
	kind: "loop" | "checker" | "trigger" | "held";
	stillHolds?: () => boolean;
	jobId?: string;
	runId?: string;
	traceId?: string;
}

export type SubagentRequest = RequestFields &
	Reopen & {
		readonly guard?: GuardSeed;
	};

export type SubagentRunner = (req: SubagentRequest) => Promise<RunnerResult>;

export const opensExisting = (req: Pick<SubagentRequest, "sessionFile" | "resume">): string | undefined => req.sessionFile ?? req.resume?.file;

export function failedRun(message: string, extra: Partial<RunnerResult> = {}): RunnerResult {
	return { ok: false, exitCode: 1, timedOut: false, text: "", errorMessage: message, usage: { input: 0, output: 0, cost: 0, turns: 0 }, ...extra };
}


export interface ParentRuntimeFlags {
	extensionPaths: string[];
	skillPaths: string[];
	promptTemplatePaths: string[];
	appendSystemPrompt: string[];
	systemPrompt?: string;
	noSkills: boolean;
	noExtensions: boolean;
	noContextFiles: boolean;
	noPromptTemplates: boolean;
}

export function absolutizeFlagValue(value: string, parentCwd: string): string {
	if (/^(npm|git|https?|file):/.test(value)) return value;
	if (value.startsWith("~/")) return path.join(process.env.HOME ?? "", value.slice(2));
	if (value.startsWith("./") || value.startsWith("../") || value.includes("/") || value === "." || value === "..") return path.resolve(parentCwd, value);
	if (fs.existsSync(path.resolve(parentCwd, value))) return path.resolve(parentCwd, value);
	return value;
}

export function parentRuntimeFlags(argv: string[], parentCwd = process.cwd()): ParentRuntimeFlags {
	const out: ParentRuntimeFlags = { extensionPaths: [], skillPaths: [], promptTemplatePaths: [], appendSystemPrompt: [], noSkills: false, noExtensions: false, noContextFiles: false, noPromptTemplates: false };
	const valued = new Set(["-e", "--extension", "--skill", "--prompt-template", "--append-system-prompt", "--system-prompt"]);
	const skipValued = new Set(["--api-key", "--provider", "--model", "--thinking", "--session", "--session-id", "--session-dir", "--fork", "--name", "-n", "--models", "--tools", "-t", "--exclude-tools", "-xt", "--mode", "--export", "--list-models", "--tui-mode", "--use-theme", "--theme", "--trigger-poll-secs"]);
	const take = (flag: string, value: string) => {
		switch (flag) {
			case "-e":
			case "--extension":
				out.extensionPaths.push(absolutizeFlagValue(value, parentCwd));
				break;
			case "--skill":
				out.skillPaths.push(absolutizeFlagValue(value, parentCwd));
				break;
			case "--prompt-template":
				out.promptTemplatePaths.push(absolutizeFlagValue(value, parentCwd));
				break;
			case "--append-system-prompt":
				out.appendSystemPrompt.push(value);
				break;
			case "--system-prompt":
				out.systemPrompt = value;
				break;
		}
	};
	for (let i = 2; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--") break;
		if (valued.has(a)) {
			if (i + 1 < argv.length) take(a, argv[++i]);
		} else if (a === "--no-skills" || a === "-ns") out.noSkills = true;
		else if (a === "--no-extensions" || a === "-ne") out.noExtensions = true;
		else if (a === "--no-context-files" || a === "-nc") out.noContextFiles = true;
		else if (a === "--no-prompt-templates" || a === "-np") out.noPromptTemplates = true;
		else if (skipValued.has(a)) i++;
		else if (a.startsWith("--") && a.includes("=")) {
			const [k, v] = a.split(/=(.*)/s);
			if (valued.has(k)) take(k, v);
		}
	}
	return out;
}
