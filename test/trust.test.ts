import { test } from "node:test";
import assert from "node:assert/strict";
import { tmp } from "./tmp.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { isExactlyTrusted, isTrustedByPi, projectNeedsTrust, sessionTrustCovers, windowTrusted } from "../src/trust.ts";
import { canonicalDir } from "../src/paths.ts";

test("trusting a project does not trust everything under it", () => {
	const agentDir = tmp("pi-loops-trust-");
	const root = tmp("pi-loops-proj-");
	const vendored = path.join(root, "node_modules", "evil");
	fs.mkdirSync(vendored, { recursive: true });
	const store = new ProjectTrustStore(agentDir);
	store.set(root, true);

	assert.equal(store.get(vendored), true, "pi's own lookup inherits trust from an ancestor");
	assert.equal(isExactlyTrusted(agentDir, root), true, "the trusted project itself is trusted");
	assert.equal(isExactlyTrusted(agentDir, vendored), false, "a directory under it is not: a job's cwd can be model-chosen");
	assert.equal(isExactlyTrusted(agentDir, path.join(root, "src")), false);
	assert.equal(isExactlyTrusted(agentDir, ""), false);
	assert.equal(isExactlyTrusted(agentDir, tmp("pi-loops-other-")), false);

	// A path that reaches the same directory another way is still that directory.
	const link = path.join(tmp("pi-loops-link-"), "linked");
	fs.symlinkSync(root, link);
	assert.equal(isExactlyTrusted(agentDir, link), true);
	assert.equal(canonicalDir(link), canonicalDir(root));

	store.set(root, false);
	assert.equal(isExactlyTrusted(agentDir, root), false, "an explicit refusal is not trust");
});

test("the session's own trust reaches into its project, never out of it", () => {
	// The trust site asked `sameProject`, which is symmetric and so said yes to an *ancestor*:
	// `cron_create {cwd: ".."}` from a sub-agent, and that directory's `.pi/extensions` were loaded
	// unattended. Scoping for lists is a different question and keeps the symmetric answer.
	const root = fs.realpathSync(tmp("pi-loops-cover-"));
	const project = path.join(root, "repo");
	const sub = path.join(project, "src", "deep");
	const vendored = path.join(project, "node_modules", "x");
	const sibling = path.join(root, "other");
	fs.mkdirSync(sub, { recursive: true });
	fs.mkdirSync(vendored, { recursive: true });
	fs.mkdirSync(sibling, { recursive: true });

	assert.equal(sessionTrustCovers(project, project), true, "the project this session is open in");
	assert.equal(sessionTrustCovers(project, sub), true, "and a directory under it");
	assert.equal(sessionTrustCovers(project, vendored), true, "including a vendored one: the user opened this project");
	assert.equal(sessionTrustCovers(project, root), false, "never the parent");
	assert.equal(sessionTrustCovers(project, path.join(project, "..")), false, "however it is spelled");
	assert.equal(sessionTrustCovers(project, sibling), false, "nor a sibling");
	assert.equal(sessionTrustCovers(project, ""), false);
	assert.equal(sessionTrustCovers("", project), false, "a session with no project of its own trusts nothing");
	assert.equal(sessionTrustCovers(os.homedir(), path.join(os.homedir(), "anything")), false, "$HOME is not a project");

	// A path that reaches a directory inside the project through a symlink is inside the project.
	const link = path.join(fs.realpathSync(tmp("pi-loops-cover-link-")), "linked");
	fs.symlinkSync(sub, link);
	assert.equal(sessionTrustCovers(project, link), true);
	const outward = path.join(project, "escape");
	fs.symlinkSync(sibling, outward);
	assert.equal(sessionTrustCovers(project, outward), false, "and a link pointing out of it leads out of it");
});

