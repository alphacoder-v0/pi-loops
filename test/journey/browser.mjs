import * as fs from "node:fs";
import * as path from "node:path";

/**
 * `pageFor(ctx)` gives a journey its `page(expr)`: evaluate `expr` in the browser, return its value,
 * JSON in both directions. JSON has no undefined — `JSON.stringify` of a missing element's chain or a
 * short-circuited `&&` is the bare word, which used to die in JSON.parse as `"undefined" is not valid
 * JSON` instead of reading as the absence it is. Coercing it to null keeps a waitFor polling and makes
 * a plain assertion fail with its own words.
 */
export function pageFor(ctx) {
	return (expr) => JSON.parse(JSON.parse(ctx.browser("eval", `JSON.stringify(${expr}) ?? "null"`).trim()));
}

/** `shotFor(ctx)` gives a journey its `shot(name)`: a screenshot of the page, filed as evidence. */
export function shotFor(ctx) {
	return (name) => {
		const file = path.join(ctx.dir, name);
		ctx.browser("screenshot", file);
		ctx.addEvidence(file);
	};
}

/** `evidenceFor(ctx)` gives a journey its `evidence(name, text)`: a text file of what the run proved, filed as evidence. */
export function evidenceFor(ctx) {
	return (name, text) => {
		const file = path.join(ctx.dir, name);
		fs.writeFileSync(file, text);
		ctx.addEvidence(file);
	};
}
