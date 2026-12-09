import { test } from "node:test";
import { convertedAndOn } from "./v2-jobs.ts";
import assert from "node:assert/strict";
import { tmp } from "./tmp.ts";
import { convertStores } from "../src/convert-v2.ts";
import * as http from "node:http";
import * as net from "node:net";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { plainJobRow, requestFingerprint, ruleResultRow } from "../src/engine.ts";
import { RequestStore, type Row } from "../src/requests.ts";
import { LeaseStore } from "../src/lease.ts";
import { TriggerStore } from "../src/triggers.ts";
import type { PageChild } from "../src/page-children.ts";
import { type PageServerOptions, webToken } from "../src/page-server.ts";
import { rpcPi, startTestPage, until } from "./page-harness.ts";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { stamp } from "../src/schedule.ts";

async function startWeb(
	dir: string,
	piScript: string,
	opts: { named?: string; open?: { sessionId: string; sessionFile: string }; known?: PageServerOptions["sessions"]["known"] } = {},
) {
	const fake = path.join(dir, `fakepi-${randomUUID().slice(0, 8)}`);
	fs.writeFileSync(fake, piScript, { mode: 0o755 });
	const token = webToken(path.join(dir, "loops"), (message) => {
		throw new Error(message);
	});
	const { pool, server, logs, stop } = await startTestPage(dir, fake, { server: { token, ...(opts.known ? { sessions: { known: opts.known } } : {}) } });
	let child: PageChild;
	try {
		child = await pool.open({ cwd: process.cwd(), piArgs: [], ...opts.open });
		const named = opts.named;
		if (named !== undefined) assert.ok(await until(() => pool.keyOf(child) === named), `pi said it is in ${named}; the pool has it as ${pool.keyOf(child)}`);
	} catch (err) {
		await stop();
		throw err;
	}
	const root = server.url();
	const url = `${root}c/${encodeURIComponent(pool.keyOf(child) ?? opts.open?.sessionId ?? `new-${child.pid}`)}/`;
	const post = async (p: string, b: unknown) => (await (await fetch(`${url}${p}`, { method: "POST", headers: { "x-pi-web-token": token, "content-type": "application/json" }, body: JSON.stringify(b) })).json()) as any;
	const state = async () => (await (await fetch(`${url}state?token=${token}`)).json()) as any;
	return { url, root, token, pool, child, logs, post, state, stop };
}

async function keyFor(url: string, token: string, kind: "events" | "file" | "preview", keyPath?: string): Promise<string> {
	const r = (await (await fetch(`${url}key`, { method: "POST", headers: { "x-pi-web-token": token, "content-type": "application/json" }, body: JSON.stringify({ for: kind, path: keyPath }) })).json()) as any;
	if (typeof r.key !== "string") throw new Error(`no key: ${JSON.stringify(r)}`);
	return r.key;
}

const eventsAt = async (url: string, token: string) => `${url}events?key=${await keyFor(url, token, "events")}`;

test("a pi that refuses to start leaves the server answering, and its page says why", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const sessionFile = path.join(dir, "s1.jsonl");
	const uncaught: unknown[] = [];
	const onUncaught = (err: unknown) => void uncaught.push(err);
	process.on("uncaughtException", onUncaught);
	process.on("unhandledRejection", onUncaught);
	const web = await startWeb(dir, '#!/bin/sh\necho \'Error: Tool "cron_create" conflicts with /somewhere/else\' >&2\nexit 1\n', {
		open: { sessionId: "s1", sessionFile },
		known: (id) => (id === "s1" ? { cwd: dir, sessionFile } : undefined),
	});
	try {
		let page = { status: 0, text: "" };
		for (let i = 0; i < 6 && page.status !== 503; i++) {
			assert.ok(await until(() => !web.pool.has("s1")), "pi exited");
			const r = await fetch(web.url, { headers: { "x-pi-web-token": web.token } });
			page = { status: r.status, text: await r.text() };
		}
		assert.equal(page.status, 503, `the page stops starting it; got:\n${page.text}`);
		assert.match(page.text, /Tool &quot;cron_create&quot; conflicts with \/somewhere\/else/, "pi's reason reaches the page");
		assert.equal((await fetch(`${web.root}manifest.webmanifest`)).status, 200, "and the server is still answering");
		assert.deepEqual(uncaught, [], "nothing escaped to the process");
	} finally {
		await web.stop();
		process.off("uncaughtException", onUncaught);
		process.off("unhandledRejection", onUncaught);
	}
});

test("a pi that starts is served, and one visit is enough for that browser", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const web = await startWeb(dir, "#!/bin/sh\nsleep 8\n");
	try {
		const bare = web.url;
		const token = fs.readFileSync(path.join(dir, "loops", "web-token"), "utf8").trim();
		const url = `${bare}?token=${token}`;

		let fetchError: unknown;
		const cold = await fetch(bare).catch((e) => {
			fetchError = e;
			return undefined;
		});
		assert.equal(cold?.status, 403, `the page needs the token, even from localhost${fetchError ? ` (${fetchError})` : ""}`);
		const sneaky = `%C3%A9${token.slice(1)}`;
		assert.equal((await fetch(`${bare}?token=${sneaky}`)).status, 403, "a token of the wrong byte length is refused");
		assert.equal((await fetch(bare)).status, 403, "and the server is still answering");
		assert.match(await (cold as Response).text(), /pi-loops/, "and says how to get in");

		const withToken = await fetch(url);
		assert.equal(withToken.status, 200);
		const cookie = withToken.headers.get("set-cookie") ?? "";
		assert.match(cookie, /^pi_web_device=[0-9a-f]{32};/, "the visit leaves a device cookie");
		assert.equal(cookie.includes(token), false, "with no token in it");
		assert.match(cookie, /SameSite=Strict/i, "which no other site can make the browser send");
		assert.match(cookie, /HttpOnly/i);

		const warm = await fetch(bare, { headers: { cookie: cookie.split(";")[0] } });
		assert.equal(warm.status, 200, "the bare address works from then on");
		assert.equal((await warm.text()).includes(token), false, "and the page it serves has no token in it");
	} finally {
		await web.stop();
	}
});

test("the token outlives the server, so the address does not change", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const file = path.join(dir, "loops", "web-token");
	const token = async () => {
		const web = await startWeb(dir, "#!/bin/sh\nsleep 2\n");
		try {
			assert.equal((await fetch(`${web.url}?token=${fs.readFileSync(file, "utf8").trim()}`)).status, 200, "the server takes the token in the file");
			return web.token;
		} finally {
			await web.stop();
		}
	};
	const first = await token();
	assert.match(first, /^[0-9a-f]{32}$/, "the first start made a token");
	assert.equal(await token(), first, "and the second start uses the same one");
	assert.equal(fs.statSync(file).mode & 0o777, 0o600, "readable by nobody else");

	fs.chmodSync(file, 0o644);
	await token();
	assert.equal(fs.statSync(file).mode & 0o777, 0o600, "a loose mode is fixed on the next start");
});

test("the first 0.24 start replaces a token an earlier version wrote, once", () => {
	const loops = path.join(tmp("pi-loops-web-token-"), "loops");
	fs.mkdirSync(loops, { recursive: true });
	const file = path.join(loops, "web-token");
	const marker = path.join(loops, "web-token.v024");
	const fail = (message: string): never => {
		throw new Error(message);
	};
	const old = "0228aaaabbbbccccddddeeeeffff0000";
	fs.writeFileSync(file, `${old}\n`, { mode: 0o600 });
	const first = webToken(loops, fail);
	assert.notEqual(first, old, "the 0.22.8 token is not kept");
	assert.match(first, /^[0-9a-f]{32}$/);
	assert.equal(fs.readFileSync(file, "utf8").trim(), first, "the new token is the one in the file");
	assert.ok(fs.existsSync(marker), "and the marker is written");
	assert.equal(fs.statSync(marker).mode & 0o777, 0o600);
	assert.equal(webToken(loops, fail), first, "a second start keeps the new token");

	fs.writeFileSync(file, "my-own-token-1234\n", { mode: 0o600 });
	assert.equal(webToken(loops, fail), "my-own-token-1234");

	const fresh = path.join(tmp("pi-loops-web-token-"), "loops");
	const made = webToken(fresh, fail);
	assert.ok(fs.existsSync(path.join(fresh, "web-token.v024")));
	assert.equal(webToken(fresh, fail), made);

	fs.rmSync(file);
	fs.symlinkSync(path.join(fresh, "web-token"), file);
	assert.throws(() => webToken(loops, fail), /is not a regular file/);
	fs.rmSync(marker);
	assert.throws(() => webToken(loops, fail), /is not a regular file/, "and the rotation does not write through it");
	assert.equal(fs.readFileSync(path.join(fresh, "web-token"), "utf8").trim(), made, "the file it points at is untouched");
});

test("a marker that is a symlink is not written through", () => {
	const loops = path.join(tmp("pi-loops-web-token-"), "loops");
	fs.mkdirSync(loops, { recursive: true });
	const target = path.join(tmp("pi-loops-web-token-"), "someone-elses-choice");
	fs.symlinkSync(target, path.join(loops, "web-token.v024"));
	const token = path.join(loops, "web-token");
	fs.writeFileSync(token, "0228aaaabbbbccccddddeeeeffff0000\n", { mode: 0o600 });
	const fail = (message: string): never => {
		throw new Error(message);
	};
	for (let i = 0; i < 2; i++) {
		assert.throws(() => webToken(loops, fail), /web-token\.v024 is not a regular file/);
		assert.equal(fs.readFileSync(token, "utf8").trim(), "0228aaaabbbbccccddddeeeeffff0000", "the token is not rotated under a marker it cannot read");
	}
	assert.equal(fs.existsSync(path.join(loops, "web-token.lock")), false, "and the refusal leaves no lock to hold the next start");
	assert.equal(fs.existsSync(target), false, "nothing was created where the link points");
});

