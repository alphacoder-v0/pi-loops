/**
 * The paths whose change runs the journeys (AGENTS.md, "When each check runs"): what the page and the
 * request engine read, the journeys themselves and the page's parity list. A change that adds a file
 * the page or the request engine reads adds it here. `npm run journey -- --changed <ref>` reads this.
 */
export const JOURNEY_PATHS = [
	"src/pi-loops.ts",
	"src/web/",
	"src/web.mjs",
	"src/page-",
	"src/conversation-rows.ts",
	"src/window-",
	"src/turn-render.ts",
	"src/settle-offer.ts",
	"src/engine.ts",
	"src/requests.ts",
	"test/journey/",
	"docs/web-ui-parity.md",
];

/** The changed files (repository-relative) that call for the journeys. */
export function journeyChanges(files) {
	return files.filter((file) => JOURNEY_PATHS.some((p) => (p.endsWith("/") || p.endsWith("-") ? file.startsWith(p) : file === p)));
}
