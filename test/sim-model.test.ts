import { type TestContext, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmp } from "./tmp.ts";
import { cancelRow, conversationHas, enqueue, personRow, plainJobRow, plainRunId, requestFingerprint, ringProduced, ruleResultRow, stopRow } from "../src/engine.ts";
import { createChecker } from "./sim/invariants.ts";
import { type Mode, EPOCH, PAGE_PID, REWRITTEN, advance, auditedExits, clearQueue, createWorld, drainAs, handOverOutside, kill, label, noFacts, piMove, piMoves } from "./sim/world.ts";

const CWD = "/p";
const TYPED_KEPT = "what the person typed stays in the editor until they send it";

function scene(t: TestContext, mode: Mode, opts: { rewrites?: boolean } = {}) {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: EPOCH });
	const fsync = fs.fsyncSync;
	fs.fsyncSync = () => undefined;
	syncBuiltinESMExports();
	t.after(() => {
		fs.fsyncSync = fsync;
		syncBuiltinESMExports();
	});
	const time = { setTime: (ms: number) => t.mock.timers.setTime(ms), tick: (ms: number) => t.mock.timers.tick(ms) };
	const world = createWorld(tmp("pi-loops-sim-model-"), time, [{ kind: "background", running: false, modes: [mode, "tui"] }], opts);
	const conversation = world.conversations[0];
	const window = conversation.slots[0].process!;
	const checker = createChecker(world);
	const step = async <T>(act: () => T | Promise<T>): Promise<T> => {
		world.facts = noFacts();
		const result = await act();
		assert.equal(checker.check().violation, undefined);
		return result;
	};
	return {
		world,
		window,
		step,
		checker,
		job: (id: string, slot: number): Promise<string> =>
			step(() => {
				const run = plainRunId(id, `c0:${slot}`);
				world.labels.set(run, `${id}#${slot}`);
				enqueue(world.store, plainJobRow({ id, sessionId: "c0", prompt: `run ${id}, slot ${slot}.`, cwd: CWD }, run, `cron:${id}`, "", { pid: window.pid, instance: window.name, version: "sim" }, world.clock), (queued) => conversationHas(conversation.entries, queued));
				return run;
			}),
		outside: (id: string): Promise<void> => step(() => handOverOutside(world, window, world.store.list("c0").find((row) => row.id === id)!)),
		drains: (): Promise<string[]> => step(async () => (await drainAs(world, window, false))!.delivered.map((id) => label(world, id))),
		person: (n: number): Promise<void> =>
			step(() => {
				world.labels.set(`person-${n}`, `person#${n}`);
				const row = personRow(`person-${n}`, `the person says ${n}.`, undefined, { sessionId: "c0", cwd: CWD, createdBy: { pid: PAGE_PID, instance: "page", version: "sim" } }, world.clock);
				world.store.append(row);
				ringProduced(world.store.list("c0"), row.id, requestFingerprint(row), (queued) => window.window!.produced(queued));
				advance(world, 1000);
			}),
		rule: (n: number): Promise<void> =>
			step(() => {
				world.labels.set(`rule-${n}`, `rule#${n}`);
				world.store.append(ruleResultRow("c0", `[Trigger rule-${n}] rule result ${n}.`, { traceId: `rule-${n}`, sourceLabel: "r1", cwd: CWD }, { pid: window.pid, instance: window.name, version: "sim" }, world.clock));
			}),
		stop: (n: number, id: string): Promise<void> =>
			step(() => {
				world.labels.set(`stop-${n}`, `stop#${n}`);
				if (id !== "running") world.targeted.add(id);
				const target = id === "running" ? { current: true as const, started_before: new Date(world.clock + 1000).toISOString() } : { id };
				world.store.append({ ...stopRow("c0", target, "cli", { pid: 1, instance: "cli", version: "sim" }, world.clock), id: `stop-${n}` });
			}),
		clear: (): Promise<number> =>
			step(() => {
				let n = 0;
				const cancels = clearQueue(world, conversation, (target) => {
					const id = `cancel-${++n}`;
					world.labels.set(id, `cancel#${n}`);
					world.targeted.add(target);
					world.store.append({ ...cancelRow("c0", { id: target }, "person", { pid: PAGE_PID, instance: "page", version: "sim" }, world.clock), id });
					return id;
				});
				return cancels?.length ?? -1;
			}),
		kept: (): string[] => window.pi.kept.map((item) => label(world, item.copy!.rowId)),
		copyOf: (rowId: string) => world.copies.find((copy) => copy.rowId === rowId)!,
		pi: (move: Parameters<typeof piMove>[2]): Promise<void> => step(() => piMove(world, window, move)),
		texts: (): string[] => conversation.entries.map((entry) => (entry.type === "message" ? entry.message.content[0].text : entry.content)),
	};
}