test("two first starts at once both come up, on the one token the file holds", async () => {
	const loops = path.join(tmp("pi-loops-web-token-"), "loops");
	fs.mkdirSync(loops, { recursive: true });
	fs.writeFileSync(path.join(loops, "web-token"), "0228aaaabbbbccccddddeeeeffff0000\n", { mode: 0o600 });
	const src = pathToFileURL(path.join(process.cwd(), "src", "page-server.ts")).href;
	const script = `import { webToken } from ${JSON.stringify(src)}; process.stdout.write(webToken(${JSON.stringify(loops)}, (m) => { process.stderr.write(m); process.exit(1); }));`;
	const run = () =>
		new Promise<{ code: number | null; out: string }>((resolve) => {
			const child = spawn(process.execPath, ["--import", path.join(process.cwd(), "src", "register-pi.mjs"), "--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
			let out = "";
			child.stdout.on("data", (d) => (out += d));
			child.on("exit", (code) => resolve({ code, out }));
		});
	const results = await Promise.all(Array.from({ length: 4 }, run));
	assert.deepEqual(results.map((r) => r.code), [0, 0, 0, 0], "none exits on the marker");
	const tokens = new Set(results.map((r) => r.out));
	assert.equal(tokens.size, 1, `one token: ${[...tokens].join(", ")}`);
	assert.equal(fs.readFileSync(path.join(loops, "web-token"), "utf8").trim(), [...tokens][0], "and it is the one in the file");
	assert.notEqual([...tokens][0], "0228aaaabbbbccccddddeeeeffff0000");
});

test("a token file another user owns still fails, before and after the rotation", () => {
	const loops = path.join(tmp("pi-loops-web-token-"), "loops");
	fs.mkdirSync(loops, { recursive: true });
	fs.writeFileSync(path.join(loops, "web-token"), "0228aaaabbbbccccddddeeeeffff0000\n", { mode: 0o600 });
	const fail = (message: string): never => {
		throw new Error(message);
	};
	const getuid = process.getuid;
	process.getuid = () => (getuid ? getuid() : 0) + 1;
	try {
		assert.throws(() => webToken(loops, fail), /belongs to another user/);
		fs.writeFileSync(path.join(loops, "web-token.v024"), "");
		assert.throws(() => webToken(loops, fail), /belongs to another user/);
	} finally {
		process.getuid = getuid;
	}
	assert.equal(fs.readFileSync(path.join(loops, "web-token"), "utf8").trim(), "0228aaaabbbbccccddddeeeeffff0000", "nothing was rewritten");
});

const WAIT_FOR_EXIT = 'while IFS= read -r line; do [ "$line" = exit ] && break; done';

function eventsUntilExit(url: string, connected: () => void, capMs = 8000): Promise<string> {
	return new Promise((resolve) => {
		let raw = "";
		const done = () => {
			clearTimeout(cap);
			req.destroy();
			resolve(raw);
		};
		const cap = setTimeout(done, capMs);
		const req = http.get(url, (res) => {
			res.on("data", (d) => {
				raw += d.toString();
				if (/"pi_exit".*\n/.test(raw)) done();
			});
			res.on("end", done);
			res.on("error", done);
			connected();
		});
		req.on("error", done);
	});
}

function replayEvents(url: string, quietMs = 400, capMs = 10_000): Promise<any[]> {
	return new Promise((resolve) => {
		const events: any[] = [];
		let buf = "";
		let req: http.ClientRequest | undefined;
		let quiet: NodeJS.Timeout | undefined;
		let hard: NodeJS.Timeout | undefined;
		const done = () => {
			clearTimeout(quiet);
			clearTimeout(hard);
			req?.destroy();
			resolve(events);
		};
		hard = setTimeout(done, capMs);
		req = http.get(url, (res) => {
			res.setEncoding("utf8");
			res.on("data", (chunk: string) => {
				buf += chunk;
				let nl;
				while ((nl = buf.indexOf("\n")) !== -1) {
					const line = buf.slice(0, nl);
					buf = buf.slice(nl + 1);
					if (line.startsWith("data: ")) {
						try {
							events.push(JSON.parse(line.slice(6)));
						} catch {
						}
					}
				}
				clearTimeout(quiet);
				quiet = setTimeout(done, quietMs);
			});
		});
		req.on("error", done);
	});
}

test("a request line that is not a URL is answered 400, and the front end keeps serving", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const web = await startWeb(dir, "#!/bin/sh\nsleep 8\n");
	try {
		const { url, token } = web;
		const { port } = new URL(url);
		const raw = await new Promise<string>((resolve, reject) => {
			const sock = net.connect(Number(port), "127.0.0.1", () => sock.end("GET //[ HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"));
			let got = "";
			sock.on("data", (d) => (got += d));
			sock.on("end", () => resolve(got));
			sock.on("error", reject);
		});
		assert.match(raw, /^HTTP\/1\.1 400/);
		assert.equal((await fetch(`${url}?token=${token}`)).status, 200, "still serving");
	} finally {
		await web.stop();
	}
});

test("a request another site started is refused, token or not", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const web = await startWeb(dir, "#!/bin/sh\nsleep 8\n");
	try {
		const { url, token } = web;
		const port = new URL(url).port;

		for (const headers of [
			{ "sec-fetch-site": "cross-site" },
			{ "sec-fetch-site": "same-site" },
			{ origin: "http://localhost:5173" },
		]) {
			const r = await fetch(url, { headers: { ...headers, "x-pi-web-token": token } });
			assert.equal(r.status, 403, `refused ${JSON.stringify(headers)}`);
		}
		const ok = await fetch(url, { headers: { "sec-fetch-site": "same-origin", origin: `http://127.0.0.1:${port}`, "x-pi-web-token": token } });
		assert.equal(ok.status, 200, "its own page still works");
	} finally {
		await web.stop();
	}
});

test("a phone gets in with the six-digit code, and the page is installable", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const web = await startWeb(dir, "#!/bin/sh\nsleep 8\n");
	try {
		const { url, root, token } = web;
		const minted = await fetch(`${root}pair`, { method: "POST", headers: { "x-pi-web-token": token, "content-type": "application/json" } });
		const code = (await minted.json()).code as string;
		assert.match(code, /^\d{6}$/, "a code a screen keyboard can manage");

		assert.equal((await fetch(`${url}?pair=ÿÿÿÿÿÿ`)).status, 403, "a multibyte guess is just wrong, not a 500");
		assert.equal((await fetch(`${url}?pair=${code === "000000" ? "111111" : "000000"}`)).status, 403);

		const paired = await fetch(`${url}?pair=${code}`);
		assert.equal(paired.status, 200, "the code lets that device in");
		assert.match(paired.headers.get("set-cookie") ?? "", /^pi_web_device=/, "and leaves it paired");
		assert.equal((await fetch(`${url}?pair=${code}`)).status, 403, "and is spent");

		const next = (await (await fetch(`${root}pair`, { method: "POST", headers: { "x-pi-web-token": token, "content-type": "application/json" } })).json()).code as string;
		await fetch(`${root}pair`, { method: "POST", headers: { "x-pi-web-token": token, "content-type": "application/json" }, body: JSON.stringify({ cancel: true }) });
		assert.equal((await fetch(`${url}?pair=${next}`)).status, 403, "a cancelled code is not a code");

		const minted2 = await (await fetch(`${root}pair`, { method: "POST", headers: { "x-pi-web-token": token, "content-type": "application/json" } })).json();
		assert.ok(minted2.expiresIn > 0, `a code says how long it lasts; got ${JSON.stringify(minted2)}`);
		assert.ok(Array.isArray(minted2.addresses), "and which addresses it would work on");

		const manifest = await fetch(`${root}manifest.webmanifest`);
		assert.equal(manifest.status, 200);
		assert.equal((await manifest.json()).display, "standalone", "so a phone opens it without browser chrome");
		assert.equal((await fetch(`${root}icon.svg`)).status, 200);
		assert.equal((await fetch(`${root}icon.svg`, { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
	} finally {
		await web.stop();
	}
});

test("the transcript hand-off carries the number the events are counted from", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const answering = answeringPi({});
	const web = await startWeb(dir, answering);
	try {
		const { url, token } = web;

		const hist = await (await fetch(`${url}history?token=${token}`)).json();
		assert.equal(typeof hist.seq, "number", "/history says where the event stream had got to");
	} finally {
		await web.stop();
	}
});

test("/state says whether the host is up from the host's own record, on every request", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const loops = path.join(dir, "loops");
	fs.mkdirSync(loops, { recursive: true });
	const web = await startWeb(dir, chattyPi(dir, []));
	try {
		const { url, token } = web;
		const state = async () => (await (await fetch(`${url}state?token=${token}`)).json()) as any;

		assert.equal((await state()).automation.hostPid, undefined, "no record, no host");
		fs.writeFileSync(path.join(loops, "host-service.json"), JSON.stringify({ v: 1, pid: process.pid, startedAt: new Date().toISOString() }));
		assert.equal((await state()).automation.hostPid, process.pid, "a live host is seen at once");
		fs.rmSync(path.join(loops, "host-service.json"));
		assert.equal((await state()).automation.hostPid, undefined, "and one that went away is gone at once");
	} finally {
		await web.stop();
	}
});

test("the event backlog a late-joining browser replays is bounded", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const said = Array.from({ length: 900 }, (_, i) => ({ type: "test_event", n: i }));
	const web = await startWeb(dir, chattyPi(dir, said));
	try {
		const { url, token } = web;
		const state = async () => (await (await fetch(`${url}state?token=${token}`)).json()) as any;

		let seq = 0;
		for (const deadline = Date.now() + 6000; Date.now() < deadline; ) {
			seq = (await state()).seq;
			if (seq >= said.length) break;
			await new Promise((r) => setTimeout(r, 50));
		}
		assert.ok(seq >= said.length, `every event was read; got ${seq}`);
		await new Promise((r) => setTimeout(r, 300));
		seq = (await state()).seq;

		const replayed = await replayEvents(await eventsAt(url, token));
		assert.equal(replayed.length, 800, "the replay is the cap, not the whole backlog");
		assert.equal(replayed[0].seq, seq - 800 + 1, "the oldest kept is the 800th-newest event");
		assert.equal(replayed.at(-1).seq, seq, "and the newest is still there");
	} finally {
		await web.stop();
	}
});

test("dialogs held for a browser that turns up are bounded, oldest first", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const asks = Array.from({ length: 60 }, (_, i) => ({ type: "extension_ui_request", id: `ask-${i}`, method: "confirm", title: `t${i}`, message: `m${i}` }));
	const web = await startWeb(dir, chattyPi(dir, asks));
	try {
		const { url, token } = web;

		let state: any = {};
		for (const deadline = Date.now() + 6000; Date.now() < deadline; ) {
			state = await (await fetch(`${url}state?token=${token}`)).json();
			if (state.seq >= asks.length) break;
			await new Promise((r) => setTimeout(r, 50));
		}
		assert.ok(state.seq >= asks.length, `every dialog was asked; got ${state.seq}`);
		assert.equal(state.pendingAsks.length, 50, "the held list is capped");
		assert.deepEqual(state.pendingAsks.map((a: any) => a.id), asks.slice(-50).map((a) => a.id), "the oldest are the ones let go");
	} finally {
		await web.stop();
	}
});

