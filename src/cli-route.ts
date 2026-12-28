/**
 * How `pi-loops` reads its first words: whether it launches, runs a subcommand, prints help or its
 * version. src/cli.ts acts on it, and the dangerous-command policy (src/danger.ts) asks it whether a
 * command a run typed would launch the page, rather than keep its own copy of the rule.
 */

/**
 * Flags `pi-loops` reads for itself when launching; everything else is pi's. `port`, `host`,
 * `allow-host` and `no-auth` are claimed only to be refused: the page outlives the command now, so
 * its address lives in config.toml.
 */
export const LAUNCH_FLAGS = new Set(["web", "tui", "port", "host", "allow-host", "no-open", "no-auth", "loops-dir", "help"]);

/** Each subcommand, and the line that starts its section of `CLI_USAGE`. */
export const USAGE_SECTIONS: Record<string, string> = {
	automation: "pi-loops automation",
	web: "pi-loops [--web", tui: "pi-loops [--web", open: "pi-loops open", upgrade: "pi-loops upgrade", "install-launcher": "pi-loops install-launcher", "uninstall-launcher": "pi-loops uninstall-launcher",
	export: "pi-loops export", import: "pi-loops import", sessions: "pi-loops sessions", inspect: "pi-loops inspect",
	resume: "pi-loops resume", start: "pi-loops start | stop", stop: "pi-loops start | stop", restart: "pi-loops start | stop", status: "pi-loops start | stop",
	abort: "pi-loops start | stop", host: "pi-loops start | stop", pair: "pi-loops pair", recipe: "pi-loops recipe", inbox: "pi-loops inbox", events: "pi-loops events",
};

/**
 * Starting a session is the thing you do most often, so bare `pi-loops` does it, and so does
 * anything that begins with a flag — `pi-loops --model x` should mean what `pi --model x` means.
 *
 * A bare word is never passed on, though: `pi-loops exprot` is a typo, and turning it into an
 * argument for pi would start a session and hide the mistake, which is the worst of both.
 *
 * `-h` or `--help` anywhere before a `--` asks how a subcommand works, and asking must not run it:
 * `install-launcher --help` wrote the launcher and `upgrade --help` ran the upgrade. After `--`
 * they are pi's.
 *
 * `--version` alone names this pi-loops; `pi-loops --tui -- --version` still asks pi.
 */
export function cliRoute(argv: string[]): "launch" | "subcommand" | "help" | "version" {
	const first = argv[0];
	if (first === undefined) return "launch";
	if (first === "--help" || first === "-h" || first === "help") return "help";
	if (argv.length === 1 && (first === "--version" || first === "-v")) return "version";
	if (first.startsWith("-")) return "launch";
	const dashdash = argv.indexOf("--");
	const before = dashdash === -1 ? argv.slice(1) : argv.slice(1, dashdash);
	if (Object.hasOwn(USAGE_SECTIONS, first) && before.some((a) => a === "-h" || a === "--help")) return "help";
	// Known or not, a word goes down the subcommand path — which is where the unknown-command
	// message lives, and `web` and `tui` are handled there as launch words.
	return "subcommand";
}