test("after the page's Stop the simulated pi starts no run for what it kept, and writes it behind the message that starts the next one", async (t) => {
	const s = scene(t, "rpc");
	await s.job("j1", 1);
	assert.deepEqual(await s.drains(), ["j1#1"]);
	await s.outside(await s.job("j2", 2));
	await s.pi("type");
	await s.pi("esc");
	assert.deepEqual(s.kept(), ["j1#1", "j2#2"]);
	assert.ok(!piMoves(s.window).includes("start") && !piMoves(s.window).includes("refuse"), "pi starts no run for what a stop left, and refuses none of it");
	assert.ok(!piMoves(s.window).includes("enter"), "an empty editor has nothing to send");
	await s.person(9);
	assert.deepEqual(await s.drains(), ["person#9"]);
	const before = s.texts().length;
	await s.pi("start");
	await s.pi("settle");
	const written = s.texts().slice(before);
	assert.equal(written.length, 3);
	assert.equal(written[0], "the person says 9.", "the row handed over after the stop is written first");
	assert.match(written[1], /^\[Trigger \S+\] run j1, slot 1\.$/);
	assert.match(written[2], /^\[Trigger \S+\] run j2, slot 2\.$/);
	assert.deepEqual(s.window.pi.kept, []);
});

for (const rewrites of [false, true]) {
	test(`after Esc in a terminal the editor is one text: the queued user messages, then what the person types, and none of our turns; Enter sends all of it${rewrites ? ", each as another extension rewrote it" : ""}`, async (t) => {
		const s = scene(t, "tui", { rewrites });
		const one = await s.job("j1", 1);
		await s.drains();
		const two = await s.job("j2", 2);
		await s.outside(two);
		await s.pi("type");
		const before = s.texts().length;
		await s.pi("otherSends");
		await s.pi("otherSends");
		const [first, second] = s.window.pi.queue.slice(-2).map((item) => item.text);
		await s.pi("esc");
		const theirs = `${rewrites ? REWRITTEN : ""}${first}\n\n${rewrites ? REWRITTEN : ""}${second}`;
		assert.equal(s.window.pi.editor.afterStop, theirs, "pi put every queued user message into the editor, as the handlers left it, and no turn of ours");
		assert.deepEqual(s.window.pi.queue, [], "a stop in a terminal clears pi's queue");
		assert.deepEqual([s.copyOf(one).state, s.copyOf(two).state], ["dropped", "dropped"], "our turns are dropped");
		assert.equal(s.window.pi.editor.text, theirs, "the window changes nothing in the editor");
		await s.pi("type");
		const [typed] = s.window.pi.editor.typed;
		assert.equal(s.window.pi.editor.text, `${theirs}\n\n${typed}`);
		assert.equal(s.texts().length, before, "what is in the editor is not sent");
		await s.pi("enter");
		assert.deepEqual(s.texts().slice(before), [`${rewrites ? REWRITTEN : ""}${theirs}\n\n${typed}`], "Enter sends all of it, and the input handlers rewrite it once more");
		assert.equal(s.window.pi.editor.text, "");
		assert.deepEqual(s.world.copies.filter((copy) => copy.fromTheEditor), [], "no prompt of ours went from the editor");
	});
}

test("an extension reads and sets the editor's one text, and Enter sends what it left there", async (t) => {
	const s = scene(t, "tui");
	await s.pi("type");
	await s.pi("otherSends");
	await s.pi("otherSends");
	const [first, second] = s.window.pi.queue.map((item) => item.text);
	await s.pi("esc");
	const ui = s.window.ctx!.ui;
	assert.equal(ui.getEditorText(), `${first}\n\n${second}`);
	await s.step(() => ui.setEditorText(`${second}\n\nmine`));
	assert.equal(ui.getEditorText(), `${second}\n\nmine`);
	const before = s.texts().length;
	await s.pi("enter");
	assert.deepEqual(s.texts().slice(before), [`${second}\n\nmine`]);
});

test("an extension that empties the editor loses what the person typed, and the simulation says so", async (t) => {
	const s = scene(t, "tui");
	await s.job("j1", 1);
	await s.drains();
	await s.pi("type");
	await s.pi("otherSends");
	await s.pi("esc");
	await s.pi("type");
	assert.equal(s.window.pi.editor.typed.length, 1);
	s.window.ctx!.ui.setEditorText("");
	s.world.facts = noFacts();
	assert.equal(s.checker.check().violation?.invariant, TYPED_KEPT);
});

test("a second stop in a terminal puts its texts before what the editor holds", async (t) => {
	const s = scene(t, "tui");
	await s.pi("type");
	await s.pi("otherSends");
	await s.pi("esc");
	await s.pi("type");
	const [typed] = s.window.pi.editor.typed;
	const held = s.window.pi.editor.text;
	assert.match(held, new RegExp(`^another extension says #\\d+\\.\n\n${typed.replace(".", "\\.")}$`));
	await s.pi("otherSends");
	assert.equal(s.window.pi.running, true);
	await s.pi("otherSends");
	const queued = s.window.pi.queue.at(-1)!.text;
	await s.pi("esc");
	assert.equal(s.window.pi.editor.afterStop, `${queued}\n\n${held}`);
});