test("a dialog pi times out is not offered again, and one replayed carries the time it has left", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const asks = [
		{ type: "extension_ui_request", id: "timed", method: "confirm", title: "Allow this in a scheduled turn?", message: "m", timeout: 3000 },
		{ type: "extension_ui_request", id: "open", method: "confirm", title: "t", message: "m" },
	];
	const web = await startWeb(dir, chattyPi(dir, asks));
	try {
		const { url, token } = web;
		const state = async () => (await fetch(`${url}state?token=${token}`)).json();

		let first: any = {};
		for (const deadline = Date.now() + 2000; Date.now() < deadline; ) {
			first = await state();
			if (first.pendingAsks?.length === 2) break;
			await new Promise((r) => setTimeout(r, 50));
		}
		assert.equal(first.pendingAsks?.length, 2, "both dialogs are held at first");
		await new Promise((r) => setTimeout(r, 500));
		const timed = (await state()).pendingAsks.find((a: any) => a.id === "timed");
		assert.ok(timed.timeout > 0 && timed.timeout <= 2500, `a replayed timed dialog carries what is left of its time; got ${timed.timeout}`);
		assert.equal("expiresAt" in timed, false, "the server's own clock stays on the server");
		await new Promise((r) => setTimeout(r, 2600));
		assert.deepEqual((await state()).pendingAsks.map((a: any) => a.id), ["open"], "the timed-out dialog is gone; the untimed one is still held");
		const ac = new AbortController();
		const res = await fetch(await eventsAt(url, token), { signal: ac.signal });
		const reader = res.body!.getReader();
		let text = "";
		for (const deadline = Date.now() + 1000; Date.now() < deadline && !text.includes('"id":"open"'); ) text += new TextDecoder().decode((await reader.read()).value);
		ac.abort();
		assert.match(text, /"id":"open"/, "the dialog pi still waits on is replayed");
		assert.doesNotMatch(text, /"id":"timed"/, "an expired dialog is not replayed by the event stream");
	} finally {
		await web.stop();
	}
});

test("the event streams one server holds open are bounded", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const web = await startWeb(dir, "#!/bin/sh\nsleep 8\n");
	try {
		const { url, token } = web;

		const events = await eventsAt(url, token);
		const open = () => new Promise<http.IncomingMessage>((resolve, reject) => {
			const req = http.get(events, (res) => resolve(res));
			req.on("error", reject);
		});
		const held: http.IncomingMessage[] = [];
		try {
			for (let i = 0; i < 16; i++) held.push(await open());
			const seventeenth = await open();
			held.push(seventeenth);
			assert.equal(seventeenth.statusCode, 429, "the 17th stream is refused");
		} finally {
			for (const res of held) res.destroy();
		}
	} finally {
		await web.stop();
	}
});

test("the previews held for open tabs are bounded, newest first", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const web = await startWeb(dir, "#!/bin/sh\nsleep 8\n");
	try {
		const { root, token } = web;

		const ids: string[] = [];
		for (let i = 0; i < 9; i++) {
			const made = await fetch(`${root}preview`, { method: "POST", headers: { "x-pi-web-token": token, "content-type": "application/json" }, body: JSON.stringify({ html: `<!doctype html><h1>${i}</h1>` }) });
			assert.equal(made.status, 200);
			ids.push(((await made.json()) as any).id);
		}
		assert.equal((await fetch(`${root}preview/${ids[0]}?key=${await keyFor(web.url, token, "preview", ids[0])}`)).status, 404, "the oldest preview is let go");
		assert.equal((await fetch(`${root}preview/${ids[7]}?key=${await keyFor(web.url, token, "preview", ids[7])}`)).status, 200, "the newest eight are kept");
	} finally {
		await web.stop();
	}
});

test("a file the session made can be looked at, and nothing else can", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const work = tmp("pi-loops-work-");
	fs.writeFileSync(path.join(work, "chart.png"), Buffer.from("89504e470d0a1a0a", "hex"));
	fs.writeFileSync(path.join(work, "report.html"), "<h1>hi</h1>");
	fs.writeFileSync(path.join(work, "secrets"), "no extension, not previewable");
	const answering = answeringPi({ cwd: work });
	const web = await startWeb(dir, answering);
	try {
		const { url, token } = web;
		await fetch(`${url}state?token=${token}`);
		const get = async (p: string) => fetch(`${url}file?path=${encodeURIComponent(p)}&key=${await keyFor(url, token, "file", p)}`);

		const png = await get("chart.png");
		assert.equal(png.status, 200, "a file it made");
		assert.equal(png.headers.get("content-type"), "image/png");

		const html = await get("report.html");
		assert.equal(html.status, 200);
		const csp = html.headers.get("content-security-policy") ?? "";
		assert.match(csp, /sandbox/);
		assert.match(csp, /default-src 'none'/, "a preview does not get to fetch");
		assert.equal(html.headers.get("x-content-type-options"), "nosniff");

		const home = os.homedir();
		const scratch = path.join(home, "_pi_loops_preview_probe.txt");
		fs.writeFileSync(scratch, "visible");
		try {
			assert.equal((await get(scratch)).status, 415, "text outside the project is not previewed");
			const shot = path.join(home, "_pi_loops_preview_probe.png");
			fs.writeFileSync(shot, Buffer.from("89504e470d0a1a0a", "hex"));
			try {
				assert.equal((await get(shot)).status, 200, "a picture in the home directory is");
				assert.equal((await get("~/_pi_loops_preview_probe.png")).status, 200, "by ~ as well");
			} finally {
				fs.rmSync(shot, { force: true });
			}
		} finally {
			fs.rmSync(scratch, { force: true });
		}
		const hidden = path.join(home, ".pi_loops_probe_hidden");
		const link = path.join(home, "_pi_loops_probe_link");
		fs.mkdirSync(hidden, { recursive: true });
		fs.writeFileSync(path.join(hidden, "creds.json"), '{"private_key":"secret"}');
		fs.rmSync(link, { force: true });
		fs.symlinkSync(hidden, link);
		try {
			assert.equal((await get("~/_pi_loops_probe_link/creds.json")).status, 403, "a symlink is not a way past the dot rule");
		} finally {
			fs.rmSync(link, { force: true });
			fs.rmSync(hidden, { recursive: true, force: true });
		}

		const key = path.join(home, "_pi_loops_probe_sa.json");
		fs.writeFileSync(key, '{"private_key":"secret"}');
		try {
			assert.equal((await get("~/_pi_loops_probe_sa.json")).status, 415, "json outside the project is not shown");
		} finally {
			fs.rmSync(key, { force: true });
		}

		assert.equal((await get("~/.ssh/id_rsa")).status, 403, "but nothing behind a dot");
		assert.equal((await get("~/.bashrc")).status, 403, "not even a harmless one");
		assert.equal((await get(path.join(dir, "loops", "ui.json"))).status, 403, "and not where the token lives");

		assert.equal((await get("../../etc/passwd")).status, 403, "not out of the directory");
		assert.equal((await get("/etc/passwd")).status, 403, "not by absolute path either");
		assert.equal((await get("secrets")).status, 415, "and not a kind of file this shows");
		assert.equal((await fetch(`${url}file?path=chart.png`)).status, 401, "and not without a key");
		assert.equal((await fetch(`${url}file?path=chart.png&token=${token}`)).status, 401, "which the token in the query is not");
	} finally {
		await web.stop();
	}
});

test("an @ mention is expanded from the session's directory, and one outside it is skipped", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const root = tmp("pi-loops-mention-");
	const work = path.join(root, "project");
	fs.mkdirSync(work);
	fs.writeFileSync(path.join(work, "probe.txt"), "hello from the project");
	fs.writeFileSync(path.join(root, "outside.txt"), "not yours to read");
	const current = writeSession(work, "01a0-mention", "the mention session", new Date());
	const log = path.join(dir, "sent.jsonl");
	const web = await startWeb(dir, sessionAwarePi(current, log, false, {}, ["pi-loops"]), { named: "s1" });
	try {
		const { url, token } = web;
		const post = async (p: string, b: unknown) => (await fetch(`${url}${p}`, { method: "POST", headers: { "x-pi-web-token": token, "content-type": "application/json" }, body: JSON.stringify(b) })).json();
		const sent = () =>
			fs
				.readFileSync(log, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((l) => JSON.parse(l));
		const lastPrompt = () => lastRow(dir)?.payload?.text ?? "";

		await fetch(`${url}state?token=${token}`);

		assert.equal(((await post("prompt", { text: "@probe.txt" })) as any).success, true);
		assert.equal(sent().some((m) => m.type === "prompt" && !String(m.message).startsWith("/pi-loops ring ")), false, "the text itself never goes over rpc");
		const inside = lastPrompt();
		assert.match(inside, /<file path="probe\.txt">/, `the mention became a file; got:\n${inside}`);
		assert.match(inside, /hello from the project/, "with the file's text in it");

		assert.equal(((await post("prompt", { text: "@../outside.txt" })) as any).success, true);
		const outside = lastPrompt();
		assert.equal(outside, "@../outside.txt", `a mention out of the project is not read; got:\n${outside}`);
		assert.doesNotMatch(outside, /not yours to read/, "and the file's text never enters the prompt");
	} finally {
		await web.stop();
	}
});

test("a session an extension switched to inside pi is followed: the page is told to reload", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const work = tmp("pi-loops-switch-");
	const current = writeSession(work, "01a0-before", "the session before", new Date());
	const forked = writeSession(work, "01a0-forked", "the forked run", new Date());
	const log = path.join(dir, "sent.jsonl");
	const web = await startWeb(dir, sessionAwarePi(current, log, false, {}, ["switch-to"]), { named: "s1" });
	try {
		const { url, token } = web;
		const state = async () => (await (await fetch(`${url}state?token=${token}`)).json()) as any;

		const before = await state();
		assert.equal(before.sessionFile, current);
		await fetch(`${url}prompt`, { method: "POST", headers: { "x-pi-web-token": token, "content-type": "application/json" }, body: JSON.stringify({ text: `/switch-to ${forked}` }) });
		const after = await state();
		assert.equal(after.sessionFile, forked);
		assert.notEqual(after.epoch, before.epoch, "a new session is a new epoch, which is what makes the page reload");
		assert.equal((await state()).epoch, after.epoch, "and only once: the next poll sees the same session");
	} finally {
		await web.stop();
	}
});

function answeringPi(o: { cwd?: string; onState?: unknown }): string {
	const state = o.cwd === undefined ? "{ messages: [] }" : `{ cwd: ${JSON.stringify(o.cwd)} }`;
	return rpcPi({ answer: `m.type === "get_state" ? ${state} : { messages: [] }`, after: o.onState === undefined ? [] : [`if (m.type === "get_state") process.stdout.write(${JSON.stringify(JSON.stringify(o.onState) + "\n")});`] });
}

