// The mutants of the hand-over: pi-loops in the background follows its own copy on disk
// (src/handover.ts and its wiring in src/host.ts, src/host-control.ts, src/cli.ts and the lists
// that print it). Each one is killed by the test its command names, the cheapest that sees it: the
// pure decision in test/handover.test.ts, a module's own test, a scene with real processes in
// test/slow/handover-*.test.ts, and for the rider's wiring test/downstream/handover.sh, the
// one check that waits for the tick. Run them with `node scripts/mutate.mjs handover`; the format
// is in scripts/mutate.mjs.
const H = "src/handover.ts";
const HOST = "src/host.ts";
const CONTROL = "src/host-control.ts";
const CHANNEL = "src/host-control-channel.ts";
const SCENES = "test/slow/handover-scenes.test.ts";
const FAILED = "test/slow/handover-failed-scenes.test.ts";
const LATE = "test/slow/handover-late-scenes.test.ts";
const START = "test/slow/handover-start-scenes.test.ts";
/** A test file, or the tests of it that a regular expression on their names picks. */
const tests = (file, pattern) => ({
	argv: [process.execPath, "--import", "./src/register-pi.mjs", "--test", ...(pattern ? [`--test-name-pattern=${pattern}`] : []), file],
	files: [file],
});
const unit = tests("test/handover.test.ts");
const ensure = tests("test/host-ensure.test.ts");
const takesOver = tests(SCENES, "a newer version on disk takes over");
const checkout = tests(SCENES, "in a checkout is not followed");
const doesNotLoad = tests(FAILED, "does not load");
const foreground = tests(START, "under pi-loops start --foreground");
const hangs = tests(LATE, "hangs before it is ready");
const asksLate = tests(LATE, "asks to take over after it was stopped");
const lastCrash = tests("test/cli.test.ts", "why pi-loops last went away");
/** The check sets its own loops directory and needs the background on, so the two variables every command gets are taken out. */
const byItsTick = { argv: ["env", "-u", "PI_LOOPS_HOST", "-u", "PI_LOOPS_DIR", "sh", "test/downstream/handover.sh"], files: ["test/downstream/handover.sh"] };

const RULE1 = "if (!look || compareVersions(look.version, facts.running) <= 0)";
const BUSY = "if (facts.busy > 0 && now < latest) return";
const PRINT = "lines.push(`${rel}\\t${st.size}\\t${st.mtimeMs}`);";
const NOT_LATE = "return !input.leaving && !input.ended;";
const REFUSES = 'return input.reason === "upgrade" && input.successorTimedOut;';