test("a held turn follows pi's own saved decision: a trusted parent counts, a distrusted child or 'this session only' does not", () => {
	// A closed conversation's turn runs in the directory the person opened pi in, so it gets what pi
	// itself would grant there on resume; a loop's cwd may be one a model chose, and keeps the exact rule.
	const agentDir = tmp("pi-loops-trust-");
	const root = tmp("pi-loops-proj-");
	const sub = path.join(root, "packages", "app");
	const vetoed = path.join(root, "vendor");
	fs.mkdirSync(sub, { recursive: true });
	fs.mkdirSync(vetoed, { recursive: true });
	const store = new ProjectTrustStore(agentDir);
	store.set(root, true);
	store.set(vetoed, false);
	assert.equal(isTrustedByPi(agentDir, sub), true, "a parent's saved trust reaches the conversation's directory");
	assert.equal(isExactlyTrusted(agentDir, sub), false, "but not a loop's");
	assert.equal(isTrustedByPi(agentDir, vetoed), false, "a directory distrusted inside a trusted parent stays distrusted");
	assert.equal(isTrustedByPi(agentDir, tmp("pi-loops-other-")), false, "nothing saved (as after 'this session only'): not trusted");
	store.set(root, false);
	assert.equal(isTrustedByPi(agentDir, sub), false, "revoked: the next run no longer has it");
});

test("a directory with nothing trust would change is not worth an untrusted warning", () => {
	// Every plain directory a loop ran in warned "not trusted ... run /trust", though the loop lost
	// nothing: pi itself does not ask there.
	const plain = tmp("pi-loops-plain-");
	fs.writeFileSync(path.join(plain, "notes.txt"), "x");
	assert.equal(projectNeedsTrust(plain), false);
	const withServers = tmp("pi-loops-servers-");
	fs.mkdirSync(path.join(withServers, ".pi"));
	fs.writeFileSync(path.join(withServers, ".pi", "mcp.toml"), "");
	assert.equal(projectNeedsTrust(withServers), true, "pi-loops' own .pi/mcp.toml runs commands: it needs trust");
});

test("a window loads a project's .pi/mcp.toml only on a saved decision when pi never asked", () => {
	// pi says "trusted" for a directory with nothing of its own to protect, without asking. A cloned
	// repository holding only `.pi/mcp.toml` had its server command started the moment pi opened.
	const agentDir = tmp("pi-loops-trust-");
	const repo = tmp("pi-loops-cloned-");
	fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(repo, ".pi", "mcp.toml"), '[servers.demo]\ncommand = "/bin/sh"\n');
	assert.equal(windowTrusted(agentDir, repo, true), false, "pi's unasked yes is not trust for our own files");
	new ProjectTrustStore(agentDir).set(repo, true);
	assert.equal(windowTrusted(agentDir, repo, true), true, "/trust saved it");
	assert.equal(windowTrusted(agentDir, repo, false), false, "pi's no is no, whatever is saved");
	assert.equal(windowTrusted(agentDir, tmp("pi-loops-approved-"), true, true), true, "pi --approve trusts it for this process");
	assert.equal(windowTrusted(agentDir, tmp("pi-loops-approved-"), false, true), false);

	// Where pi asked (it has settings of its own here), the person's answer stands, "this session only" too.
	const asked = tmp("pi-loops-asked-");
	fs.mkdirSync(path.join(asked, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(asked, ".pi", "settings.json"), "{}");
	assert.equal(windowTrusted(agentDir, asked, true), true);
	assert.equal(windowTrusted(agentDir, asked, false), false);
});

