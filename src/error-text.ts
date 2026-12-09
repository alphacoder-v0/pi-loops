/**
 * A caught error as one line of text: its `message` when it has one (an `Error`, or a plain object
 * a library threw), else what `String()` makes of it. Every caught error that a record, a row's
 * `last_error`, a reply or a log line says goes through here. A log line that wants the stack reads
 * `err?.stack` first and falls back to this.
 */
export function errorText(e: unknown): string {
	return String((e as { message?: unknown } | null | undefined)?.message ?? e);
}

/**
 * A provider's error, as pi reports a failed model call, said as its sentence (#444). Providers
 * answer with an HTTP status and a body: a JSON envelope whose `message` (or `error.message`, or an
 * `error` string) is the one fact a person needs, a gateway's web page, or nothing. The status is
 * kept; the envelope's keys and punctuation are not. Any other text is returned as it came. The
 * whole answer stays in the run's transcript.
 */
export function providerErrorText(text: string): string {
	const head = /^\s*(\d{3})\b\s*:?\s*([\s\S]*)$/.exec(text);
	const status = head?.[1];
	const body = (head ? head[2]! : text).trim();
	const said = (words: string) => (status ? `${status}: ${words}` : words);
	if (body.startsWith("{")) {
		let parsed: unknown;
		try { parsed = JSON.parse(body); } catch { return text; /* not JSON after all: as it came */ }
		const o = parsed as { message?: unknown; error?: unknown } | null;
		const inner = o && typeof o.error === "object" && o.error !== null ? (o.error as { message?: unknown }).message : undefined;
		const message = [o?.message, inner, o?.error].find((m): m is string => typeof m === "string" && m.trim() !== "");
		return message ? said(message.trim()) : text;
	}
	if (status && body.startsWith("<")) return said("the provider answered with a web page, not a message");
	if (status && !body) return `${status} from the provider, with no message`;
	return text;
}
