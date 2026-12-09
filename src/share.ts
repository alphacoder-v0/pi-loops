import { redact } from "./redact.ts";
import { plural } from "./plural.ts";
import { stamp } from "./schedule.ts";
import { TURN_TYPE } from "./mark.ts";

export interface ShareMessage {
	role?: string;
	customType?: string;
	content?: unknown;
	toolName?: string;
	isError?: boolean;
}

export interface RenderedShare {
	markdown: string;
	messages: number;
	toolResults: number;
	redactions: number;
	bytes: number;
}

const REDACTED = /\[REDACTED:[a-z_]+\]/g;

function countRedactions(text: string): number {
	return (text.match(REDACTED) ?? []).length;
}

function blockText(block: any): string {
	if (typeof block === "string") return block;
	if (!block || typeof block !== "object") return "";
	if (block.type === "text") return String(block.text ?? "");
	if (block.type === "thinking") return String(block.thinking ?? "");
	if (block.type === "image") return "`[image]`";
	return "";
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.map(blockText).filter(Boolean).join("\n\n");
	return "";
}

export function shareableMessages(entries: ReadonlyArray<{ type?: string; customType?: string; content?: unknown; message?: ShareMessage }>): ShareMessage[] {
	return entries.flatMap((e) => {
		if (e.type === "message" && e.message) return [e.message];
		if (e.type === "custom_message" && e.customType === TURN_TYPE) return [{ role: "custom", customType: e.customType, content: e.content }];
		return [];
	});
}

export function renderShare(messages: ShareMessage[], meta: { model?: string; sessionId?: string; cwd?: string; when?: Date } = {}): RenderedShare {
	const when = meta.when ?? new Date();
	const body: string[] = [];
	let toolResults = 0;
	let shown = 0;
	for (const m of messages) {
		const role = m.role ?? "unknown";
		if (role === "user") {
			body.push(`## ${shown}. User`, "", contentText(m.content), "");
		} else if (role === "assistant") {
			body.push(`## ${shown}. Assistant`, "");
			const blocks = Array.isArray(m.content) ? m.content : [m.content];
			for (const b of blocks as any[]) {
				if (b?.type === "thinking" && b.thinking) {
					body.push("<details><summary>thinking</summary>", "", "```", String(b.thinking), "```", "", "</details>", "");
				} else if (b?.type === "toolCall") {
					body.push(`**tool call** \`${b.name}\``, "", "```json", JSON.stringify(b.arguments ?? {}, null, 2), "```", "");
				} else {
					const text = blockText(b);
					if (text) body.push(text, "");
				}
			}
		} else if (role === "toolResult") {
			toolResults++;
			body.push(`## ${shown}. Tool result \`${m.toolName ?? ""}\`${m.isError ? " (error)" : ""}`, "", "```", contentText(m.content), "```", "");
		} else if (role === "custom" && m.customType === TURN_TYPE) {
			body.push(`## ${shown}. pi-loops`, "", contentText(m.content) || "`(no displayable content)`", "");
		} else if (role === "custom") {
			body.push(`## ${shown}. ${role}`, "", contentText(m.content) || "`(no displayable content)`", "");
		} else {
			continue;
		}
		shown++;
	}

	const out: string[] = ["# Session transcript", ""];
	if (meta.model) out.push(`- Model: \`${meta.model}\``);
	if (meta.sessionId) out.push(`- Session: \`${meta.sessionId}\``);
	out.push(`- Messages: ${shown}`, `- Exported: ${stamp(when.getTime())}`, "", "> Redacted by pi-loops before upload. Review it anyway: a transcript carries whatever the agent read.", "");

	const markdown = redact([...out, ...body].join("\n"));
	return {
		markdown,
		messages: shown,
		toolResults,
		redactions: countRedactions(markdown),
		bytes: Buffer.byteLength(markdown, "utf8"),
	};
}

export function shareSummary(rendered: RenderedShare, opts: { public: boolean }): string[] {
	return [
		`  ${plural(rendered.messages, "message")}, ${plural(rendered.toolResults, "tool result")}, ${(rendered.bytes / 1024).toFixed(1)} KB`,
		`  ${plural(rendered.redactions, "secret")} masked — the redactor knows common shapes, not every shape`,
		opts.public ? "  visibility: PUBLIC — anyone can find it" : "  visibility: secret gist — unlisted, but anyone with the link can read it",
		"  it contains every file the agent read and every command it ran in this session",
	];
}
