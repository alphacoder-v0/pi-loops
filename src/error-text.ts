/**
 * An error as one line of text: an `Error`'s message, anything else thrown as `String()` makes it.
 * The one rule for the text of a caught error that a record, a row's `last_error` or a log line keeps.
 */
export function errorText(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}