function sessionAwarePi(sessionFile: string, log: string, streaming = false, session: { entries?: unknown[]; leafId?: string } = {}, commands: string[] | { file: string } = [], pidFile?: string, refuse?: string): string {
	const head = [
		'const fs = require("node:fs");',
		...(pidFile ? [`fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`] : []),
		`const commands = ${JSON.stringify(commands)};`,
		'const commandList = () => (Array.isArray(commands) ? commands : JSON.parse(fs.readFileSync(commands.file, "utf8")));',
		`let file = ${JSON.stringify(sessionFile)};`,
		'let model = { provider: "p", id: "m" };',
		`const session = ${JSON.stringify(session)};`,
	];
	const each = [
		`fs.appendFileSync(${JSON.stringify(log)}, line + "\\n");`,
		'if (m.type === "switch_session") file = m.sessionPath;',
		'if (m.type === "prompt" && m.message.startsWith("/switch-to ")) file = m.message.slice("/switch-to ".length);',
		'if (m.type === "set_model") model = { provider: m.provider, id: m.modelId };',
		...(refuse === undefined ? [] : [`if (m.type === "prompt" && m.message.startsWith("/pi-loops ring ")) process.stdout.write(JSON.stringify({ type: "extension_error", extensionPath: "<runtime>", event: "send_user_message", error: ${JSON.stringify(refuse)} }) + "\\n");`]),
	];
	const answer = [
		`m.type === "get_state" ? { cwd: ${JSON.stringify(path.dirname(sessionFile))}, sessionId: "s1", sessionFile: file, isStreaming: ${streaming}, model }`,
		': m.type === "get_commands" ? { commands: commandList().map((name) => ({ name, description: name + " does something", source: "extension" })) }',
		': m.type === "switch_session" ? { cancelled: false }',
		': m.type === "get_entries" ? { entries: session.entries ?? [], leafId: session.leafId }',
		": { messages: [] }",
	].join(" ");
	return rpcPi({ head, answer: `(${answer})`, each });
}

function chattyPi(dir: string, lines: unknown[]): string {
	return rpcPi({ head: [`for (const ev of ${JSON.stringify(lines)}) process.stdout.write(JSON.stringify(ev) + "\\n");`], answer: `{ cwd: ${JSON.stringify(dir)} }` });
}

function rowsOf(dir: string): Row[] {
	return new RequestStore(path.join(dir, "loops")).list("s1");
}
const lastRow = (dir: string) => rowsOf(dir).at(-1);

function writeSession(dir: string, id: string, first: string, when: Date): string {
	const file = path.join(dir, `${when.toISOString().replace(/[:.]/g, "-")}_${id}.jsonl`);
	const stamp = when.toISOString();
	fs.writeFileSync(
		file,
		[
			JSON.stringify({ type: "session", version: 3, id, timestamp: stamp, cwd: dir }),
			JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: stamp, message: { role: "user", content: [{ type: "text", text: first }] } }),
			JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: stamp, message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }),
		].join("\n") + "\n",
	);
	fs.utimesSync(file, when, when);
	return file;
}

test("a new session is a path pi has not written yet, and going back is one it has", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const sessions = tmp("pi-loops-sessions-");
	const older = writeSession(sessions, "01a0-older", "the older conversation", new Date(Date.now() - 60_000));
	const current = writeSession(sessions, "01a0-current", "the one open now", new Date());
	const log = path.join(dir, "sent.jsonl");
	const web = await startWeb(dir, sessionAwarePi(current, log), { named: "s1" });
	try {
		const { url, token } = web;
		const get = async (p: string) => (await fetch(`${url}${p}?token=${token}`)).json();
		const post = async (p: string, b: unknown) => (await fetch(`${url}${p}`, { method: "POST", headers: { "x-pi-web-token": token, "content-type": "application/json" }, body: JSON.stringify(b) })).json();
		const sent = () =>
			fs
				.readFileSync(log, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((l) => JSON.parse(l));

		const list = (await get("sessions")) as any;
		assert.deepEqual(
			list.sessions.map((s: any) => [path.basename(s.file), s.current]),
			[
				[path.basename(current), true],
				[path.basename(older), false],
			],
			"newest first, with the open one marked",
		);
		assert.equal(list.sessions[1].first, "the older conversation", "a session is recognised by what was said in it");
		assert.equal(list.sessions[1].messages, 2);

		const before = (await get("state")) as any;
		const startedNew = (await post("session/new", {})) as any;
		assert.equal(startedNew.success, true, `starting one worked; got ${JSON.stringify(startedNew)}`);
		assert.equal(startedNew.sessionId, "s1", "the answer names the conversation pi is in now, which the page moves to before it reloads");
		const asked = sent().filter((m) => m.type === "switch_session");
		assert.equal(asked.length, 1);
		assert.equal(path.dirname(asked[0].sessionPath), sessions, "a new session goes where pi keeps this project's");
		assert.match(path.basename(asked[0].sessionPath), /^[\d-]+T[\d-]+Z_[0-9a-f-]{36}\.jsonl$/, "named the way pi names them");
		assert.equal(fs.existsSync(asked[0].sessionPath), false, "and is a path, not a file: pi writes it at the first message");

		const after = (await get("state")) as any;
		assert.notEqual(after.epoch, before.epoch, "the event epoch turns over");

		assert.equal(((await post("session/switch", { file: older })) as any).success, true);
		assert.equal(sent().filter((m) => m.type === "switch_session").pop().sessionPath, older);
		const outside = (await post("session/switch", { file: "/etc/passwd" })) as any;
		assert.equal(outside.success, false, "and nothing else is");
		assert.match(outside.error, /no session of this project/);
	} finally {
		await web.stop();
	}
});

test("the run button sends pi the job's run command, and refuses an id it cannot use", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const sessions = tmp("pi-loops-sessions-");
	const current = writeSession(sessions, "01a0-current", "the one open now", new Date());
	const log = path.join(dir, "sent.jsonl");
	const web = await startWeb(dir, sessionAwarePi(current, log), { named: "s1" });
	try {
		const { url, token } = web;
		const post = async (p: string, b: unknown) => {
			const res = await fetch(`${url}${p}`, { method: "POST", headers: { "x-pi-web-token": token, "content-type": "application/json" }, body: JSON.stringify(b) });
			return { status: res.status, body: (await res.json()) as any };
		};
		const prompts = () =>
			fs
				.readFileSync(log, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((l) => JSON.parse(l))
				.filter((m) => m.type === "prompt")
				.map((m) => m.message);

		const ran = await post("trigger/immediate", { id: "cron-abc123" });
		assert.equal(ran.body.success, true, `a job id runs; got ${JSON.stringify(ran.body)}`);
		assert.deepEqual(prompts(), ["/cron run cron-abc123"]);

		const bad = await post("trigger/immediate", { id: "a b" });
		assert.deepEqual([bad.status, bad.body], [400, { success: false, error: "bad id" }]);
		assert.deepEqual(prompts(), ["/cron run cron-abc123"], "a refused id reaches pi as nothing");

		await post("trigger/immediate", { id: "dyn-00000000000000000000000000000000" });
		assert.deepEqual(prompts().pop(), "/triggers run dyn-00000000000000000000000000000000");

		await post("abort", {});
		assert.ok(
			fs.readFileSync(log, "utf8").split("\n").filter(Boolean).some((l) => JSON.parse(l).type === "abort"),
			"the stop button's route reaches pi as an abort",
		);
	} finally {
		await web.stop();
	}
});

test("the sessions list counts a long multi-byte session as truncated", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const sessions = tmp("pi-loops-sessions-");
	const current = writeSession(sessions, "01a0-current", "the one open now", new Date());
	const wide = path.join(sessions, "01a0-wide.jsonl");
	const lines = [JSON.stringify({ type: "session", version: 3, id: "01a0-wide", timestamp: new Date(0).toISOString(), cwd: sessions })];
	for (let i = 0; i < 3000; i++) lines.push(JSON.stringify({ type: "message", id: `m${i}`, message: { role: "user", content: "漢".repeat(30) } }));
	fs.writeFileSync(wide, lines.join("\n") + "\n");
	assert.ok(fs.statSync(wide).size > 64 * 1024, "the file is past the window in bytes");
	const web = await startWeb(dir, sessionAwarePi(current, path.join(dir, "sent.jsonl")), { named: "s1" });
	try {
		const { url, token } = web;
		const list = (await (await fetch(`${url}sessions?token=${token}`)).json()) as any;
		const entry = list.sessions.find((s: any) => path.basename(s.file) === "01a0-wide.jsonl");
		assert.ok(entry, `the long session is listed; got ${JSON.stringify(list.sessions)}`);
		assert.equal(entry.truncated, true, "the window is bytes, so a CJK session past it is a floor");
	} finally {
		await web.stop();
	}
});

test("a session is not swapped out from under a turn that is running", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const sessions = tmp("pi-loops-sessions-");
	const current = writeSession(sessions, "01a0-busy", "mid turn", new Date());
	const web = await startWeb(dir, sessionAwarePi(current, path.join(dir, "sent.jsonl"), true), { named: "s1" });
	try {
		const { url, token } = web;
		const answer = await (await fetch(`${url}session/new`, { method: "POST", headers: { "x-pi-web-token": token, "content-type": "application/json" }, body: "{}" })).json();
		assert.equal(answer.success, false);
		assert.match(answer.error, /a turn is running/);
	} finally {
		await web.stop();
	}
});