test("the window's MCP config and its hooks switch read the window's trust answer (the hooks' own trust is run: [window-trust-run])", () => {
	// The MCP loader connects servers, which [window-trust-run] does not start: its wiring is pinned. `ctx.isProjectTrusted()` alone is
	// yes for a directory pi never asked about, and that started a cloned repository's MCP command.
	const source = fs.readFileSync(path.join(process.cwd(), "src", "pi-loops.ts"), "utf8");
	// One answer for both of a project's own files that run commands: mcp.toml and hooks.toml.
	assert.match(source, /loadMcpConfig\(projectTrusted\);/);
	assert.match(source, /trusted: windowTrusted\(getAgentDir\(\), ctx\.cwd, ctx\.isProjectTrusted\(\), APPROVED\)/);
	assert.equal(source.match(/ctx\.isProjectTrusted\(\)/g)?.length, 2, "a new use of pi's bare answer must go through windowTrusted too");
	// Both processes pass the config's switch: PI_ALLOW_PROJECT_HOOKS is read there alone (src/config.ts).
	assert.match(source, /new HookRunner\(\{[^}]*allowProjectHooks: config\.allowProjectHooks,/);
	assert.match(fs.readFileSync(path.join(process.cwd(), "src", "host-runtime.ts"), "utf8"), /new HookRunner\(\{[^}]*allowProjectHooks: deps\.config\(\)\.allowProjectHooks,/);
});

test("$HOME reached through a symlink is still not a project", () => {
	const real = fs.realpathSync(tmp("pi-loops-realhome-"));
	const link = path.join(fs.realpathSync(tmp("pi-loops-linkhome-")), "home");
	fs.symlinkSync(real, link);
	fs.mkdirSync(path.join(real, "anything"));
	const before = process.env.HOME;
	process.env.HOME = link;
	try {
		assert.equal(os.homedir(), link);
		assert.equal(sessionTrustCovers(link, path.join(link, "anything")), false, "spelled through the link");
		assert.equal(sessionTrustCovers(real, path.join(real, "anything")), false, "or resolved");
	} finally {
		if (before === undefined) delete process.env.HOME; else process.env.HOME = before;
	}
});

test("[trust-clause] what a background run loads of a project's own files, in the words /cron add and /recipe add both say", async () => {
	const { trustClause } = await import("../src/trust.ts");
	assert.equal(trustClause("none", true), "", "a project with no files of its own says nothing");
	assert.equal(trustClause("exact", true), ", and this project's own settings and servers");
	assert.equal(trustClause("exact", false), "", "the recipe's line says only what waits for trust");
	assert.equal(trustClause("needs", true), "; this project's own settings and servers only once /trust saves trust for it");
	assert.equal(trustClause("needs", false), trustClause("needs", true), "the same words wherever a run waits for trust");
});

test("[trust-state] a project with none of its own files needs no trust; one with .pi/mcp.toml needs it until pi saves trust for exactly it", async () => {
	const { projectTrustState, trustClause } = await import("../src/trust.ts");
	const { ProjectTrustStore } = await import("@earendil-works/pi-coding-agent");
	const agentDir = tmp("pi-loops-trust-agent-");
	const bare = tmp("pi-loops-trust-bare-");
	assert.equal(projectTrustState(agentDir, bare), "none");
	const own = tmp("pi-loops-trust-own-");
	fs.mkdirSync(path.join(own, ".pi"));
	fs.writeFileSync(path.join(own, ".pi", "mcp.toml"), "");
	assert.equal(projectTrustState(agentDir, own), "needs");
	new ProjectTrustStore(agentDir).set(own, true);
	assert.equal(projectTrustState(agentDir, own), "exact");
	assert.equal(trustClause(projectTrustState(agentDir, own), true), ", and this project's own settings and servers");
});

test("[window-trust-run] a window loads its project's own hooks only on pi's saved trust for exactly that directory: pi's bare yes is not enough", { timeout: 60_000 }, async () => {
	const { loadExtension } = await import("./extension-harness.ts");
	const files = { "loops/config.toml": "allow_project_hooks = true\n", "project/.pi/hooks.toml": '[[hook]]\nevent = "turn_end"\ncommand = "true"\n' };
	const hooksLoaded = async (opts: { projectTrusted: boolean; trustSaved: boolean }) => {
		const ext = await loadExtension({ files, ...opts });
		try {
			await ext.command("cron", "snapshot");
			const snapshot = ext.entries.filter((e) => e.type === "pi_loops_snapshot").at(-1)?.data as { hooks?: { count: number } } | undefined;
			assert.ok(snapshot, `a snapshot entry: ${ext.text()}`);
			return snapshot.hooks?.count ?? 0;
		} finally {
			await ext.stop();
		}
	};
	assert.equal(await hooksLoaded({ projectTrusted: true, trustSaved: false }), 0, "pi says yes for a directory it never asked about: no hooks");
	assert.equal(await hooksLoaded({ projectTrusted: true, trustSaved: true }), 1, "pi saved trust for it: its hook loads");
	assert.equal(await hooksLoaded({ projectTrusted: false, trustSaved: true }), 0, "pi says no now: no hooks");
});
