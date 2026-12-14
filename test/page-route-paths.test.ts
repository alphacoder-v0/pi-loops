import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

const page = fs.readFileSync(path.join(process.cwd(), "src/web/page.js"), "utf8");
const server = fs.readFileSync(path.join(process.cwd(), "src/page-server.ts"), "utf8");

type Positions = { swapApi: number; apiFetch: number; inboxFetchAt: number };

/** The positions of the forwarding calls inside the helpers, which a literal scan must not count as requests. */
function helperPositions(pageSource: string): Positions {
	const swapBody = /^async function swap\(call, body, why\) \{[\s\S]*?^}/m.exec(pageSource);
	const swapApi = swapBody?.[0].includes("api(call, body)") ? pageSource.indexOf("api(call, body)", swapBody.index) : -1;
	const apiBody = /^const api = \(p, b\) => \{[\s\S]*?^};/m.exec(pageSource);
	const apiFetch = apiBody?.[0].includes("fetch(") ? pageSource.indexOf("fetch(", apiBody.index) : -1;
	const inboxFetch = /const inboxPost = \(route, b\) =>\s*fetch\(route,/.exec(pageSource);
	const inboxFetchAt = inboxFetch ? pageSource.indexOf("fetch(", inboxFetch.index) : -1;
	return { swapApi, apiFetch, inboxFetchAt };
}

/** A literal first argument's route, when the call passes one the scan understands. */
function classifyLiteral(arg: string, conversationHelper: boolean): { route: string; scope: "conversation" | "global" } | undefined {
	const literal = /^("|')([^"']*)\1([\s\S]*)$/.exec(arg);
	if (!literal) return undefined;
	if (literal[3].trim() && !(/^\s*\+/.test(literal[3]) && (literal[2].includes("?") || literal[3].trim() === "+ q"))) return undefined;
	return { route: literal[2], scope: conversationHelper ? "conversation" : "global" };
}

/** A fetch or EventSource route built as "/c/" + SESSION + "<route>", when the call passes one. */
function classifyPrefixed(name: string, arg: string): string | undefined {
	if (name !== "fetch" && name !== "EventSource") return undefined;
	const prefixed = /^("|')\/c\/\1\s*\+\s*SESSION\s*\+\s*("|')([^"']*)\2([\s\S]*)$/.exec(arg);
	if (!prefixed) return undefined;
	if (prefixed[4].trim() && !(prefixed[3].includes("?") && /^\s*\+/.test(prefixed[4]))) return undefined;
	return prefixed[3];
}

/** Whether the call is the forward inside api, swap or inboxPost, which is not itself a request. */
function isHelperForward(name: string, arg: string, index: number, pos: Positions): boolean {
	if (name === "api" && arg === "call" && index === pos.swapApi) return true;
	if (name === "fetch" && arg === '"/c/" + SESSION + p' && index === pos.apiFetch) return true;
	return name === "fetch" && arg === "route" && index === pos.inboxFetchAt;
}

/** The route one call requests, or why it is not a request the scan understands. */
function classifyCall(pageSource: string, match: RegExpExecArray, pos: Positions): { route?: string; scope?: "conversation" | "global"; skip: boolean; issue?: string } {
	const [, name, raw] = match;
	if (/function\s+$/.test(pageSource.slice(Math.max(0, match.index - 20), match.index))) return { skip: true };
	const arg = raw.trim();
	const conversationHelper = name === "api" || name === "swap";
	const literal = classifyLiteral(arg, conversationHelper);
	if (literal) return { skip: false, route: literal.route, scope: literal.scope };
	const prefixed = classifyPrefixed(name, arg);
	if (prefixed !== undefined) return { skip: false, route: prefixed, scope: "conversation" };
	if (isHelperForward(name, arg, match.index, pos)) return { skip: true };
	const line = pageSource.slice(0, match.index).split("\n").length;
	return { skip: true, issue: `unrecognized ${name} request at page.js:${line}: ${arg}` };
}

/** The client calls of page.js, by scope, plus the calls the scan could not read. */
function scanClientCalls(pageSource: string): { client: { conversation: Set<string>; global: Set<string> }; unexpected: string[] } {
	const client = { conversation: new Set<string>(), global: new Set<string>() };
	const unexpected: string[] = [];
	const pos = helperPositions(pageSource);
	const calls = /\b(api|swap|inboxPost|fetch|EventSource)\s*\(\s*([^,)]*)/g;
	let match: RegExpExecArray | null;
	while ((match = calls.exec(pageSource))) {
		const read = classifyCall(pageSource, match, pos);
		if (read.issue) unexpected.push(read.issue);
		if (read.skip) continue;
		client[read.scope!].add(read.route!.split("?", 1)[0]);
	}
	return { client, unexpected };
}

/** The routes the server answers, by scope, from its route and pathname equality checks. */
function scanServerRoutes(serverSource: string): { conversation: Set<string>; global: Set<string> } {
	const serverRoutes = { conversation: new Set<string>(), global: new Set<string>() };
	for (const [, condition] of serverSource.matchAll(/^\s*if\s*\((.*)\)\s+(?:\{|return\b)/gm)) {
		if (!/\breq\.method\s*===/.test(condition)) continue;
		for (const [, , route] of condition.matchAll(/\broute\s*===\s*(["'])(\/[^"']*)\1/g)) serverRoutes.conversation.add(route);
		for (const [, , route] of condition.matchAll(/\burl\.pathname\s*===\s*(["'])(\/[^"']*)\1/g)) serverRoutes.global.add(route);
	}
	return serverRoutes;
}

function sourceIssues(pageSource: string, serverSource: string): string[] {
	const { client, unexpected } = scanClientCalls(pageSource);
	const serverRoutes = scanServerRoutes(serverSource);
	if (!client.conversation.size || !client.global.size || !serverRoutes.conversation.size || !serverRoutes.global.size) {
		unexpected.push("route scan found no paths in one or more client/server namespaces; expected literal calls and route/url.pathname equality checks");
	}
	for (const scope of ["conversation", "global"] as const) {
		for (const route of client[scope]) if (!serverRoutes[scope].has(route)) unexpected.push(`client ${scope} path ${route} has no matching server ${scope} route`);
	}
	return unexpected;
}

test("page application request paths match server route names", async (t) => {
	assert.deepEqual(sourceIssues(page, server), []);
	await t.test("a renamed client path is reported", () => {
		const changed = page.replace('api("/queue/send"', 'api("/queue/send-renamed"');
		assert.notEqual(changed, page, "the client mutation changes exactly one route literal");
		assert.ok(sourceIssues(changed, server).some((issue) => issue.includes("/queue/send-renamed") && issue.includes("no matching server")));
	});
	await t.test("a renamed server path is reported", () => {
		const changed = server.replace('route === "/queue/send"', 'route === "/queue/send-renamed"');
		assert.notEqual(changed, server, "the server mutation changes exactly one route literal");
		assert.ok(sourceIssues(page, changed).some((issue) => issue.includes("/queue/send") && issue.includes("no matching server")));
	});
	await t.test("a dispatch or authorization check does not count as the handler", () => {
		const loops = server.replace('!prefixed && (url.pathname === "/loops/stop"', '!prefixed && (url.pathname === "/loops/stop-renamed"');
		assert.deepEqual(sourceIssues(page, loops), ["client global path /loops/stop has no matching server global route"]);
		const events = server.replace('if (route === "/events" && req.method === "GET")', 'if (route === "/events-renamed" && req.method === "GET")');
		assert.deepEqual(sourceIssues(page, events), ["client conversation path /events has no matching server conversation route"]);
	});
});
