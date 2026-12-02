# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Any developer who uses pi, the coding agent, on a machine of their own. They install pi-loops from
npm into pi and run their own loops on their own projects. The page must make sense to a person who
opens it for the first time, not only to the person who wrote the loops.

The page is used in four situations, and all four are primary:

- At the desk, as a replacement for pi's terminal window: a person talks to pi in the browser, with
  the same capabilities as the terminal.
- Back after time away: a person reads what the loops found, claims or dismisses findings, and
  answers the questions that background runs asked.
- On a phone, after pairing: a person checks progress, approves a call, or handles one finding.
- Watching the background work: which loops run, which failed, and what automation spent.

## Product Purpose

pi-loops is an automation layer for pi, shipped as a plain pi extension that patches nothing in pi.
A loop wakes up on a clock or a condition, runs a fresh sub-agent with the notes its last run left,
and files what it found in an inbox. The person reads findings when they choose, and claims the ones
worth acting on; the loop that found one acts on it in the background. The work continues after pi
closes.

Success: work that should happen while nobody watches does happen, and what reaches the person is
what changed, in a place they read on their own schedule, never an interruption in the middle of a
conversation.

## Positioning

- The run happens in a sub-agent that never touches the person's conversation.
- Results wait in an inbox, where a line can be claimed, rather than in a log nobody opens.
- Each run starts from the notes of the last run, so it reports what changed, not everything.
- The browser page is an alternative to the terminal, not a lesser chat box beside it.
  `docs/web-ui-parity.md` is the gate: a release keeps every line or says which one it held, and why.

## Operating Context

- The page is served by pi-loops on `127.0.0.1:4173`, behind a token, an Origin check and pairing
  for other devices. `pi-loops` opens it in a browser when the person is at a local terminal.
- The same actions exist in three places: pi's terminal (`/cron`, `/inbox`, `/triggers`, `/goal`),
  the `pi-loops` command line, and the page. The three use the same words for the same things.
- Recipes (`recipes/`) package ways of running a project on loops: `issue-loop`, `autoresearch`,
  `daily-digest`, `pr-watch`, `ci-sweeper`, `deps-sweeper`, `changelog-draft`, `ecosystem`.
- Terminology is fixed in `CONTEXT.md` (job, loop, run, lease, viewer, finding, and others).

## Capabilities and Constraints

- Behaviour is specified in `docs/` and pinned by tests. A message a person has learned to
  recognise is an interface: wording, caps and failure modes do not change casually.
- No runtime dependencies. The page is one plain browser script (`src/web/page.js`) and one
  stylesheet (`src/web/page.css`), inlined into `src/web.mjs`. No framework, no build step, no CDN,
  no external fonts.
- Anything added to the page gets a line in `test/web-page.test.ts`. An affordance added to the page
  gets a line in `docs/web-ui-parity.md`; one removed moves to its "held" section with the reason.
- Light and dark themes both ship.

## Brand Commitments

- Name: pi-loops, lower case.
- Copy speaks of "pi-loops" or "in the background". It never names a host, daemon or service process.
- Copy describes pi-loops on its own terms and never compares it with, or names, a reference product.
- The page, the terminal commands and the command line use one vocabulary; the source of a queued
  item is named in the words `/cron queue` uses.
- Voice: plain, exact and calm. A line says what happened and what the person can do next.

## Evidence on Hand

- `docs/screenshot.png`: the page with a decision and two findings beside a conversation.
- `README.md` and `README.zh-CN.md`: real examples of loops, inbox output and commands.
- No testimonials, user counts or benchmarks exist. Do not invent them.

## Product Principles

1. Never interrupt. Background results wait in the inbox; the conversation is the person's.
2. Parity with the terminal. A person loses no capability by using the page instead of pi's window.
3. Words are interface. The same thing has the same name everywhere, and a learned message keeps
   its wording.
4. Say what happens, only what happens. A line promises nothing the system does not do.
5. Respect the person's attention and money: show failures and spend plainly, and report what
   changed rather than everything.
6. Calm, not anxious. The person should be able to stay in flow. Something new is marked with a
   dot, not an unread count; a number that grows while the person works is pressure, not
   information. Nothing on the page counts down: an answer goes at the press, and the press is the
   confirmation.

## Accessibility & Inclusion

- Input methods: Enter while an IME is composing (Chinese, Japanese, Korean) picks a candidate and
  never sends.
- Touch: on a coarse pointer, controls are at least 40px tall; the phone header's buttons are 44px.
- The font stacks cover CJK text in both the UI face and the monospace face.
