import * as fs from "node:fs";
import * as http from "node:http";

const reply = process.env.FAKE_MODEL_REPLY ?? "nothing to report";
const finish = process.env.FAKE_MODEL_FINISH ?? "stop";
const toolCommand = process.env.FAKE_MODEL_TOOL_COMMAND;
const toolScript = process.env.FAKE_MODEL_TOOL_SCRIPT ? JSON.parse(process.env.FAKE_MODEL_TOOL_SCRIPT) : [];
const portFile = process.argv[2];
if (!portFile) {
	process.stderr.write("fake-model: give the file to write the port to\n");
	process.exit(2);
}

const chunk = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 0, model: "fake-model" };
const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
const sse = (res, delta, finish) => res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage } : {}) })}\n\n`);
const textOf = (m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((c) => (typeof c === "string" ? c : c?.text ?? "")).join(""));

function scripted(messages) {
	let last = -1;
	for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === "user") { last = i; break; }
	if (last === -1 || messages.slice(last).some((m) => m.role === "tool")) return undefined;
	const text = textOf(messages[last]);
	return toolScript.find((s) => text.includes(s.match));
}

function ruleCheckReply(messages) {
	const user = [...messages].reverse().find((m) => m.role === "user");
	const listed = user && /Dynamic trigger rules:\n(\[[\s\S]*?\n\])/.exec(textOf(user));
	if (!listed) return undefined;
	let rules = [];
	try {
		rules = JSON.parse(listed[1]);
	} catch {
		return undefined;
	}
	const hits = rules.filter((r) => {
		const p = /(?:~|\$HOME)\/(\S+)/.exec(String(r.condition ?? ""));
		return p && fs.existsSync(`${process.env.HOME}/${p[1]}`);
	});
	return hits.length ? `matched ${hits.map((r) => r.id).join(" ")}. it is there` : "no dynamic trigger rule matched";
}

const server = http.createServer((req, res) => {
	let body = "";
	req.on("data", (c) => (body += c));
	req.on("end", () => {
		if (process.env.FAKE_MODEL_LOG) fs.appendFileSync(process.env.FAKE_MODEL_LOG, `${body}\n`);
		if (!req.url.endsWith("/chat/completions")) {
			res.writeHead(404);
			res.end();
			return;
		}
		let messages = [];
		try {
			messages = JSON.parse(body).messages ?? [];
		} catch {
		}
		res.writeHead(200, { "content-type": "text/event-stream" });
		const call = toolCommand && !messages.some((m) => m.role === "tool") ? { tool: "bash", args: { command: toolCommand } } : scripted(messages);
		const looked = !call && process.env.FAKE_MODEL_RULE_PATHS ? ruleCheckReply(messages) : undefined;
		if (looked !== undefined) {
			sse(res, { role: "assistant", content: looked }, null);
			sse(res, {}, "stop");
		} else if (call) {
			sse(res, { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: call.tool, arguments: JSON.stringify(call.args ?? {}) } }] }, null);
			sse(res, {}, "tool_calls");
		} else {
			sse(res, { role: "assistant", content: reply }, null);
			sse(res, {}, finish);
		}
		res.write("data: [DONE]\n\n");
		res.end();
	});
});
server.listen(0, "127.0.0.1", () => {
	fs.writeFileSync(`${portFile}.tmp`, `${server.address().port}\n`);
	fs.renameSync(`${portFile}.tmp`, portFile);
});