test("a command typed while a turn is running reaches pi as one it can run", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const log = path.join(dir, "sent.jsonl");
	const web = await startWeb(dir, sessionAwarePi(path.join(dir, "s.jsonl"), log, true, {}, ["inbox", "pi-loops"]), { named: "s1" });
	try {
		const { url, token } = web;

		const completes = async () => (((await (await fetch(`${url}complete`, { method: "POST", headers: { "x-pi-web-token": token, "content-type": "application/json" }, body: JSON.stringify({ text: "/in" }) })).json()) as any).items ?? []) as any[];
		for (let i = 0; i < 60 && !(await completes()).some((c) => c.value === "/inbox"); i++) await new Promise((r) => setTimeout(r, 100));
		assert.ok((await completes()).some((c) => c.value === "/inbox"), "the front end knows /inbox, so it is sent rather than refused as a name it does not have");
		const above = (((await (await fetch(`${url}complete`, { method: "POST", headers: { "x-pi-web-token": token, "content-type": "application/json" }, body: JSON.stringify({ text: "@../" }) })).json()) as any).items ?? []) as any[];
		assert.deepEqual(above, [], "nothing above the session's directory is listed");

		const send = async (body: unknown) => (await (await fetch(`${url}prompt`, { method: "POST", headers: { "x-pi-web-token": token, "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as any;
		assert.equal((await send({ text: "/inbox", mode: "follow_up" })).success, true, "a command sent while a turn is running is accepted");
		assert.equal((await send({ text: "/inbox" })).success, true, "so is one the page sent believing pi was idle");
		const carryOn = await send({ text: "carry on", mode: "follow_up" });
		assert.equal(carryOn.success, true, "ordinary text still goes through");

		const sentNow = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
		assert.ok(await until(() => sentNow().some((m) => m.type === "prompt" && String(m.message).startsWith("/pi-loops ring ")), 5000), "the ring reached pi");
		const sent = sentNow();
		const prompts = sent.filter((m) => m.type === "prompt" && m.message === "/inbox");
		assert.equal(prompts.length, 2, "both reached pi as prompts");
		assert.deepEqual(prompts.map((m) => m.streamingBehavior), ["followUp", "followUp"], "each asking pi to queue it if a turn is still running");
		assert.equal(sent.some((m) => m.type === "follow_up" || m.type === "steer"), false, "never as a command that refuses an extension command");
		assert.equal(sent.some((m) => m.message === "carry on"), false, "the text itself is not an rpc prompt");
		const row = lastRow(dir);
		assert.equal(row?.payload?.text, "carry on");
		assert.deepEqual([row?.source, row?.mode, row?.wake, row?.id], ["person", "attended", "turn", carryOn.queued]);
		const ring = sent.find((m) => m.type === "prompt" && String(m.message).startsWith("/pi-loops ring "));
		assert.equal(ring?.message, `/pi-loops ring ${row.id} ${requestFingerprint(row)}`, "rung for, with the proof of who wrote it");
	} finally {
		await web.stop();
	}
});

test("the compact button can steer what the summary keeps", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const log = path.join(dir, "sent.jsonl");
	const web = await startWeb(dir, sessionAwarePi(path.join(dir, "s.jsonl"), log), { named: "s1" });
	try {
		const { url, token } = web;
		await fetch(`${url}compact`, { method: "POST", headers: { "x-pi-web-token": token, "content-type": "application/json" }, body: JSON.stringify({ instructions: "keep the API shapes" }) });
		await fetch(`${url}compact`, { method: "POST", headers: { "x-pi-web-token": token, "content-type": "application/json" }, body: "{}" });
		const compactions = fs
			.readFileSync(log, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l))
			.filter((m) => m.type === "compact");
		assert.equal(compactions[0].customInstructions, "keep the API shapes", "what to keep reaches pi");
		assert.equal("customInstructions" in compactions[1], false, "and plain compaction stays plain");
	} finally {
		await web.stop();
	}
});

test("the panel and /cron agree about what this project is", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const real = tmp("pi-loops-real-");
	const project = path.join(real, "project");
	fs.mkdirSync(project, { recursive: true });
	const link = path.join(dir, "via-a-link");
	fs.symlinkSync(project, link);

	const loops = path.join(dir, "loops");
	fs.mkdirSync(loops, { recursive: true });
	const job = (id: string, cwd: string, skippedOverlap = 0) => ({
		id, schedule: { kind: "every", ms: 60_000 }, stateful: true, prompt: "p", cwd,
		enabled: true, catchUp: true, createdAt: new Date().toISOString(), runCount: 0, skippedOverlap,
	});
	fs.writeFileSync(
		path.join(loops, "jobs.json"),
		JSON.stringify({ version: 2, jobs: [job("cron-linked", project, 3), job("cron-worktree-gone", path.join(link, "worktrees", "issue-42")), job("cron-home", os.homedir()), job("cron-elsewhere", path.join(real, "another"))] }),
	);
	convertStores(loops);
	fs.writeFileSync(
		path.join(loops, "triggers.json"),
		JSON.stringify({ version: 1, rules: [{ id: "dyn-elsewhere", condition: "c", action: "a", enabled: true, cwd: path.join(real, "another") }] }),
	);

	const answering = answeringPi({ cwd: link });
	const web = await startWeb(dir, answering);
	try {
		const { url, token } = web;
		const state = (await (await fetch(`${url}state?token=${token}`)).json()) as any;
		const listed = state.automation.jobs.map((j: any) => j.id);

		assert.deepEqual(listed, ["cron-linked", "cron-worktree-gone"], `the linked project's jobs are this project's; got ${JSON.stringify(listed)}`);
		assert.equal(state.automation.jobs.find((j: any) => j.id === "cron-linked")?.collapsed, 3, "the panel is handed the skipped-overlap count the terminal prints");
		assert.deepEqual(state.automation.elsewhere, { jobs: 2, rules: 1 }, "and what it cannot show is counted, jobs and rules apart");
	} finally {
		await web.stop();
	}
});

test("with nothing running loops, the panel promises no next run, says paused, and still shows the last check", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const project = tmp("pi-loops-proj-");
	const loops = path.join(dir, "loops");
	fs.mkdirSync(loops, { recursive: true });
	fs.writeFileSync(path.join(loops, "jobs.json"), JSON.stringify({ version: 2, jobs: [{ id: "cron-a", name: "nightly", schedule: { kind: "every", ms: 3600_000 }, stateful: true, prompt: "p", cwd: project, enabled: true, catchUp: true, createdAt: new Date().toISOString(), runCount: 1, skippedOverlap: 0 }] }));
	const finished = new Date().toISOString();
	fs.writeFileSync(path.join(loops, "runs.jsonl"), JSON.stringify({ runId: "run-1", jobId: "cron-a", jobName: "nightly", stateful: true, cwd: project, pid: 1, startedAt: finished, finishedAt: finished, ok: true, findings: 2, droppedFindings: 0, stateUpdated: true }) + "\n");
	fs.writeFileSync(path.join(loops, "triggers-audit.jsonl"), [
		{ ts: "2026-10-30T10:00:00.000+00:00", cwd: project, type: "trigger_result", traceId: "t1", state: "completed", sourceLabel: "local:dynamic", eventLabel: "periodic" },
		{ ts: "2026-10-30T10:05:00.000+00:00", cwd: project, type: "trigger_result", traceId: "run-1", state: "completed", sourceLabel: "Cron", eventLabel: "cron-a" },
	].map((r) => JSON.stringify(r)).join("\n") + "\n");
	const web = await startWeb(dir, chattyPi(project, []));
	try {
		const { url, token } = web;
		const a = ((await (await fetch(`${url}state?token=${token}`)).json()) as any).automation;
		const job = a.jobs.find((j: any) => j.id === "cron-a");
		assert.equal(job?.next, undefined, `no next run while nothing runs it; got ${JSON.stringify(job)}`);
		assert.match(job.asleep ?? "", /^paused: pi-loops is not running/);
		assert.equal(a.paused, "pi-loops is not running");
		assert.equal(a.lastRun, undefined, "the activity strip is the one place for runs");
		assert.deepEqual(a.lastCheck, { state: "completed", at: "2026-10-30T10:00:00.000+00:00" }, "rule checks run in the background: the panel reads the last one from the audit");
	} finally {
		await web.stop();
	}
});

test("this chat's own plain job runs in the window, so the panel does not call it paused", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const work = tmp("pi-loops-proj-");
	const loops = path.join(dir, "loops");
	fs.mkdirSync(loops, { recursive: true });
	const current = writeSession(work, "01a0-own", "the session", new Date());
	fs.writeFileSync(path.join(loops, "jobs.json"), JSON.stringify({ version: 2, jobs: [{ id: "cron-p", schedule: { kind: "every", ms: 3600_000 }, stateful: false, prompt: "p", cwd: work, sessionId: "s1", enabled: true, catchUp: false, createdAt: new Date().toISOString(), runCount: 0, skippedOverlap: 0 }] }));
	const log = path.join(dir, "sent.jsonl");
	const web = await startWeb(dir, sessionAwarePi(current, log), { named: "s1" });
	try {
		const { url, token } = web;
		const a = ((await (await fetch(`${url}state?token=${token}`)).json()) as any).automation;
		assert.equal(a.paused, undefined, "nothing here waits for the background process");
		assert.equal(a.jobs[0].asleep, undefined, "and the job is this chat's own");
	} finally {
		await web.stop();
	}
});

test("the panel shows each job's next run from the job itself, with no file between", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const project = tmp("pi-loops-proj-");
	const loops = path.join(dir, "loops");
	fs.mkdirSync(loops, { recursive: true });
	const createdAt = stamp(Date.now() - 86_400_000);
	const job = (id: string, schedule: unknown, enabled = true, extra = {}) => ({
		id, schedule, stateful: true, prompt: "p", cwd: project, enabled, catchUp: true, createdAt, runCount: 0, skippedOverlap: 0, ...extra,
	});
	const fired = Math.floor((Date.now() - 600_000) / 1000) * 1000;
	fs.writeFileSync(path.join(loops, "jobs.json"), JSON.stringify({ version: 2, jobs: [
		job("cron-soon", { kind: "cron", expr: "0 9 * * *" }),
		job("every-fired", { kind: "every", ms: 3_600_000 }, true, { lastFiredAt: stamp(fired) }),
		job("cron-off", { kind: "cron", expr: "0 9 * * *" }, false),
		job("every-bad", { kind: "every", ms: 5 }),
	] }));
	convertedAndOn(loops);
	convertStores(loops);
	fs.writeFileSync(path.join(loops, "host-service.json"), JSON.stringify({ v: 1, pid: process.pid, startedAt: new Date().toISOString() }));

	const answering = answeringPi({ cwd: project });
	const web = await startWeb(dir, answering);
	try {
		const { url, token } = web;
		const response = await fetch(`${url}state?token=${token}`);
		assert.equal(response.status, 200);
		const state = (await response.json()) as any;
		assert.equal(state.automation.jobs.length, 4, "an unusable schedule does not fail the state request");
		const byId = Object.fromEntries(state.automation.jobs.map((j: any) => [j.id, j]));
		const soon = byId["cron-soon"].next;
		assert.equal(typeof soon, "string");
		assert.ok(Date.parse(soon) > Date.now());
		assert.equal(new Date(soon).getHours(), 9);
		assert.equal(new Date(soon).getMinutes(), 0);
		assert.equal(byId["every-fired"].next, stamp(fired + 3_600_000));
		assert.equal(byId["cron-off"].next, undefined);
		assert.equal(byId["every-bad"].next, undefined);
	} finally {
		await web.stop();
	}
});

test("a key in a job's prompt does not reach the page", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const project = tmp("pi-loops-proj-");
	const loops = path.join(dir, "loops");
	fs.mkdirSync(loops, { recursive: true });
	const key = "sk-" + "A".repeat(24);
	const err = "ghp_" + "B".repeat(36);
	const others = ["sk_live_" + "C".repeat(24), "DEPLOY_TOKEN=" + "D".repeat(12), "https://bob:" + "E".repeat(10) + "@example.com"];
	const prompt = "a prompt longer than ninety characters, carrying " + key + " " + others.join(" ") + " and a tail a slice would have dropped";
	fs.writeFileSync(path.join(loops, "jobs.json"), JSON.stringify({ version: 2, jobs: [
		{ id: "cron-secret", name: "secret", schedule: { kind: "every", ms: 60000 }, stateful: true, prompt, cwd: project, enabled: true, catchUp: true, createdAt: new Date().toISOString(), runCount: 0, lastError: err },
	] }));
	convertStores(loops);
	fs.writeFileSync(path.join(loops, "triggers.json"), JSON.stringify({ rules: [{ id: "rule-secret", condition: "the deploy with " + others[0] + " fails", action: "page me with DEPLOY_TOKEN=" + "F".repeat(12), cwd: project, enabled: true, createdAt: new Date().toISOString() }] }));
	const goal = { condition: "until " + others[2] + " answers", status: "pursuing", iterations: 1, lastReason: "it said " + key, updatedAt: new Date().toISOString() };

	const answering = answeringPi({ cwd: project, onState: { type: "entry_appended", entry: { type: "custom", customType: "goal_state", data: goal } } });
	const web = await startWeb(dir, answering);
	try {
		const { url, token } = web;
		let state: any;
		for (const until = Date.now() + 10_000; ; await new Promise((r) => setTimeout(r, 50))) {
			state = (await (await fetch(`${url}state?token=${token}`)).json()) as any;
			if (state.goal || Date.now() > until) break;
		}
		const job = state.automation.jobs.find((j: any) => j.id === "cron-secret");

		assert.ok(job, "the job reached /state");
		assert.equal(job.prompt.includes(key), false, "the key in the prompt is masked");
		for (const c of "CDE") assert.equal(job.prompt.includes(c.repeat(10)), false, `and so is the ${c}… secret`);
		assert.equal(job.lastError.includes(err), false, "and so is the one in the error");
		assert.match(job.prompt, /tail a slice would have dropped/, "and the prompt is whole, not cut at ninety");
		const rule = state.automation.rules.find((r: any) => r.id === "rule-secret");
		assert.ok(rule, "the rule reached /state");
		for (const c of "CF") assert.equal(JSON.stringify(rule).includes(c.repeat(10)), false, `the rule's ${c}… secret is masked`);
		assert.match(rule.condition, /the deploy with \[REDACTED:stripe_key\] fails/, "and the rule still reads");
		assert.ok(state.goal, "the goal reached /state");
		assert.equal(JSON.stringify(state.goal).includes("E".repeat(10)) || JSON.stringify(state.goal).includes(key), false, "the goal's condition and reason are masked");
		assert.equal(state.goal.status, "pursuing");
	} finally {
		await web.stop();
	}
});

