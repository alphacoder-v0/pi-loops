import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { extractRelease, latestReleaseTag } from "../release-archive.mjs";
import { copyHeadProduct } from "./boot.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, "../..");

function git(cwd, args) {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${result.stderr}`);
	return result.stdout;
}

/**
 * A disposable checkout whose runtime product is this checkout as it is now and whose whole
 * `test/journey` suite is the release's own. The release's runner can therefore boot head exactly
 * as it boots its own product: `copyHeadProduct` reads the tree it sits in, and no line of the
 * release's journey suite is edited. The tree is a git repository because that runner names and
 * lists its checkout with git.
 */
export function releaseJourneyCheckout({ repo = REPO, tag = latestReleaseTag(repo) } = {}) {
	if (!tag) throw new Error("this checkout knows no release tag; fetch the tags first");
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-loops-release-journeys-"));
	try {
		const release = path.join(root, "release");
		extractRelease(tag, release, repo);
		const suite = path.join(release, "test", "journey");
		if (!fs.existsSync(path.join(suite, "journeys"))) throw new Error(`${tag} has no test/journey suite`);

		const tree = path.join(root, "tree");
		copyHeadProduct("git", tree, repo);
		fs.rmSync(path.join(tree, "test", "journey"), { recursive: true, force: true });
		fs.mkdirSync(path.join(tree, "test"), { recursive: true });
		fs.cpSync(suite, path.join(tree, "test", "journey"), { recursive: true });

		git(tree, ["init", "-q"]);
		git(tree, ["add", "-A"]);
		git(tree, ["-c", "user.name=pi-loops rehearsal", "-c", "user.email=pi-loops-rehearsal@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "rehearsal tree"]);
		return {
			tree,
			tag,
			cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
		};
	} catch (error) {
		fs.rmSync(root, { recursive: true, force: true });
		throw error;
	}
}

/** Run ids through the release's own lanes runner in its rehearsal tree. */
export function runReleaseJourneys(args, options = {}) {
	const made = releaseJourneyCheckout(options);
	try {
		const runner = path.join(made.tree, "test", "journey", "lanes.mjs");
		const result = spawnSync(process.execPath, [runner, ...args], { stdio: "inherit" });
		if (result.error) throw result.error;
		return result.status ?? 1;
	} finally {
		made.cleanup();
	}
}

function usage() {
	console.error("usage: node test/journey/release.mjs [all|J1..J16 ...] [--tag <vX.Y.Z>] [journey flags]\n\nThe first argument that is not --tag must be the journey selection; other journey flags come after it, except --against: the rehearsal always boots this checkout. With no selection, all release journeys run against this checkout.");
}

/** Arguments for the release runner: consume `--tag`, default the selection to all. */
export function releaseJourneyArgs(argv) {
	let tag;
	const args = [];
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--tag") {
			tag = argv[++i];
			if (!tag || tag.startsWith("--")) throw new Error("--tag needs a release tag");
		} else if (argv[i] === "--against") throw new Error("--against compares another ref; the release rehearsal always boots this checkout");
		else args.push(argv[i]);
	}
	if ((!args.length || args[0].startsWith("--")) && !args.includes("--changed")) args.unshift("all");
	return { tag, args };
}

export function main(argv) {
	if (argv.includes("--help") || argv.includes("-h")) {
		usage();
		return 0;
	}
	const { tag, args } = releaseJourneyArgs(argv);
	return runReleaseJourneys(args, tag ? { tag } : {});
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
	try {
		process.exitCode = main(process.argv.slice(2));
	} catch (error) {
		console.error(error?.message ?? error);
		process.exitCode = 2;
	}
}