test("a stop in a terminal drops a custom follow-up and puts only user messages into the editor", async (t) => {
	const s = scene(t, "tui");
	await s.pi("type");
	await s.pi("otherSends");
	const theirs = s.window.pi.queue[0].text;
	await s.rule(10);
	await s.drains();
	assert.deepEqual(s.window.pi.queue.map((item) => item.custom), [false, true]);
	await s.pi("esc");
	assert.equal(s.window.pi.editor.afterStop, theirs);
	assert.equal(s.copyOf("rule-10").state, "dropped");
});

test("a stop in a terminal drops a queued turn of ours without a word: it is not in the editor, and the window offers its row again", async (t) => {
	const s = scene(t, "tui");
	const one = await s.job("j1", 1);
	assert.deepEqual(await s.drains(), ["j1#1"]);
	await s.pi("type");
	assert.deepEqual(s.window.pi.queue.map((item) => [item.custom, item.customType]), [[true, "pi-loops:turn"]]);
	const before = s.texts().length;
	await s.pi("esc");
	assert.equal(s.copyOf(one).state, "dropped");
	assert.deepEqual([s.window.pi.editor.afterStop, s.window.pi.editor.text, s.window.pi.queue.length], ["", "", 0], "nothing of ours is in the editor, and pi holds nothing");
	assert.equal(s.texts().length, before, "pi did not write it");
	assert.ok(!piMoves(s.window).includes("enter"), "there is nothing for the person to send");
	assert.deepEqual(await s.drains(), ["j1#1"], "the window knows from its own record that the turn went unwritten");
	await s.pi("start");
	await s.pi("settle");
	assert.equal(s.world.copies.filter((copy) => copy.rowId === one && copy.state === "written").length, 1);
});

test("the run after the page's Stop writes what pi kept before its own follow-ups", async (t) => {
	const s = scene(t, "rpc");
	await s.job("j1", 1);
	await s.drains();
	await s.outside(await s.job("j2", 2));
	await s.pi("type");
	await s.pi("esc");
	await s.person(9);
	await s.drains();
	await s.pi("start");
	await s.pi("write");
	await s.rule(10);
	await s.drains();
	const before = s.texts().length;
	await s.pi("settle");
	const written = s.texts().slice(before);
	assert.equal(written.length, 3);
	assert.match(written[0], /run j1, slot 1\.$/);
	assert.match(written[1], /run j2, slot 2\.$/);
	assert.equal(written[2], "[Trigger rule-10] rule result 10.", "the follow-up of the new run comes last");
});

for (const mode of ["rpc", "tui"] as const) {
	test(`a follow-up that a stop named is written and aborted as it starts, and what waits behind it is ${mode === "rpc" ? "kept by the page's pi" : "dropped by a terminal's"}`, async (t) => {
		const s = scene(t, mode);
		const one = await s.job("j1", 1);
		await s.drains();
		const two = await s.job("j2", 2);
		await s.outside(two);
		await s.pi("type");
		await s.stop(3, one);
		await s.drains();
		const before = s.texts().length;
		await s.pi("settle");
		assert.deepEqual(s.texts().slice(before), [`[Trigger ${one}] run j1, slot 1.`], "the named follow-up is written, and nothing behind it");
		assert.equal(s.copyOf(one).abortedAtStart, true);
		if (mode === "rpc") {
			assert.deepEqual(s.window.pi.kept.map((item) => label(s.world, item.copy!.rowId)), ["j2#2"]);
			assert.equal(s.copyOf(two).gaveUp, "stop");
			assert.equal(s.window.pi.editor.text, "");
		} else {
			assert.equal(s.copyOf(two).state, "dropped");
			assert.equal(s.window.pi.editor.afterStop, "", "a custom message does not go into the editor");
			assert.deepEqual(s.window.pi.kept, []);
		}
	});
}

test("hasPendingMessages is true for the user messages pi holds behind a turn, and for nothing else", async (t) => {
	const s = scene(t, "rpc");
	const pending = () => s.window.ctx!.hasPendingMessages();
	await s.person(1);
	assert.deepEqual(await s.drains(), ["person#1"]);
	assert.equal(s.window.pi.queue[0].custom, false, "the person's own page message is a user message");
	assert.equal(pending(), false, "a prompt that an idle pi has not started is not pending");
	await s.pi("type");
	assert.equal(pending(), true, "a user follow-up behind a running turn");
	await s.pi("esc");
	assert.equal(pending(), true, "kept by the page's Stop");
	await s.pi("type");
	await s.pi("settle");
	assert.equal(pending(), false);
	await s.pi("type");
	await s.rule(10);
	await s.drains();
	await s.pi("esc");
	assert.equal(s.window.pi.kept.length, 1);
	assert.equal(pending(), false, "a custom follow-up that pi kept is not counted");
});