test("the escape hatch cannot be used to skip a route's own guards", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const log = path.join(dir, "sent.jsonl");
	const web = await startWeb(dir, sessionAwarePi(path.join(dir, "s.jsonl"), log), { named: "s1" });
	try {
		const { url, token } = web;
		const rpc = async (body: unknown) => (await (await fetch(`${url}rpc`, { method: "POST", headers: { "x-pi-web-token": token, "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as any;

		for (const type of ["switch_session", "extension_ui_response", "prompt", "steer", "follow_up", "compact", "fork", "abort", "cycle_model", "cycle_thinking_level"]) {
			const answer = await rpc({ type, sessionPath: "/etc/passwd" });
			assert.equal(answer.success, false, `${type} is refused`);
			assert.equal(answer.error, `${type} has a route of its own`);
		}
		for (const type of ["new_session", "clone"]) {
			const answer = await rpc({ type });
			assert.equal(answer.success, false, `${type} is refused`);
			assert.match(answer.error, /would replace the session the attached browsers are watching/);
		}
		const sent = (fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "").split("\n").filter(Boolean).map((l) => JSON.parse(l));
		assert.equal(sent.some((m) => m.type === "switch_session"), false, "pi never saw the one that would have swapped the session");
		assert.equal(sent.some((m) => m.type === "new_session" || m.type === "clone"), false, "nor the two that would have replaced it");

		assert.equal((await rpc({ type: "get_state" })).success, true, "a command this front end has no button for is still reachable");
	} finally {
		await web.stop();
	}
});

test("a signed-in browser reloading a stale pairing code does not spend a guess", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const web = await startWeb(dir, "#!/bin/sh\nsleep 9\n");
	try {
		const { url, root, token } = web;
		const code = (await (await fetch(`${root}pair`, { method: "POST", headers: { "x-pi-web-token": token, "content-type": "application/json" } })).json()).code as string;
		const wrong = code === "000000" ? "111111" : "000000";

		for (let i = 0; i < 25; i++) {
			const r = await fetch(`${url}?token=${token}&pair=${wrong}`);
			assert.equal(r.status, 200, "the token is what lets it in, and it still does");
		}
		assert.equal((await fetch(`${url}?pair=${code}`)).status, 200, "the pairing budget was never touched");
	} finally {
		await web.stop();
	}
});

test("a jobs.json the store cannot read lists no jobs on the page and says why in the log, once", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const loops = path.join(dir, "loops");
	fs.mkdirSync(loops, { recursive: true });
	fs.writeFileSync(path.join(loops, "jobs.json"), "");
	const project = tmp("pi-loops-proj-");
	const answering = answeringPi({ cwd: project });
	const web = await startWeb(dir, answering);
	try {
		for (let i = 0; i < 3; i++) {
			const state = (await (await fetch(`${web.url}state?token=${web.token}`)).json()) as any;
			assert.deepEqual(state.automation.jobs, [], "no jobs are listed");
		}
		const said = web.logs.filter((l) => /^pi-loops web: jobs: /.test(l));
		assert.equal(said.length, 1, `the reason once, not once per poll: ${JSON.stringify(said)}`);
		fs.writeFileSync(path.join(loops, "jobs.json"), JSON.stringify({ version: 4, jobs: [{ id: "cron-newer", name: "newer", schedule: { kind: "every", ms: 60000 }, prompt: "p", cwd: project, enabled: true, stateful: true, createdAt: new Date().toISOString() }] }));
		fs.writeFileSync(path.join(loops, "triggers.json"), "{ torn");
		const state = (await (await fetch(`${web.url}state?token=${web.token}`)).json()) as any;
		assert.deepEqual(state.automation.jobs, [], "a newer version's jobs are not listed");
		assert.deepEqual(state.automation.rules, [], "nor a damaged file's rules");
		assert.match(web.logs.join("\n"), /pi-loops web: jobs: .*version 4 was written by a newer pi-loops/);
		assert.match(web.logs.join("\n"), /pi-loops web: rules: /);
	} finally {
		await web.stop();
	}
});

test("a credential in pi's dying words does not reach the page", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const key = `sk-${"a".repeat(32)}`;
	const dying = `#!/bin/sh\n${WAIT_FOR_EXIT}\necho 'auth failed for ${key} (Bearer ${"b".repeat(24)})' >&2\nexit 1\n`;
	const own: string[] = [];
	const write = process.stderr.write.bind(process.stderr);
	process.stderr.write = ((chunk: string | Uint8Array, ...rest: any[]) => {
		own.push(String(chunk));
		return write(chunk, ...rest);
	}) as typeof process.stderr.write;
	const web = await startWeb(dir, dying);
	try {
		const { url, token } = web;

		const events = await eventsUntilExit(await eventsAt(url, token), () => web.child.writeToPi("exit\n"));

		assert.match(events, /pi_exit/, `the page is told pi went; got:\n${events.slice(-400)}`);
		assert.match(events, /auth failed/, "and told why, which is the point of the event");
		assert.doesNotMatch(events, /sk-aaaa/, "without the key it was refused with");
		assert.match(events, /\[REDACTED:openai_anthropic_key\]/, "masked rather than dropped, so the line still reads");
		assert.doesNotMatch(own.join(""), /sk-aaaa/, "the key is not written to this process's own stderr");
		assert.match(own.join(""), /auth failed for \[REDACTED:openai_anthropic_key\]/, "the masked line still says what went wrong");
	} finally {
		process.stderr.write = write;
		await web.stop();
	}
});

test("pi's dying words are cut by characters, and the cut says how much it dropped", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const line = `${"z".repeat(1000)}🚀${"y".repeat(3999)}`;
	const web = await startWeb(dir, `#!/bin/sh\n${WAIT_FOR_EXIT}\nprintf '%s\\n' '${line}' >&2\nexit 1\n`);
	try {
		const { url, token } = web;

		const raw = await eventsUntilExit(await eventsAt(url, token), () => web.child.writeToPi("exit\n"));
		const exitLine = raw
			.split("\n")
			.filter((l) => l.startsWith("data: ") && l.includes('"pi_exit"'))
			.pop();
		assert.ok(exitLine, `the page is told pi went; got:\n${raw.slice(-300)}`);
		const exit = JSON.parse(exitLine.slice(6));
		assert.ok(exit.stderr, "the event carries the tail");
		assert.match(exit.stderr, /chars dropped/, "the served tail says what it dropped, since the page's cap cannot");
		assert.doesNotMatch(exit.stderr, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/, "and no cut lands on half a character");
		assert.ok(exit.stderr.length <= 4000, `still within what the page caps at, got ${exit.stderr.length}`);
	} finally {
		await web.stop();
	}
});

test("pi's dying words past the kept tail count everything dropped, and the kept tail is cut by characters", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const web = await startWeb(dir, `#!/bin/sh\n${WAIT_FOR_EXIT}\nprintf '%s\\n' '${"🚀".repeat(9000)}' >&2\nexit 1\n`);
	try {
		const { url, token } = web;
		const raw = await eventsUntilExit(await eventsAt(url, token), () => web.child.writeToPi("exit\n"));
		const exitLine = raw
			.split("\n")
			.filter((l) => l.startsWith("data: ") && l.includes('"pi_exit"'))
			.pop();
		assert.ok(exitLine, `the page is told pi went; got:\n${raw.slice(-300)}`);
		const exit = JSON.parse(exitLine.slice(6));
		assert.match(exit.stderr, /^… \(5040 chars dropped\)\n/, "the count is of everything pi wrote, not of the kept tail");
		assert.doesNotMatch(exit.stderr, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/, "and no cut lands on half a character");
	} finally {
		await web.stop();
	}
});

test("a key that lands across the cut is masked, not halved", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const key = `sk-${"a".repeat(32)}`;
	const line = `${"p".repeat(1000)}${key}${"q".repeat(3980)}`;
	const web = await startWeb(dir, `#!/bin/sh\n${WAIT_FOR_EXIT}\necho '${line}' >&2\nexit 1\n`);
	try {
		const { url, token } = web;

		const events = await eventsUntilExit(await eventsAt(url, token), () => web.child.writeToPi("exit\n"));

		assert.match(events, /pi_exit/, `the page is told pi went; got:\n${events.slice(-200)}`);
		assert.doesNotMatch(events, /a{20}/, "no part of the key leaves this process");
		assert.match(events, /\[REDACTED:openai_anthropic_key\]/, "it was masked where it was");
	} finally {
		await web.stop();
	}
});

test("the routes that only read are only read from", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const web = await startWeb(dir, sessionAwarePi(path.join(dir, "s.jsonl"), path.join(dir, "sent.jsonl")), { named: "s1" });
	try {
		const { url, token } = web;

		for (const route of ["state", "history", "stats"]) {
			assert.equal((await fetch(`${url}${route}?token=${token}`)).status, 200, `${route} reads`);
			const posted = await fetch(`${url}${route}`, { method: "POST", headers: { "x-pi-web-token": token, "content-type": "application/json" }, body: "{}" });
			assert.equal(posted.status, 404, `${route} is not a route you post to`);
		}
	} finally {
		await web.stop();
	}
});

