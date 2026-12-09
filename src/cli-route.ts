
export const LAUNCH_FLAGS = new Set(["web", "tui", "port", "host", "allow-host", "no-open", "no-auth", "loops-dir", "help"]);

export const USAGE_SECTIONS: Record<string, string> = {
	web: "pi-loops [--web", tui: "pi-loops [--web", open: "pi-loops open", upgrade: "pi-loops upgrade", "install-launcher": "pi-loops install-launcher", "uninstall-launcher": "pi-loops uninstall-launcher",
	export: "pi-loops export", import: "pi-loops import", sessions: "pi-loops sessions", inspect: "pi-loops inspect",
	resume: "pi-loops resume", start: "pi-loops start | stop", stop: "pi-loops start | stop", restart: "pi-loops start | stop", status: "pi-loops start | stop",
	abort: "pi-loops start | stop", host: "pi-loops start | stop", pair: "pi-loops pair", recipe: "pi-loops recipe", inbox: "pi-loops inbox", events: "pi-loops events",
};

export function cliRoute(argv: string[]): "launch" | "subcommand" | "help" | "version" {
	const first = argv[0];
	if (first === undefined) return "launch";
	if (first === "--help" || first === "-h" || first === "help") return "help";
	if (argv.length === 1 && (first === "--version" || first === "-v")) return "version";
	if (first.startsWith("-")) return "launch";
	const dashdash = argv.indexOf("--");
	const before = dashdash === -1 ? argv.slice(1) : argv.slice(1, dashdash);
	if (Object.hasOwn(USAGE_SECTIONS, first) && before.some((a) => a === "-h" || a === "--help")) return "help";
	return "subcommand";
}
