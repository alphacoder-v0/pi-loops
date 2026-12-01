/**
 * A caught error as one line of text: its `message` when it has one (an `Error`, or a plain object
 * a library threw), else what `String()` makes of it. Every caught error that a record, a row's
 * `last_error`, a reply or a log line says goes through here. A log line that wants the stack reads
 * `err?.stack` first and falls back to this.
 */
export function errorText(e: unknown): string {
	return String((e as { message?: unknown } | null | undefined)?.message ?? e);
}