test("hasPendingMessages never counts a turn of ours: not behind a run, and not kept by the page's Stop", async (t) => {
	const s = scene(t, "rpc");
	const pending = () => s.window.ctx!.hasPendingMessages();
	const one = await s.job("j1", 1);
	await s.drains();
	await s.pi("type");
	assert.equal(s.window.pi.queue.length, 1);
	assert.equal(pending(), false, "a custom turn behind a running turn");
	await s.pi("esc");
	assert.deepEqual(s.kept(), ["j1#1"]);
	assert.equal(pending(), false, "kept by the page's Stop");
	assert.ok(!piMoves(s.window).includes("start"), "and pi starts no run for it");
	assert.deepEqual(await s.drains(), [], "the window still counts it as handed over: pi tells nobody what it holds");
	assert.equal(s.copyOf(one).state, "held");
});

test("after a stop in a terminal hasPendingMessages is false", async (t) => {
	const s = scene(t, "tui");
	await s.pi("type");
	await s.pi("otherSends");
	assert.equal(s.window.ctx!.hasPendingMessages(), true);
	await s.pi("esc");
	assert.equal(s.window.ctx!.hasPendingMessages(), false);
});

test("a custom message has its two events, and they do not say it is a user message", async (t) => {
	const s = scene(t, "rpc");
	const roles: string[] = [];
	const window = s.window.window!;
	const started = window.messageStarted.bind(window);
	window.messageStarted = (message, now) => {
		roles.push((message as { role: string }).role);
		started(message, now);
	};
	await s.rule(10);
	await s.drains();
	assert.deepEqual(s.texts(), ["[Trigger rule-10] rule result 10."]);
	assert.deepEqual(roles, ["custom"]);
});

test("pi writes a custom message with the details its message_end handler gave back", async (t) => {
	const s = scene(t, "rpc");
	const window = s.window.window!;
	window.messageEnded = ((message: { role: string; details?: object }) => (message.role === "custom" ? { message: { ...message, details: { ...message.details, replaced: true } } } : undefined)) as typeof window.messageEnded;
	await s.rule(10);
	await s.drains();
	const [entry] = s.world.conversations[0].entries;
	assert.equal(entry.type === "custom_message" ? (entry.details as { replaced?: boolean }).replaced : undefined, true);
});

test("a stop row that names the running turn ends it with what waits behind it kept, as the page's Stop does", async (t) => {
	const s = scene(t, "rpc");
	const one = await s.job("j1", 1);
	await s.drains();
	await s.outside(await s.job("j2", 2));
	await s.pi("start");
	await s.pi("write");
	await s.stop(3, "running");
	await s.drains();
	const before = s.texts().length;
	await s.pi("settle");
	assert.equal(s.texts().length, before, "nothing behind the aborted turn is written");
	assert.deepEqual(s.kept(), ["j2#2"]);
	assert.equal(s.world.copies.filter((copy) => copy.rowId === one && copy.state === "written").length, 1);
});

for (const mode of ["rpc", "tui"] as const) {
	test(`an abort ends with its run: the next run in ${mode === "rpc" ? "the page's pi" : "a terminal"} writes its follow-ups`, async (t) => {
		const s = scene(t, mode);
		const one = await s.job("j1", 1);
		await s.drains();
		await s.pi("type");
		await s.stop(3, one);
		await s.drains();
		await s.pi("settle");
		assert.equal(s.copyOf(one).abortedAtStart, true);
		assert.equal(s.window.pi.aborts, 0);
		await s.drains();
		await s.job("j2", 2);
		await s.drains();
		await s.outside(await s.job("j1", 4));
		assert.equal(s.window.pi.queue.length, 2);
		const before = s.texts().length;
		await s.pi("start");
		await s.pi("settle");
		assert.equal(s.texts().length, before + 2, "both prompts of the next run are written");
	});
}

test("a second Stop in the page's pi writes nothing and keeps everything, the new follow-up behind what was kept", async (t) => {
	const s = scene(t, "rpc");
	await s.job("j1", 1);
	await s.drains();
	await s.outside(await s.job("j2", 2));
	await s.pi("type");
	await s.pi("esc");
	await s.person(9);
	await s.drains();
	await s.pi("start");
	await s.pi("write");
	await s.rule(10);
	await s.drains();
	const before = s.texts().length;
	await s.pi("esc");
	assert.equal(s.texts().length, before, "a stopped run writes nothing of what waits");
	assert.deepEqual(s.kept(), ["j1#1", "j2#2", "rule#10"]);
	await s.person(11);
	await s.drains();
	await s.pi("start");
	await s.pi("settle");
	const written = s.texts().slice(before);
	assert.equal(written[0], "the person says 11.");
	assert.match(written[1], /run j1, slot 1\.$/);
	assert.match(written[2], /run j2, slot 2\.$/);
	assert.equal(written[3], "[Trigger rule-10] rule result 10.");
});