test("going back to an earlier session puts it back on the model it was last using", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const sessions = tmp("pi-loops-sessions-");
	const older = writeSession(sessions, "01a0-older", "the older conversation", new Date(Date.now() - 60_000));
	const current = writeSession(sessions, "01a0-current", "the one open now", new Date());
	const log = path.join(dir, "sent.jsonl");
	const session = {
		leafId: "e3",
		entries: [
			{ type: "message", id: "e1", parentId: null, message: { role: "user", content: [{ type: "text", text: "hello" }] } },
			{ type: "model_change", id: "e2", parentId: "e1", provider: "q", modelId: "n" },
			{ type: "message", id: "e3", parentId: "e2", message: { role: "assistant", provider: "q", model: "n", content: [{ type: "text", text: "ok" }] } },
			{ type: "model_change", id: "z1", parentId: "e1", provider: "abandoned", modelId: "x" },
		],
	};
	const web = await startWeb(dir, sessionAwarePi(current, log, false, session), { named: "s1" });
	try {
		const { url, token } = web;
		const post = async (p: string, b: unknown) => (await fetch(`${url}${p}`, { method: "POST", headers: { "x-pi-web-token": token, "content-type": "application/json" }, body: JSON.stringify(b) })).json();
		const sent = () =>
			fs
				.readFileSync(log, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((l) => JSON.parse(l));

		await fetch(`${url}sessions?token=${token}`);
		const back = (await post("session/switch", { file: older })) as any;
		assert.equal(back.success, true, `the resume worked; got ${JSON.stringify(back)}`);

		const models = sent().filter((c) => c.type === "set_model");
		assert.deepEqual(
			models.map((c) => `${c.provider}/${c.modelId}`),
			["q/n"],
			`the session's own model was re-applied, once; got ${JSON.stringify(models)}`,
		);
		const order = sent().map((c) => c.type);
		assert.ok(order.indexOf("set_model") > order.indexOf("switch_session"), "after the swap, not before it");

		await post("session/new", {});
		assert.equal(sent().filter((c) => c.type === "set_model").length, 1, "a new session is left alone");
	} finally {
		await web.stop();
	}
});


const sentTo = (log: string) => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const ringsIn = (log: string) => sentTo(log).filter((m) => m.type === "prompt" && String(m.message).startsWith("/pi-loops ring")).map((m) => String(m.message));
function ageRow(dir: string, id: string, ms: number): void {
	const file = new RequestStore(path.join(dir, "loops")).file("s1");
	const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
	for (const row of lines) if (row.id === id) row.created_at = new Date(Date.now() - ms).toISOString();
	fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
}
const PAST_UNTAKEN_MS = 16_000;

test("without pi-loops in the page's pi, chat goes over rpc as before, and no row is written", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const log = path.join(dir, "sent.jsonl");
	const web = await startWeb(dir, sessionAwarePi(path.join(dir, "s.jsonl"), log, false), { named: "s1" });
	try {
		const answer = await web.post("prompt", { text: "please fix the build" });
		assert.deepEqual([answer.success, answer.queued], [true, undefined], "sent, not queued");
		assert.deepEqual(sentTo(log).filter((m) => m.type === "prompt").map((m) => m.message), ["please fix the build"], "the text itself reaches pi, and no ring does");
		assert.deepEqual(rowsOf(dir), [], "nothing waits in a file nobody drains");
		assert.deepEqual((await web.state()).requests, [], "the queue the page shows is pi's own");
		assert.equal((await web.post("queue/cancel", { id: "p1" })).error, "pi-loops is not loaded in this session");
		assert.equal((await web.post("queue/send", {})).error, "pi-loops is not loaded in this session");
	} finally {
		await web.stop();
	}
});

test("clear cancels every row the badge counts, pi-loops' included, and empties pi's own queue", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const loops = path.join(dir, "loops");
	const log = path.join(dir, "sent.jsonl");
	const web = await startWeb(dir, sessionAwarePi(path.join(dir, "s.jsonl"), log, true, {}, ["pi-loops"]), { named: "s1" });
	try {
		const store = new RequestStore(loops);
		const by = { pid: process.pid, instance: "w", procStart: undefined, version: "test" } as Row["created_by"];
		store.append(plainJobRow({ id: "cron-a", sessionId: "s1", prompt: "check", cwd: dir }, "run-a", "cron:cron-a", "", by));
		store.append(ruleResultRow("s1", "CI failed", { traceId: "trace-r", sourceLabel: "ci" }, by));
		const mineRow = await web.post("prompt", { text: "mine" });
		assert.equal((await web.state()).requests.length, 3, "three rows counted");
		assert.equal((await web.post("queue/clear", {})).success, true);
		const cancelled = rowsOf(dir).filter((r) => r.kind === "cancel").map((r) => r.target?.id).sort();
		assert.deepEqual(cancelled, [mineRow.queued, "run-a", "trace-r"].sort(), "a cancel for every row the badge counted");
		assert.equal(sentTo(log).some((m) => m.type === "clear_queue"), true, "and pi's own queue is cleared");
	} finally {
		await web.stop();
	}
});

test("a message nobody took says why after fifteen seconds, and can be sent here instead", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const loops = path.join(dir, "loops");
	fs.mkdirSync(loops, { recursive: true });
	const leases = new LeaseStore(loops);
	const term = { kind: "terminal" as const, pid: process.pid, instance: "term", acquiredAt: new Date().toISOString(), mode: "tui" as const, pushServers: [] };
	assert.ok("lease" in leases.acquire("s1", term, { cwd: dir }));
	assert.equal(leases.setAside("s1", term, 1), true);
	const log = path.join(dir, "sent.jsonl");
	const web = await startWeb(dir, sessionAwarePi(path.join(dir, "s.jsonl"), log, false, {}, ["pi-loops"]), { named: "s1" });
	try {
		const answer = await web.post("prompt", { text: "anyone?", images: [{ type: "image", data: "AAAA", mimeType: "image/png" }] });
		assert.deepEqual([answer.success, answer.elsewhere], [true, undefined], "a holder that will not deliver is not 'answered there'");
		assert.equal((await web.state()).requests[0]?.stuck, undefined, "fresh: nothing to say yet");
		ageRow(dir, answer.queued, PAST_UNTAKEN_MS);
		assert.deepEqual((await web.state()).requests[0]?.stuck, { pid: process.pid, line: "not taken (shows an older copy of this conversation)", button: "send it here instead" });
		assert.equal((await web.post("queue/send-here", { id: "../x" })).success, false, "an id is checked before it reaches a file");
		const sent = await web.post("queue/send-here", { id: answer.queued });
		assert.equal(sent.success, true, JSON.stringify(sent));
		assert.deepEqual(rowsOf(dir), [], "out of the queue");
		assert.equal(fs.existsSync(new RequestStore(loops).imageFile("s1", answer.queued)), false, "and its image file with it");
		const prompt = sentTo(log).find((m) => m.type === "prompt" && m.message === "anyone?");
		assert.equal(prompt?.images?.length, 1, "sent to this page's pi over rpc, image included");
		assert.deepEqual(new TriggerStore(loops).listAudit(5, (r) => r.type === "request" && r.traceId === answer.queued).map((r) => r.state), ["cancelled"]);
		assert.equal((await web.post("queue/send-here", { id: answer.queued })).success, false, "once");
		const handed = await web.post("prompt", { text: "taken by pi meanwhile" });
		new RequestStore(loops).update("s1", handed.queued, { handed_at: new Date().toISOString() });
		assert.deepEqual(await web.post("queue/send-here", { id: handed.queued }), { success: false, error: "already handed to pi" });
		assert.equal(rowsOf(dir).some((r) => r.id === handed.queued), true, "and the row stays pi's");
		await web.post("queue/cancel", { id: handed.queued });
		const after = await web.post("prompt", { text: "after this, stop" });
		assert.equal((await web.post("abort", {})).success, true);
		ageRow(dir, after.queued, PAST_UNTAKEN_MS);
		assert.deepEqual((await web.state()).requests.find((r: any) => r.id === after.queued)?.stuck, { pid: process.pid, line: "not taken (shows an older copy of this conversation)", button: "send it here instead" }, "a Stop hides nothing: the message still waits, and the page still says so");
	} finally {
		await web.stop();
	}
});

test("a page whose own pi stands aside says so and does not offer to send around it", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const loops = path.join(dir, "loops");
	fs.mkdirSync(loops, { recursive: true });
	const pidFile = path.join(dir, "pi.pid");
	const log = path.join(dir, "sent.jsonl");
	const web = await startWeb(dir, sessionAwarePi(path.join(dir, "s.jsonl"), log, false, {}, ["pi-loops"], pidFile), { named: "s1" });
	try {
		for (const end = Date.now() + 5_000; !fs.existsSync(pidFile) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 25));
		const piPid = Number(fs.readFileSync(pidFile, "utf8"));
		const leases = new LeaseStore(loops);
		const own = { kind: "terminal" as const, pid: piPid, instance: "page-pi", acquiredAt: new Date().toISOString(), mode: "rpc" as const, pushServers: [] };
		assert.ok("lease" in leases.acquire("s1", own, { cwd: dir }));
		assert.equal(leases.setAside("s1", own, 1), true);
		const answer = await web.post("prompt", { text: "hello?" });
		assert.deepEqual([answer.success, answer.elsewhere, answer.aside], [true, undefined, { pid: piPid }], "the page is told its own pi stands aside");
		ageRow(dir, answer.queued, PAST_UNTAKEN_MS);
		assert.deepEqual((await web.state()).requests[0]?.stuck, { pid: piPid, line: "not taken (this page's pi shows an older copy of this conversation and reads it again once it is idle)" }, "no offer: anything written now branches the conversation");
		assert.equal((await web.post("queue/send-here", { id: answer.queued })).success, false, "nothing may write into the conversation until it is resumed");
		assert.equal(rowsOf(dir).length, 1, "the row waits for the pi that resumes");
	} finally {
		await web.stop();
	}
});

test("a holder that delivers but has not taken the message is not called unanswering, and the offer says it forks", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const loops = path.join(dir, "loops");
	fs.mkdirSync(loops, { recursive: true });
	const leases = new LeaseStore(loops);
	assert.ok("lease" in leases.acquire("s1", { kind: "terminal", pid: process.pid, instance: "term", acquiredAt: new Date().toISOString(), mode: "tui", pushServers: [] }, { cwd: dir }));
	const log = path.join(dir, "sent.jsonl");
	const web = await startWeb(dir, sessionAwarePi(path.join(dir, "s.jsonl"), log, false, {}, ["pi-loops"]), { named: "s1" });
	try {
		const answer = await web.post("prompt", { text: "still there?" });
		assert.deepEqual(answer.elsewhere, { pid: process.pid }, "answered there, as before");
		ageRow(dir, answer.queued, PAST_UNTAKEN_MS);
		const stuck = (await web.state()).requests[0]?.stuck;
		assert.deepEqual(stuck, { pid: process.pid, line: "another pi holds this conversation and has not taken it yet (it may be busy)", button: "answer here instead (a branch the other pi will not see)" });
		assert.notEqual(stuck?.button, "send it here instead", "no unqualified send-here for a holder that delivers");
		assert.equal((await web.post("queue/send-here", { id: answer.queued })).success, true);
		assert.equal(sentTo(log).some((m) => m.type === "prompt" && m.message === "still there?"), true);
	} finally {
		await web.stop();
	}
});

