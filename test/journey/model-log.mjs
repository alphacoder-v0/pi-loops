import { jsonl, textOf } from "./jsonl.mjs";
import * as path from "node:path";


/** The last user message's text in a model-log record. */
export const lastUser = (r) => textOf([...(r.messages ?? [])].reverse().find((x) => x.role === "user"));

/**
 * `loopAsksFor(ctx, prompt)` gives a journey its `loopAsks()`: the model log's records whose last
 * user message carries the prompt — what the loop was asked, in the order the model saw it.
 */
export function loopAsksFor(ctx, prompt) {
	const log = path.join(ctx.boot.root, "logs", "model.jsonl");
	return () => jsonl(log).filter((r) => lastUser(r).includes(prompt));
}
