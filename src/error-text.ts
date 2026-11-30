/**
 * An error as one line of text: an `Error`'s message, anything else thrown as `String()` makes it.
 * The `instanceof Error` reading of a caught error, written once. The `err?.message ?? err` reading
 * that much of src/ still writes inline differs for a plain object with a `message`.
 */
export function errorText(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}
