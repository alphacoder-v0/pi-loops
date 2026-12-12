/**
 * `/session-share`: this session as a Markdown transcript, uploaded as a GitHub gist through `gh`.
 *
 * The transcript is rendered here and shelled straight out to `gh gist create` — nothing of it
 * reaches a server of ours, because there is no server of ours. Two things happen before it
 * leaves: everything goes through `redact`, and the command shows what it is about to upload — how
 * many messages, how many tool results, how many secrets it masked. A transcript names every file
 * the agent read and every command it ran, and an upload is the one action here that cannot be
 * taken back, so the summary comes first and the confirmation after it.
 */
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
	/** How many secrets `redact` masked, so the confirmation can say so. */
	redactions: number;
	bytes: number;
}

const REDACTED = /\[REDACTED:[a-z_]+\]/g;

function countRedactions(text: string): number {
	return (text.match(REDACTED) ?? []).length;
}

/** One content block, whatever shape the provider used. */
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

/**
 * The messages a share carries: pi's own message entries and pi-loops turns, in entry order. Other
 * extension entries are records of the conversation, not the conversation.
 */
export function shareableMessages(entries: ReadonlyArray<{ type?: string; customType?: string; content?: unknown; message?: ShareMessage }>): ShareMessage[] {
	return entries.flatMap((e) => {
		if (e.type === "message" && e.message) return [e.message];
		if (e.type === "custom_message" && e.customType === TURN_TYPE) return [{ role: "custom", customType: e.customType, content: e.content }];
		return [];
	});
}

/** One assistant content block as transcript lines: thinking folded away, a call as JSON. */
function assistantBlockLines(b: any): string[] {
	if (b?.type === "thinking" && b.thinking) {
		return ["<details><summary>thinking</summary>", "", "```", String(b.thinking), "```", "", "</details>", ""];
	}
	if (b?.type === "toolCall") {
		return [`**tool call** \`${b.name}\``, "", "```json", JSON.stringify(b.arguments ?? {}, null, 2), "```", ""];
	}
	const text = blockText(b);
	return text ? [text, ""] : [];
}

function assistantLines(m: ShareMessage, shown: number): string[] {
	const lines = [`## ${shown}. Assistant`, ""];
	const blocks = Array.isArray(m.content) ? m.content : [m.content];
	for (const b of blocks as any[]) lines.push(...assistantBlockLines(b));
	return lines;
}

/**
 * One message as transcript lines, or undefined for a shape nobody would recognise — skipped
 * rather than printed. `toolResult` marks the one role the header counts on its own.
 */
function messageLines(m: ShareMessage, shown: number): { lines: string[]; toolResult: boolean } | undefined {
	const role = m.role ?? "unknown";
	if (role === "user") {
		return { lines: [`## ${shown}. User`, "", contentText(m.content), ""], toolResult: false };
	}
	if (role === "assistant") {
		return { lines: assistantLines(m, shown), toolResult: false };
	}
	if (role === "toolResult") {
		return { lines: [`## ${shown}. Tool result \`${m.toolName ?? ""}\`${m.isError ? " (error)" : ""}`, "", "```", contentText(m.content), "```", ""], toolResult: true };
	}
	if (role === "custom" && m.customType === TURN_TYPE) {
		return { lines: [`## ${shown}. pi-loops`, "", contentText(m.content) || "`(no displayable content)`", ""], toolResult: false };
	}
	if (role === "custom") {
		return { lines: [`## ${shown}. ${role}`, "", contentText(m.content) || "`(no displayable content)`", ""], toolResult: false };
	}
	return undefined;
}

/**
 * Render the messages of a session as Markdown. Pure: the caller decides where it goes, which is
 * what makes the redaction counting testable without a session, a model or a network.
 */
export function renderShare(messages: ShareMessage[], meta: { model?: string; sessionId?: string; cwd?: string; when?: Date } = {}): RenderedShare {
	const when = meta.when ?? new Date();
	// The body first, then the header: a message of a shape nobody would recognise is skipped, so
	// what the header claims and what the confirmation the user approves reports have to be the one
	// count — the rendered one. `messages.length` was the other, and they differ exactly when the
	// transcript holds something unusual.
	const body: string[] = [];
	let toolResults = 0;
	let shown = 0;
	for (const m of messages) {
		const rendered = messageLines(m, shown);
		if (!rendered) continue; // nothing a reader would recognise; skip rather than print a shape
		if (rendered.toolResult) toolResults++;
		body.push(...rendered.lines);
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

/**
 * What the confirmation says before anything leaves the machine. The redaction count is reported,
 * but never on its own: a count of zero reads as "nothing sensitive in here", and what it actually
 * means is that no *known shape* matched. The redactor does not know your employer's key format,
 * and a secret wrapped across two lines of tool output is two strings as far as it is concerned.
 */
export function shareSummary(rendered: RenderedShare, opts: { public: boolean }): string[] {
	return [
		`  ${plural(rendered.messages, "message")}, ${plural(rendered.toolResults, "tool result")}, ${(rendered.bytes / 1024).toFixed(1)} KB`,
		`  ${plural(rendered.redactions, "secret")} masked — the redactor knows common shapes, not every shape`,
		opts.public ? "  visibility: PUBLIC — anyone can find it" : "  visibility: secret gist — unlisted, but anyone with the link can read it",
		"  it contains every file the agent read and every command it ran in this session",
	];
}