test("a command list that changes is asked for again before a message is routed on it", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const commandsFile = path.join(dir, "commands.json");
	fs.writeFileSync(commandsFile, JSON.stringify(["pi-loops", "reload"]));
	const log = path.join(dir, "sent.jsonl");
	const web = await startWeb(dir, sessionAwarePi(path.join(dir, "s.jsonl"), log, false, {}, { file: commandsFile }), { named: "s1" });
	try {
		const first = await web.post("prompt", { text: "with pi-loops" });
		assert.equal(typeof first.queued, "string", "a row while pi-loops is loaded");
		fs.writeFileSync(commandsFile, JSON.stringify(["reload"]));
		assert.equal((await web.post("prompt", { text: "/reload" })).success, true);
		await new Promise((r) => setTimeout(r, 300));
		const second = await web.post("prompt", { text: "without pi-loops" });
		assert.equal(second.queued, undefined, "routed on the list as it is now: over rpc");
		assert.deepEqual(sentTo(log).filter((m) => m.type === "prompt" && !String(m.message).startsWith("/")).map((m) => m.message), ["without pi-loops"]);
		assert.equal(rowsOf(dir).length, 1, "no second row");
	} finally {
		await web.stop();
	}
});

test("a message typed before pi exits is offered, not sent, by the next page", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const first = await startWeb(dir, sessionAwarePi(path.join(dir, "s.jsonl"), path.join(dir, "sent-1.jsonl"), true, {}, ["pi-loops"]), { named: "s1" });
	const long = "keep this ".repeat(50).trim();
	const answer = await first.post("prompt", { text: long });
	assert.equal(answer.success, true);
	assert.equal(rowsOf(dir)[0]?.created_by.pid, JSON.parse(fs.readFileSync(path.join(dir, "loops", "pages", "s1.json"), "utf8")).pid, "the row names the pi it was rung to");
	await first.stop();
	assert.equal(rowsOf(dir).length, 1, "pi exited with the message queued: it is still in the file");

	const log2 = path.join(dir, "sent-2.jsonl");
	const next = await startWeb(dir, sessionAwarePi(path.join(dir, "s.jsonl"), log2, false, {}, ["pi-loops"]), { named: "s1" });
	try {
		const listed = (await next.state()).requests;
		assert.deepEqual(listed.map((r: any) => [r.id, r.label, r.text, r.offered, r.mine]), [[answer.queued, "you", long, true, false]], "offered: not sent before pi stopped, with the whole text, since send vouches for all of it");
		assert.deepEqual(ringsIn(log2), [], "and rung for by nobody");
		assert.equal((await next.post("queue/send", { id: answer.queued })).success, true);
		const row = rowsOf(dir).find((r) => r.id === answer.queued)!;
		assert.equal(row.created_by.pid, JSON.parse(fs.readFileSync(path.join(dir, "loops", "pages", "s1.json"), "utf8")).pid, "sent: the row is this page's pi's now");
		await new Promise((r) => setTimeout(r, 200));
		assert.deepEqual(ringsIn(log2), [`/pi-loops ring ${row.id} ${requestFingerprint(row)}`], "and the bell carries its fingerprint");
		assert.equal((await next.state()).requests[0]?.offered, false);
		assert.equal((await next.post("queue/cancel", { id: answer.queued })).success, true);
		const cancel = rowsOf(dir).find((r) => r.kind === "cancel");
		assert.deepEqual(cancel?.target, { id: answer.queued }, "discard: a cancel row the holder acts on");
		assert.equal((await next.post("queue/cancel", { id: "../etc" })).success, false, "an id is checked before it reaches a file");
	} finally {
		await next.stop();
	}
});

test("after Stop, the queue is untouched and runs on its own: Stop is pi's abort and nothing else", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const log = path.join(dir, "sent.jsonl");
	const web = await startWeb(dir, sessionAwarePi(path.join(dir, "s.jsonl"), log, true, {}, ["pi-loops"]), { named: "s1" });
	try {
		const a = await web.post("prompt", { text: "first" });
		const b = await web.post("prompt", { text: "second" });
		await new Promise((r) => setTimeout(r, 200));
		assert.equal(ringsIn(log).length, 2, "each send rings once");
		assert.equal((await web.post("abort", {})).success, true);
		await new Promise((r) => setTimeout(r, 200));
		assert.equal(sentTo(log).at(-1)?.type, "abort", "Stop is pi's abort");
		assert.equal(ringsIn(log).length, 2, "and rings for nothing");
		assert.deepEqual(rowsOf(dir).map((r) => r.id), [a.queued, b.queued], "the queue is untouched: the holder runs it once pi is idle");
		assert.deepEqual((await web.state()).requests.map((r: any) => [r.label, r.text, r.mine]), [["you", "first", true], ["you", "second", true]]);
		assert.deepEqual(await web.post("queue/send", {}), { success: false, error: "bad id" }, "nothing to send by hand: send takes the id of a message a previous page left");
		assert.ok(rowsOf(dir).every((r) => !("released_at" in r)), "no hold to release");
	} finally {
		await web.stop();
	}
});

test("the page's queue names each source in the words /cron queue uses", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const web = await startWeb(dir, sessionAwarePi(path.join(dir, "s.jsonl"), path.join(dir, "sent.jsonl"), false, {}, ["pi-loops"]), { named: "s1" });
	try {
		const loops = path.join(dir, "loops");
		fs.writeFileSync(path.join(loops, "jobs.json"), JSON.stringify({ version: 3, jobs: [{ id: "cron-a", name: "nightly" }] }));
		const store = new RequestStore(loops);
		const row = (id: string, source: string) => ({ v: 3, id, lane: "s1", kind: "input", source, mode: "unattended", wake: "turn", payload: { text: "go" }, created_at: new Date().toISOString(), created_by: { pid: 1, instance: "t", version: "0" }, attempts: 0 }) as any;
		store.append(row("r1", "cron:cron-a"));
		store.append(row("r2", "cron-run:cron-a"));
		store.append(row("r3", "inbox:0123456789abcdef"));
		const labels = (await web.state()).requests.map((r: any) => [r.id, r.label]).sort();
		assert.deepEqual(labels, [["r1", "cron nightly"], ["r2", "/cron run nightly"], ["r3", "claim 01234567"]]);
	} finally {
		await web.stop();
	}
});

test("a send pi refuses comes back to the composer with the error", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const log = path.join(dir, "sent.jsonl");
	const web = await startWeb(dir, sessionAwarePi(path.join(dir, "s.jsonl"), log, false, {}, ["pi-loops"]), { named: "s1" });
	try {
		const { queued } = await web.post("prompt", { text: "hello?", images: [{ type: "image", data: "AAAA", mimeType: "image/png" }] });
		assert.equal((await web.state()).requests.length, 1, "queued, with nothing wrong yet");
		new RequestStore(path.join(dir, "loops")).update("s1", queued, { attempts: 1, last_error: "pi did not start a turn for it" });
		assert.deepEqual((await web.state()).requests, [], "taken out of the queue");
		assert.equal(rowsOf(dir).length, 0, "and out of the file");
		const audit = new TriggerStore(path.join(dir, "loops")).listAudit(5, (r) => r.type === "request" && r.traceId === queued);
		assert.deepEqual(audit.map((r) => r.state), ["failed"]);
		const events = await replayEvents(await eventsAt(web.url, web.token));
		const failed = events.find((e: any) => e.type === "send_failed");
		assert.deepEqual([failed?.id, failed?.text, failed?.images?.length, failed?.error], [queued, "hello?", 1, "pi did not start a turn for it"], "the text and its image come back, with the reason");
	} finally {
		await web.stop();
	}
});

test("a send pi refuses with no model or no credentials comes back with pi's own reason, redacted", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const log = path.join(dir, "sent.jsonl");
	const why = "No API key found for anthropic. Use /login to log into a provider. Tried key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
	const web = await startWeb(dir, sessionAwarePi(path.join(dir, "s.jsonl"), log, false, {}, ["pi-loops"], undefined, why), { named: "s1" });
	try {
		const { queued } = await web.post("prompt", { text: "hello?" });
		assert.ok(await until(() => ringsIn(log).some((m) => m.includes(queued)), 5000), "the send rings");
		await new Promise((r) => setTimeout(r, 200));
		new RequestStore(path.join(dir, "loops")).update("s1", queued, { attempts: 1, last_error: "pi did not start a turn for it" });
		assert.deepEqual((await web.state()).requests, [], "taken out of the queue");
		const events = await replayEvents(await eventsAt(web.url, web.token));
		const error = String(events.find((e: any) => e.type === "send_failed")?.error);
		assert.match(error, /^No API key found for anthropic\. Use \/login to log into a provider\./, "pi's reason, with its hint");
		assert.doesNotMatch(error, /abcdefghijklmnop/, "and no secret in it");
		const audit = new TriggerStore(path.join(dir, "loops")).listAudit(5, (r) => r.type === "request" && r.traceId === queued);
		assert.equal(audit[0]?.details?.error, error, "the audit says the same");
		const other = (await web.post("prompt", { text: "and this?" })).queued;
		assert.ok(await until(() => ringsIn(log).some((m) => m.includes(other)), 5000), "the second send rings");
		await new Promise((r) => setTimeout(r, 200));
		new RequestStore(path.join(dir, "loops")).update("s1", other, { attempts: 1, last_error: "the holder gave it back" });
		assert.deepEqual((await web.state()).requests, [], "the second is taken out too");
		const again = await replayEvents(await eventsAt(web.url, web.token));
		assert.equal(again.find((e: any) => e.type === "send_failed" && e.id === other)?.error, "the holder gave it back");
	} finally {
		await web.stop();
	}
});

test("a page's message for a session a terminal holds is answered there", { timeout: 30_000 }, async () => {
	const dir = tmp("pi-loops-web-");
	const loops = path.join(dir, "loops");
	fs.mkdirSync(loops, { recursive: true });
	const leases = new LeaseStore(loops);
	assert.ok("lease" in leases.acquire("s1", { kind: "terminal", pid: process.pid, instance: "term", acquiredAt: new Date().toISOString(), mode: "tui", pushServers: [] }, { cwd: dir }));
	const log = path.join(dir, "sent.jsonl");
	const web = await startWeb(dir, sessionAwarePi(path.join(dir, "s.jsonl"), log, false, {}, ["pi-loops"]), { named: "s1" });
	try {
		const answer = await web.post("prompt", { text: "who answers?" });
		assert.deepEqual([answer.success, answer.elsewhere], [true, { pid: process.pid }], "the page says which terminal answers");
		assert.equal(rowsOf(dir)[0]?.payload?.text, "who answers?", "the row is in the one queue the terminal drains");
		await new Promise((r) => setTimeout(r, 200));
		assert.equal(ringsIn(log).length, 1, "rung for, in case the page's pi holds after all");
		assert.equal(sentTo(log).some((m) => m.message === "who answers?"), false);
	} finally {
		await web.stop();
	}
});
