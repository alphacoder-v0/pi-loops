import * as fs from "node:fs";

/** A jsonl file as its records: tolerant of a line still being written and of the file not written yet. */
export const jsonl = (file) => { try { return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; /* a line still being written */ } }); } catch { return []; /* not written yet */ } };

/** A pi message's text, whether its content is one string or the parts list. */
export const textOf = (m) => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((c) => c?.text ?? "").join(""));

/** The turn's last user message — its index and text — or undefined when there is none. */
export const lastUserMessage = (messages) => {
	const last = messages.findLastIndex((m) => m.role === "user");
	return last === -1 ? undefined : { index: last, text: textOf(messages[last]) };
};