test("a custom message can start the run that writes what the page's pi kept", async (t) => {
	const s = scene(t, "rpc");
	await s.job("j1", 1);
	await s.drains();
	await s.outside(await s.job("j2", 2));
	await s.pi("type");
	await s.pi("esc");
	assert.deepEqual(s.kept(), ["j1#1", "j2#2"]);
	await s.rule(10);
	await s.step(() => s.window.window!.append(s.world.store.list("c0").find((row) => row.id === "rule-10")!, true));
	assert.deepEqual(piMoves(s.window).filter((move) => move === "start").length, 3, "a message that asks for a turn starts a run");
	const before = s.texts().length;
	await s.pi("start");
	await s.pi("settle");
	const written = s.texts().slice(before);
	assert.equal(written[0], "[Trigger rule-10] rule result 10.", "the run's first message is the custom one");
	assert.match(written[1], /run j1, slot 1\.$/);
	assert.match(written[2], /run j2, slot 2\.$/);
	assert.equal(written.length, 3);
});

test("a message the person sends behind a running turn in the page is a follow-up of no row, and the Stop keeps it", async (t) => {
	const s = scene(t, "rpc");
	await s.pi("type");
	assert.ok(piMoves(s.window).includes("typeBehind"));
	await s.pi("typeBehind");
	assert.equal(s.window.pi.queue.length, 1);
	assert.equal(s.window.pi.queue[0].copy, undefined, "it is no hand-over of ours");
	await s.pi("esc");
	assert.equal(s.window.pi.kept.length, 1);
	assert.equal(s.window.ctx!.hasPendingMessages(), true, "pending is true with nothing of ours held");
	const before = s.texts().length;
	await s.pi("type");
	await s.pi("settle");
	const written = s.texts().slice(before);
	assert.equal(written.length, 2);
	assert.match(written[0], /^typed #/);
	assert.match(written[1], /^typed behind #/, "what pi kept is written behind the starter");
});

test("in a terminal the person cannot queue a message behind a turn: Enter during a run steers (g13)", async (t) => {
	const s = scene(t, "tui");
	await s.pi("type");
	assert.ok(!piMoves(s.window).includes("typeBehind"));
	assert.ok(piMoves(s.window).includes("otherSends"));
});

for (const mode of ["rpc", "tui"] as const) {
	test(`another extension's message is a follow-up of no row; a stop ${mode === "rpc" ? "in the page's pi keeps it" : "in a terminal puts it into the editor"}`, async (t) => {
		const s = scene(t, mode);
		await s.pi("type");
		await s.pi("otherSends");
		assert.equal(s.window.pi.queue.length, 1);
		assert.equal(s.window.pi.queue[0].copy, undefined);
		const text = s.window.pi.queue[0].text;
		const before = s.texts().length;
		await s.pi("esc");
		assert.equal(s.texts().length, before, "a stopped run does not write it");
		if (mode === "rpc") assert.deepEqual(s.window.pi.kept.map((item) => item.text), [text]);
		else assert.equal(s.window.pi.editor.text, text);
	});
}

test("another extension's message to an idle pi starts the run, and a prompt of ours that pi had not started is behind it", async (t) => {
	const s = scene(t, "rpc");
	await s.job("j1", 1);
	assert.deepEqual(await s.drains(), ["j1#1"]);
	const before = s.texts().length;
	await s.pi("otherSends");
	assert.equal(s.window.pi.running, true);
	assert.match(s.texts()[before], /^another extension says #/, "the run's first message is theirs");
	assert.equal(s.window.pi.queue.length, 1, "our prompt is a follow-up now");
	await s.pi("settle");
	assert.match(s.texts().at(-1)!, /run j1, slot 1\.$/);
});

test("the page's clear queue during a turn takes the follow-ups out of pi, custom ones too, and the run writes none of them", async (t) => {
	const s = scene(t, "rpc");
	const one = await s.job("j1", 1);
	await s.drains();
	await s.pi("type");
	await s.pi("typeBehind");
	await s.rule(10);
	await s.drains();
	assert.deepEqual(s.window.pi.queue.map((item) => item.customType), ["pi-loops:turn", undefined, "pi-loops:trigger"]);
	assert.equal(await s.clear(), 2, "one cancel for each input row");
	assert.deepEqual(s.window.pi.queue, []);
	assert.equal(s.copyOf(one).state, "dropped");
	assert.equal(s.copyOf("rule-10").state, "dropped");
	assert.equal(s.window.ctx!.hasPendingMessages(), false);
	const before = s.texts().length;
	s.world.facts = noFacts();
	piMove(s.world, s.window, "settle");
	assert.equal(s.texts().length, before, "nothing that was cleared is written");
});

test("the page's clear queue after a Stop empties what pi kept, and the next run writes its own message only", async (t) => {
	const s = scene(t, "rpc");
	await s.job("j1", 1);
	await s.drains();
	await s.pi("type");
	await s.pi("esc");
	assert.deepEqual(s.kept(), ["j1#1"]);
	await s.clear();
	assert.deepEqual(s.window.pi.kept, []);
	assert.equal(s.window.ctx!.hasPendingMessages(), false);
	await s.drains();
	const before = s.texts().length;
	await s.pi("type");
	await s.pi("settle");
	assert.equal(s.texts().length, before + 1);
});

test("the page's clear queue does not take a prompt that an idle pi is about to start", async (t) => {
	const s = scene(t, "rpc");
	const one = await s.job("j1", 1);
	await s.drains();
	assert.equal(s.window.pi.queue.length, 1);
	await s.clear();
	assert.equal(s.window.pi.queue.length, 1, "that prompt is not in pi's queue of follow-ups");
	assert.equal(s.copyOf(one).state, "held");
});

function counted(window: object) {
	const w = window as { inputSeen: (input: { source: string; text: string }, at: number) => void };
	const counts = { person: 0, input: 0 };
	const inputSeen = w.inputSeen.bind(w);
	w.inputSeen = (input, at) => {
		counts.input++;
		if (input.source !== "extension") counts.person++;
		inputSeen(input, at);
	};
	return counts;
}

test("the person's message behind a turn in the page is their submission, and another extension's is not, to a busy pi or an idle one", async (t) => {
	const s = scene(t, "rpc");
	await s.job("j1", 1);
	await s.drains();
	const counts = counted(s.window.window!);
	let inputs = counts.input;
	await s.pi("otherSends");
	assert.equal(counts.person, 0, "another extension's message to an idle pi is no submission of the person");
	assert.ok(counts.input > inputs, "and the window is told of its input");
	inputs = counts.input;
	await s.pi("typeBehind");
	assert.equal(counts.person, 1, "the person's message behind a turn is their submission");
	assert.ok(counts.input > inputs, "and the window is told of its input");
	inputs = counts.input;
	await s.pi("otherSends");
	assert.equal(counts.person, 1, "another extension's message during a run is no submission of the person");
	assert.ok(counts.input > inputs, "and the window is told of its input");
});

test("another extension's message is a move the schedules can draw for an idle pi that holds a prompt of ours", async (t) => {
	const s = scene(t, "rpc");
	await s.job("j1", 1);
	await s.drains();
	assert.ok(piMoves(s.window).includes("otherSends"));
	assert.ok(!piMoves(s.window).includes("otherRejected"), "with no run on, pi takes a message sent with no deliverAs");
});

test("the page's clear queue reaches the page's pi only: a terminal's pi keeps its follow-ups", async (t) => {
	const s = scene(t, "tui");
	await s.job("j1", 1);
	await s.drains();
	await s.pi("type");
	await s.rule(10);
	await s.drains();
	assert.equal(s.window.pi.queue.length, 2);
	assert.equal(await s.clear(), -1, "no page's pi on the conversation");
	assert.equal(s.window.pi.queue.length, 2);
});

test("a steer in a terminal is the person's submission, goes ahead of the follow-ups, and Esc puts it first into the editor as their words", async (t) => {
	const s = scene(t, "tui");
	await s.job("j1", 1);
	await s.drains();
	await s.pi("type");
	await s.pi("otherSends");
	const theirs = s.window.pi.queue[1].text;
	assert.ok(piMoves(s.window).includes("steer"));
	const counts = counted(s.window.window!);
	await s.pi("steer");
	assert.deepEqual(counts, { person: 1, input: 1 });
	const steered = s.window.pi.queue[0].text;
	assert.match(steered, /^steered #/, "ahead of the turn and the message that were queued before it");
	assert.equal(s.window.ctx!.hasPendingMessages(), true);
	await s.pi("esc");
	assert.equal(s.window.pi.editor.afterStop, `${steered}\n\n${theirs}`, "pi put the steer first, then the queued user message");
	assert.deepEqual(s.window.pi.editor.typed, [steered], "the person's words, which nothing must take out");
	assert.equal(s.window.pi.editor.text, `${steered}\n\n${theirs}`, "and the window left the editor as pi made it");
});

test("a steer that pi takes is written right after the current turn, before the follow-ups", async (t) => {
	const s = scene(t, "tui");
	await s.job("j1", 1);
	await s.drains();
	await s.pi("type");
	await s.pi("steer");
	const before = s.texts().length;
	await s.pi("settle");
	const written = s.texts().slice(before);
	assert.match(written[0], /^steered #/);
	assert.match(written[1], /run j1, slot 1\.$/);
});

test("two steers are written in the order the person sent them, before the follow-ups", async (t) => {
	const s = scene(t, "tui");
	await s.job("j1", 1);
	await s.drains();
	await s.pi("type");
	await s.pi("steer");
	await s.pi("steer");
	const steers = s.window.pi.queue.slice(0, 2).map((item) => item.text);
	const before = s.texts().length;
	await s.pi("settle");
	const written = s.texts().slice(before);
	assert.deepEqual(written.slice(0, 2), steers);
	assert.ok(steers[0] < steers[1], "the first steer is written first");
	assert.match(written[2], /run j1, slot 1\.$/);
});

test("a steer goes ahead of another extension's follow-up too", async (t) => {
	const s = scene(t, "tui");
	await s.pi("type");
	await s.pi("otherSends");
	await s.pi("steer");
	const before = s.texts().length;
	await s.pi("settle");
	const written = s.texts().slice(before);
	assert.match(written[0], /steered #/);
	assert.match(written[1], /another extension says #/);
});

test("a steer with text in the editor is that text, and the editor is empty; no prompt of ours is ever in it", async (t) => {
	const s = scene(t, "tui");
	const one = await s.job("j1", 1);
	await s.drains();
	await s.pi("type");
	await s.pi("steer");
	await s.pi("esc");
	const words = s.window.pi.editor.text;
	assert.match(words, /^steered #[0-9]+\.$/, "the person's steer is back in the editor; our prompt is out of it");
	await s.drains();
	await s.pi("start");
	assert.ok(s.window.pi.current, "pi is in the turn's first message");
	assert.ok(piMoves(s.window).includes("steer"), "the person can press Enter while pi has not written the turn's message yet");
	assert.ok(piMoves(s.window).includes("otherRejected"), "another extension's send with no deliverAs is refused in a terminal too");
	const counts = counted(s.window.window!);
	await s.pi("steer");
	assert.deepEqual(counts, { person: 1, input: 1 }, "the person's input, once");
	assert.deepEqual([s.window.pi.editor.text, s.window.pi.editor.put, s.window.pi.editor.typed], ["", [], []], "the editor is empty after Enter");
	assert.equal(s.window.pi.queue[0].text, words, "the steer is what the editor held");
	await s.pi("settle");
	const sent = s.world.copies.filter((copy) => copy.rowId === one && copy.state === "written");
	assert.equal(sent.length, 1, "j1 is written once: the steer did not carry it again");
});

test("a steer that carried the editor goes back into it at Esc: the person's words stay theirs", async (t) => {
	const s = scene(t, "tui");
	await s.job("j1", 1);
	await s.drains();
	await s.pi("type");
	await s.pi("steer");
	await s.pi("esc");
	const typed = [...s.window.pi.editor.typed];
	const words = s.window.pi.editor.text;
	await s.pi("otherSends");
	await s.pi("steer");
	assert.equal(s.window.pi.editor.text, "");
	await s.pi("esc");
	assert.ok(s.window.pi.editor.text.includes(words), "the steer is back in the editor");
	assert.deepEqual(s.window.pi.editor.typed, typed, "as the person's words");
});

test("in the page's pi the person's message during a run is a follow-up or a steer, and a steer is written before the follow-ups", async (t) => {
	const s = scene(t, "rpc");
	await s.pi("type");
	assert.ok(piMoves(s.window).includes("steer"));
	assert.ok(piMoves(s.window).includes("typeBehind"));
	await s.pi("typeBehind");
	await s.pi("steer");
	const before = s.texts().length;
	await s.pi("settle");
	const written = s.texts().slice(before);
	assert.match(written[0], /steered #/);
	assert.match(written[1], /typed behind #/);
});

test("another extension's message sent with no deliverAs during a run is an input and no message", async (t) => {
	const s = scene(t, "rpc");
	await s.pi("type");
	assert.ok(piMoves(s.window).includes("otherRejected"));
	const counts = counted(s.window.window!);
	const before = s.texts().length;
	const queued = s.window.pi.queue.length;
	await s.pi("otherRejected");
	assert.deepEqual(counts, { person: 0, input: 1 });
	assert.equal(s.window.pi.queue.length, queued, "nothing is queued");
	await s.pi("settle");
	assert.equal(s.texts().length, before, "and nothing is written");
});

test("a process that dies takes what its pi kept with it", async (t) => {
	const s = scene(t, "rpc");
	const one = await s.job("j1", 1);
	await s.drains();
	await s.pi("type");
	await s.pi("esc");
	assert.equal(s.copyOf(one).state, "held");
	await s.step(() => kill(s.world, s.window));
	assert.equal(s.copyOf(one).state, "died");
});

test("a turn that a stop named while a terminal's pi held it unstarted, and that Esc then dropped, leaves as cancelled and is not offered again", async (t) => {
	const s = scene(t, "tui");
	const run = await s.job("j1", 1);
	assert.deepEqual(await s.drains(), ["j1#1"]);
	await s.pi("type");
	await s.step(() => {
		s.world.labels.set("stop-1", "stop#1");
		s.world.targeted.add(run);
		s.world.store.append({ ...stopRow("c0", { id: run }, "cli", { pid: 1, instance: "cli", version: "sim" }, s.world.clock), id: "stop-1" });
	});
	await s.drains();
	assert.equal(s.world.copies.find((copy) => copy.rowId === run)?.stopNamed, true, "the stop found pi holding the turn unstarted");
	await s.pi("esc");
	assert.equal(s.world.copies.find((copy) => copy.rowId === run)?.state, "dropped");
	await s.drains();
	assert.deepEqual(s.world.store.list("c0").map((row) => label(s.world, row.id)), []);
	assert.equal(auditedExits(s.world, run)[0], "cancelled");
	await s.step(() => advance(s.world, 3_600_000));
	assert.deepEqual(await s.drains(), []);
	assert.equal(s.world.copies.filter((copy) => copy.rowId === run).length, 1, "the row was handed over once");
});

const CAP_IS_THE_ROWS = "a tool call in a turn a pi-loops custom message started is decided with that row's cap";

test("a turn of ours reaches pi as a custom message: no input event, its words as sent beside a rewriting extension, and its row and cap at message_start", async (t) => {
	const s = scene(t, "rpc", { rewrites: true });
	const counts = counted(s.window.window!);
	const started: Array<{ role?: string; customType?: string; details?: { piLoopsRow?: { id?: string }; cap?: { id?: string; mode?: string } } }> = [];
	const window = s.window.window!;
	const messageStarted = window.messageStarted.bind(window);
	window.messageStarted = (message, now) => {
		started.push(message as (typeof started)[number]);
		messageStarted(message, now);
	};
	const one = await s.job("j1", 1);
	assert.deepEqual(await s.drains(), ["j1#1"]);
	assert.deepEqual(counts, { person: 0, input: 0 }, "pi emits no input for it");
	await s.pi("start");
	await s.pi("write");
	assert.deepEqual(s.texts(), [`[Trigger ${one}] run j1, slot 1.`], "no input handler saw it to rewrite it");
	assert.deepEqual(started.map((m) => [m.role, m.customType, m.details?.piLoopsRow?.id, m.details?.cap?.id, m.details?.cap?.mode]), [["custom", "pi-loops:turn", one, one, "unattended"]]);
	assert.equal(s.copyOf(one).markedAs, one, "and pi persists the details: the entry carries the row's mark");
	await s.pi("settle");
	await s.person(2);
	await s.drains();
	assert.equal(counts.input, 1, "pi emits input for a user message of ours");
	await s.pi("start");
	await s.pi("write");
	assert.equal(s.texts().at(-1), `${REWRITTEN}the person says 2.`);
	assert.equal(s.copyOf("person-2").markLess, true);
});

test("an idle pi can refuse the person's page message without a word, and never a turn of ours", async (t) => {
	const s = scene(t, "rpc");
	await s.job("j1", 1);
	await s.drains();
	assert.ok(piMoves(s.window).includes("start") && !piMoves(s.window).includes("refuse"), "a custom message that asks for a turn gets its run");
	await s.pi("start");
	await s.pi("settle");
	await s.person(2);
	await s.drains();
	assert.ok(piMoves(s.window).includes("refuse"), "a user message can be refused before any run");
});

test("a person row a terminal was rung for goes as a custom message, uncapped: a stop puts nothing of ours into the editor", async (t) => {
	const s = scene(t, "tui");
	await s.person(1);
	await s.pi("type");
	assert.deepEqual(await s.drains(), []);
	await s.pi("settle");
	assert.deepEqual(await s.drains(), ["person#1"]);
	assert.equal(s.window.pi.queue[0].customType, "pi-loops:turn");
	await s.pi("type");
	await s.pi("esc");
	assert.equal(s.window.pi.editor.text, "");
	assert.equal(s.copyOf("person-1").state, "dropped");
	assert.deepEqual(await s.drains(), ["person#1"], "a person's message a stop took out is offered again");
	await s.pi("start");
	await s.pi("write");
	assert.deepEqual(s.window.window!.currentTurn(), { kind: "row", id: "person-1", mode: "attended" }, "the ring vouches for it: its turn is attended");
});

test("the world asks whose turn it is after a turn's message and before the next, and the simulation says so when the answer is not the row's cap", async (t) => {
	const s = scene(t, "rpc");
	const one = await s.job("j1", 1);
	await s.drains();
	await s.pi("start");
	s.world.facts = noFacts();
	piMove(s.world, s.window, "write");
	assert.deepEqual(s.world.facts.toolCalls.map((call) => [call.copy.rowId, call.decidedWith]), [[one, { kind: "row", id: one, mode: "unattended" }]]);
	assert.equal(s.checker.check().violation, undefined);
	s.window.window!.currentTurn = () => ({ kind: "person" });
	s.world.facts = noFacts();
	piMove(s.world, s.window, "settle");
	assert.equal(s.world.facts.toolCalls.length, 1);
	assert.equal(s.checker.check().violation?.invariant, CAP_IS_THE_ROWS);
});

test("the world asks whose turn it is after another extension's message that pi writes behind a turn of ours, and not after a message of the person", async (t) => {
	const s = scene(t, "rpc");
	const one = await s.job("j1", 1);
	await s.drains();
	await s.pi("type");
	await s.pi("otherSends");
	s.world.facts = noFacts();
	piMove(s.world, s.window, "settle");
	const behind = s.world.facts.toolCalls.filter((call) => call.after !== undefined);
	assert.deepEqual(behind.map((call) => [call.copy.rowId, call.after, call.decidedWith]), [[one, "another extension's message", { kind: "row", id: one, mode: "unattended" }]]);
	assert.equal(s.checker.check().violation, undefined);
	await s.job("j2", 2);
	await s.drains();
	await s.pi("type");
	await s.pi("typeBehind");
	await s.pi("otherSends");
	s.world.facts = noFacts();
	piMove(s.world, s.window, "settle");
	assert.deepEqual(s.world.facts.toolCalls.filter((call) => call.after !== undefined), []);
	assert.equal(s.checker.check().violation, undefined);
});
