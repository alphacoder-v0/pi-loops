export function errorText(e: unknown): string {
	return String((e as { message?: unknown } | null | undefined)?.message ?? e);
}

export function providerErrorText(text: string): string {
	const head = /^\s*(\d{3})\b\s*:?\s*([\s\S]*)$/.exec(text);
	const status = head?.[1];
	const body = (head ? head[2]! : text).trim();
	const said = (words: string) => (status ? `${status}: ${words}` : words);
	if (body.startsWith("{")) {
		let parsed: unknown;
		try { parsed = JSON.parse(body); } catch { return text; }
		const o = parsed as { message?: unknown; error?: unknown } | null;
		const inner = o && typeof o.error === "object" && o.error !== null ? (o.error as { message?: unknown }).message : undefined;
		const message = [o?.message, inner, o?.error].find((m): m is string => typeof m === "string" && m.trim() !== "");
		return message ? said(message.trim()) : text;
	}
	if (status && body.startsWith("<")) return said("the provider answered with a web page, not a message");
	if (status && !body) return `${status} from the provider, with no message`;
	return text;
}