export default [
	{ id: "01", title: "rule 1: the same version triggers (<= 0 -> < 0)", file: H, find: RULE1, replace: RULE1.replace("<= 0", "< 0"), commands: [unit] },
	{ id: "02", title: "rule 1: a downgrade triggers (<= 0 -> === 0)", file: H, find: RULE1, replace: RULE1.replace("<= 0", "=== 0"), commands: [unit] },
	{
		id: "03",
		title: "the quiet rule removed",
		file: H,
		find: 'if (now - seen.since < QUIET_MS) return { state: next, action: { kind: "settling", version } };',
		replace: "",
		commands: [unit],
	},
	{ id: "04a", title: "the backoff removed", file: H, find: "if (failed && now < retryAt(failed)) return", replace: "if (false && failed && now < retryAt(failed)) return", commands: [unit] },
	{
		id: "04b",
		title: "RETRY_MS index off by one",
		file: H,
		find: "RETRY_MS[Math.min(Math.max(failed.times, 1), RETRY_MS.length) - 1]",
		replace: "RETRY_MS[Math.min(Math.max(failed.times, 1), RETRY_MS.length - 1)]",
		commands: [unit],
	},
	{ id: "05a", title: "busy ignored", file: H, find: BUSY, replace: "if (false && facts.busy > 0 && now < latest) return", commands: [unit] },
	{ id: "05b", title: "DEFER_MAX_MS never ends", file: H, find: BUSY, replace: "if (facts.busy > 0) return", commands: [unit] },
	{
		id: "06",
		title: "asked skips rule 1",
		file: H,
		find: RULE1,
		replace: "if (!look || (!facts.asked && compareVersions(look.version, facts.running) <= 0))",
		commands: [unit],
	},
	{ id: "07a", title: "successorStep takes from a pid it does not succeed", file: H, find: "other.pid !== input.succeeds || ", replace: "", commands: [unit] },
	{
		id: "07b",
		title: "successorStep takes from an equal version",
		file: H,
		find: 'compareVersions(other.version, input.mine) >= 0) return "leave"',
		replace: 'compareVersions(other.version, input.mine) > 0) return "leave"',
		commands: [unit],
	},
	{
		id: "08a",
		title: "successorStep answers take for a foreground parent",
		file: H,
		find: 'return other.managed === "foreground" && input.parent === other.pid ? "ready" : "take";',
		replace: 'return "take";',
		commands: [unit],
	},
	{
		id: "08b",
		title: "successorStep answers ready for a process that is not its parent",
		file: H,
		find: 'other.managed === "foreground" && input.parent === other.pid ? "ready"',
		replace: 'other.managed === "foreground" ? "ready"',
		commands: [unit],
	},
	{
		id: "09",
		title: "the claim step skips makeWay",
		file: HOST,
		find: "\t\tawait makeWay(dir, old, { myVersion: PI_LOOPS_VERSION });\n",
		replace: "",
		commands: [takesOver],
	},
	{
		id: "10",
		title: "the old process leaves right after it starts the successor",
		file: HOST,
		find: "\tsuccessor = started;\n}",
		replace: "\tsuccessor = started;\n\tleave(0);\n}",
		commands: [doesNotLoad],
	},
	{
		id: "11a",
		title: "hostCommand does not set PI_LOOPS_SUCCEEDS",
		file: CONTROL,
		find: "\t\tenv.PI_LOOPS_SUCCEEDS = String(opts.succeeds);\n",
		replace: "",
		commands: [ensure],
	},
	{
		id: "11b",
		title: "hostCommand does not remove an inherited PI_LOOPS_SUCCEEDS",
		file: CONTROL,
		find: "\tdelete env.PI_LOOPS_SUCCEEDS;\n",
		replace: "",
		commands: [ensure],
	},
	{
		id: "11c",
		title: "a successor keeps PI_LOOPS_HOST_MANAGED of the process it replaces",
		file: CONTROL,
		find: "\t\tdelete env.PI_LOOPS_HOST_MANAGED;\n",
		replace: "",
		commands: [ensure],
	},
	{
		id: "12",
		title: "the record is not removed on exit 75",
		file: HOST,
		find: "\tif (code !== 0 && code !== HANDOVER_EXIT) return;",
		replace: "\tif (code !== 0) return;",
		commands: [foreground],
	},
	{
		id: "13",
		title: "runInForeground does not start again on 75",
		file: "src/cli.ts",
		find: "\t\t\t\tif (foregroundRestarts(code, Date.now() - began)) return run(pid);\n",
		replace: "",
		commands: [foreground],
	},
	{
		id: "13b",
		title: "a child that left at once is started again",
		file: H,
		find: "return code === HANDOVER_EXIT && livedMs >= FOREGROUND_MIN_MS;",
		replace: "return code === HANDOVER_EXIT;",
		commands: [unit],
	},
	{
		id: "14a",
		title: "the rider newer-copy is not listed",
		file: "src/ticker.ts",
		find: '"heartbeat", "channel-heal", "newer-copy"] as const;',
		replace: '"heartbeat", "channel-heal"] as const;',
		commands: [tests("test/ticker.test.ts")],
	},
	{
		id: "14b",
		title: "the rider newer-copy does nothing",
		file: HOST,
		find: '"newer-copy": (now) => { considerHandover(now, false); },',
		replace: '"newer-copy": () => {},',
		commands: [byItsTick],
	},
	{
		id: "20",
		title: "a start that has not claimed removes the control socket on its way out",
		file: HOST,
		find: "\tif (claimed) {\n\t\ttry {\n\t\t\tpage?.close();",
		replace: "\tif (true) {\n\t\ttry {\n\t\t\tpage?.close();",
		commands: [tests(START, "stopped before it has taken over")],
	},
	{ id: "21", title: "the background checks no floor of pi", file: HOST, find: "if (tooOld) throw new Error(tooOld);\n", replace: "", commands: [doesNotLoad] },
	{
		id: "22",
		title: "the failure line says the exit status, not the successor's own error",
		file: H,
		find: "\tif (said) return previewRedacted(said, WHY_MAX);\n",
		replace: "",
		commands: [unit],
	},
	{
		id: "23",
		title: "the new background does not say the hand-over to the windows",
		file: HOST,
		find: "if (succeeds !== undefined) host.notice(handedLine(PI_LOOPS_VERSION, tookOverFrom?.version));\n",
		replace: "",
		commands: [takesOver],
	},
	{
		id: "24",
		title: "a start does not look for a person's stop after its claim",
		file: HOST,
		find: 'if (readUiPrefs(dir).host === "stopped") {\n\tlog("pi-loops was stopped by hand while it started; leaving");',
		replace: 'if (false) {\n\tlog("pi-loops was stopped by hand while it started; leaving");',
		commands: [tests(SCENES, "stop during the hand-over")],
	},
	{
		id: "26",
		title: "reapLeft does not look again",
		file: "src/page-children.ts",
		find: "this.reaped = Promise.all([this.reaped, this.reap()]).then(() => undefined);",
		replace: "this.reaped = Promise.all([this.reaped]).then(() => undefined);",
		commands: [tests("test/page-children.test.ts", "looks again")],
	},
	{
		id: "27",
		title: "the handover op is not answered",
		file: CHANNEL,
		find: '\t\t\t\tif (req.op === "handover" && handlers.handover) return { ok: true, handover: handlers.handover() };\n',
		replace: "",
		commands: [tests("test/host-channel.test.ts", "handover is answered")],
	},
	{
		id: "28a",
		title: "pi-loops status does not print the hand-over line",
		file: CHANNEL,
		find: '\t\t...(s.handover ? [`  ${s.handover.failed ? "! " : ""}${line(s.handover.line)}`] : []),\n',
		replace: "",
		commands: [tests("test/host-channel.test.ts", "hand-over that waits or failed after the version line")],
	},
	{
		id: "28b",
		title: "the Background view does not print the hand-over line",
		file: "src/page-server.ts",
		find: "</p>${handover}</header>",
		replace: "</p></header>",
		commands: [tests("test/page-server.test.ts", "hand-over that waits or failed under its header")],
	},
	{
		id: "33",
		title: "the handover op looks as the tick does, not as asked",
		file: HOST,
		find: "handover: () => considerHandover(Date.now(), true),",
		replace: "handover: () => considerHandover(Date.now(), false),",
		commands: [takesOver],
	},
	{ id: "34a", title: "the print ignores a file's size", file: H, find: PRINT, replace: "lines.push(`${rel}\\t${st.mtimeMs}`);", commands: [unit] },
	{ id: "34b", title: "the print ignores a file's time", file: H, find: PRINT, replace: "lines.push(`${rel}\\t${st.size}`);", commands: [unit] },
	{
		id: "34c",
		title: "the print ignores pi's version",
		file: H,
		find: 'lines.push(`pi\\t${piDir ? (manifestVersion(path.join(piDir, "package.json")) ?? "") : ""}`);',
		replace: "",
		commands: [unit],
	},
	{
		id: "35",
		title: "a changed print does not start the quiet wait again",
		file: H,
		find: "const seen = state.seen?.print === look.print ? state.seen : { print: look.print, since: now };",
		replace: "const seen = state.seen ?? { print: look.print, since: now };",
		commands: [unit],
	},
	{
		id: "36",
		title: "a failure of one version holds back the next",
		file: H,
		find: "const failed = state.failed?.version === version ? state.failed : undefined;",
		replace: "const failed = state.failed;",
		commands: [unit],
	},
	{
		id: "37",
		title: "makeWay says the old process left while it is still there",
		file: CONTROL,
		find: "\treturn !(still && hostServiceAlive(still));\n}",
		replace: "\treturn true;\n}",
		commands: [tests("test/host-control.test.ts", "makeWay asks")],
	},
	{
		id: "38",
		title: "a start that throws before its claim is counted as a crash of the background",
		file: HOST,
		find: "\tif (claimed) {\n\t\ttry {\n\t\t\trecordCrash(",
		replace: "\tif (true) {\n\t\ttry {\n\t\t\trecordCrash(",
		commands: [tests(START, "throws before it has taken over")],
	},
	{
		id: "39a",
		title: "a successor that hangs is never stopped",
		file: HOST,
		find: '\t\tsignal("SIGTERM");\n',
		replace: "",
		commands: [hangs],
	},
	{
		id: "39b",
		title: "a successor stopped for being late is said to have ended by a signal",
		file: HOST,
		find: "\t\tstarted.timedOut = true;\n",
		replace: "",
		commands: [hangs],
	},
	{ id: "40", title: "a late successor is stopped also when the old process is leaving", file: H, find: NOT_LATE, replace: "return !input.ended;", commands: [unit] },
	{ id: "41", title: "a successor that has ended is signalled", file: H, find: NOT_LATE, replace: "return !input.leaving;", commands: [unit] },
	{ id: "46a", title: "a successor stopped for being late makes the old process leave", file: H, find: REFUSES, replace: "return false;", commands: [unit] },
	{ id: "46b", title: "a person's stop is refused while a late successor is being stopped", file: H, find: REFUSES, replace: "return input.successorTimedOut;", commands: [unit] },
	{
		id: "46c",
		title: "the control channel does not ask the process whether it leaves",
		file: CHANNEL,
		find: "\t\t\t\t\tif (handlers.leaves && !handlers.leaves(reason)) return { ok: true, note: NOT_LEAVING };\n",
		replace: "",
		commands: [tests("test/host-channel.test.ts", "refuses to leave answers not leaving")],
	},
	{
		id: "46d",
		title: "the old process refuses no request to make way",
		file: HOST,
		find: "\t\tif (successor && refusesLeave({ reason, successorTimedOut: successor.timedOut })) {\n",
		replace: "\t\tif (false) {\n",
		commands: [asksLate],
	},
	{
		id: "46e",
		title: "makeWay waits for a process that refused to leave",
		file: CONTROL,
		find: "\tif (upgradeAnswered?.ok && upgradeAnswered.note === NOT_LEAVING) return false;\n",
		replace: "",
		commands: [tests("test/host-control.test.ts", "refuses to leave")],
	},
	{
		id: "39c",
		title: "a successor that ignores the stop is never ended",
		file: HOST,
		find: '\t\t\tsignal("SIGKILL");\n',
		replace: "",
		commands: [hangs],
	},
	{
		id: "42",
		title: "pi-loops status never says the last crash",
		file: "src/cli.ts",
		find: "const last = why ? undefined : recentCrashReason(spawns, Date.now());",
		replace: "const last = undefined;",
		commands: [lastCrash],
	},
	{
		id: "43",
		title: "a crash is said for ever",
		file: CONTROL,
		find: "return age >= 0 && age < CRASH_SAID_MS ? log.lastError : undefined;",
		replace: "return log.lastError;",
		commands: [lastCrash],
	},
	{
		id: "44a",
		title: "a newer version in a copy that is not followed is started",
		file: H,
		find: '\tif (!facts.follows) return { state: {}, action: { kind: "not-followed", version } };\n',
		replace: "",
		commands: [unit],
	},
	{
		id: "44b",
		title: "a copy that is not under node_modules is followed",
		file: H,
		find: '\tif (!path.resolve(packageDir).split(path.sep).includes("node_modules")) return false;\n',
		replace: "",
		commands: [unit],
	},
	{
		id: "44c",
		title: "a copy with a .git entry is followed",
		file: H,
		find: '\t\tfs.lstatSync(path.join(packageDir, ".git"));\n\t\treturn false;',
		replace: '\t\tfs.lstatSync(path.join(packageDir, ".git"));\n\t\treturn true;',
		commands: [unit],
	},
	{
		id: "44d",
		title: "the background follows every copy",
		file: HOST,
		find: "follows: followsCopy(PACKAGE_DIR),",
		replace: "follows: true,",
		commands: [checkout],
	},
	{
		id: "45",
		title: "PI_LOOPS_SUCCEEDS is read as any number",
		file: H,
		find: "return value !== undefined && /^[1-9]\\d*$/.test(value) ? Number(value) : undefined;",
		replace: "return value && Number(value) > 0 ? Number(value) : undefined;",
		commands: [unit],
	},
];
