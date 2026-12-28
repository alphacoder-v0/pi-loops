# Changelog

All notable changes to pi-loops are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow SemVer.

## [0.30.0] - 2026-12-28

### Removed

- **Breaking change.** Loops no longer have a `wake_me` tool. To request a follow-up, start the
  action of a recurring stateful loop with `/skill:loop-follow-up` and say when and what to check.
  The loop needs permission to use Bash and the matching `pi-loops` launcher on PATH.
  Include a UTC offset or `Z` when you specify a date. In a terminal,
  `pi-loops automation wake 'in 20m' 'Check the build'` only validates a draft.
  See [how a loop wakes itself](docs/loops.md#a-loop-wakes-itself).

### Added

- Run `pi-loops automation list --json` to inspect this project's scheduled jobs and trigger rules.
  In a terminal, [`pi-loops automation propose '<json>'`](docs/cli.md#automation) validates a draft.
  In a saved interactive chat, the updated extension lets the scheduling skill submit the draft
  through Bash for your approval.
- Enter `/new-trigger --json {"condition":"A build finishes","action":"Show the result"}`
  in a saved interactive chat to propose a rule without a model call. It stays disabled until you approve it.
- A stateful recipe job can [watch a public version number](docs/recipes.md#compare-a-public-number)
  with `tools = ["read"]` and `prompt = "@file-change VERSION #.#.#"`. Each scheduled check runs
  without a shell or a model. The first valid reading sets the baseline. The inbox shows changes.
  To switch the original `version-watch` example to this check, enter
  `/cron set version-watch --prompt "@file-change VERSION #.#.#"` in pi.
- All eight bundled recipes now include skills you can call directly. After upgrading, restart pi
  and run `/recipe update <name>` for each installed recipe. Existing jobs keep their prompts.
  Open a fresh session in the trusted project. With `daily-digest` installed and the new `pi-loops`
  on PATH, try `/skill:daily-digest health` for a local check through Bash.

### Changed

- If a stateful loop's action starts with `/skill:name` and the skill is unavailable,
  the run stops before it calls the model.
- Starter cards in the browser no longer show an estimated daily price.

### Fixed

- The pull request monitor reads all pages and verifies whether each missing pull request
  was closed or merged before it drops that number from its notes. It needs an authenticated
  `gh` that supports `api --paginate --slurp`.
- New background sessions can find a skill added beside an existing task in a nested directory.
- A file comparison rejects a command gate before the command can run. During a failure streak,
  the automation list shows the last recorded error even while the next run waits.
- When the browser refreshes the Loops panel, controls such as **Run** and **Pause** keep keyboard focus.

## [0.29.2] - 2026-12-23

### Added

- Use `at 6pm` or `at 18:30` to run a job once at the next matching local time.
  If that time has passed today, the job runs tomorrow. When you add the job,
  pi-loops shows the date and time it chose.

### Changed

- In the browser inbox, select **Ask pi to investigate** or **Dismiss…** directly on a **News** card.

## [0.29.1] - 2026-12-22

### Added

- Use `daily at 6pm` or copy a one-time schedule such as `once 2027-01-07 18:00` from the
  Loops panel. Both use local time.
- Run `pi-loops recipe show <name>` to see when a recipe is useful.

### Changed

- When you approve a finding in the browser or terminal, pi-loops asks the background
  process to check the queue immediately. The usual limit on active runs still applies.
- Include a time with `at`, for example `at 2027-01-07T18:00`. The form
  `at YYYY-MM-DD` now gives an error because it used to select midnight UTC.
- A recipe manifest with an unknown key now reports the key and lists the valid choices.

### Fixed

- `/cron add daily 18:30 check the build` schedules the job for 18:30 and keeps
  `check the build` as the prompt. If the prompt starts with a time, quote the schedule.
- In **Loops**, clicking **Answer** just before the proposal appears now opens the card
  when it arrives. The drawer respects the reduced motion setting. Screen readers can
  identify the message field, the search field and the queue buttons that show only icons.
- When you add a recipe again, files that still match the saved original receive
  changes from the source. The installer keeps local edits by default and can still
  update the autonomy level.
  For a local recipe, `pi-loops recipe add` now shows its path in the next command.

## [0.29.0] - 2026-12-21

### Added

- Open **Loops → Automation queue**, **Background** or `/cron queue` to see which tasks are
  running, each waiting task's position and how long it has waited. Cancel a waiting run with
  `/cron queue cancel <run_id>`. For a pending answer, use the Inbox. Cancellation leaves
  the job and its next scheduled run in place. Stop an active background run with
  `/cron stop <run_id>`, a turn in an open chat with Esc, or a goal evaluation with `/goal pause`.
- If a loop is waiting, click **Run** or use `/cron run <job>` to keep its place. Repeated
  clicks still run the check once. Each chat that asked receives one result card. Cancelling
  the wait cancels that check for all of them.
- Use schedules such as `weekdays 09:00`, `every Monday at 5pm`, `每天下午3点` and
  `周末晚上8点半`. You can also use intervals such as `every half hour` and `每2天`.

### Changed

- All windows and background processes that use the same `PI_LOOPS_DIR` share one persistent
  automation queue. The default limit changes from three per process to one across those
  processes. Set `max_active_runs` under `[queue]` in `config.toml` to allow more.
  Ordinary chat messages use their own queue. Clearing chat messages leaves automation in place.
- With a valid `[queue]` section, a stateful loop can queue one more run when it comes due
  while active. Later ticks join that wait. Without the section, the loop skips and counts
  overlapping ticks.
- After a crash, another process can recover a run once its lease expires and the original
  process has exited. Check for prior results before repeating an external action such as
  sending a message.

### Fixed

- A Chinese schedule that specifies a time now uses that time. An invalid time such as
  `每天25点` gives an error. A watch card no longer describes uneven gaps between runs as
  a fixed interval.

### Removed

- `[cron] max_concurrent_runs` no longer sets a limit. A startup warning shows the current
  limit if the old key is present. Remove that line from `config.toml`. You can keep
  `[cron] catch_up` as it is.

## [0.28.2] - 2026-12-21

### Fixed

- A loop can use its own long notes without an approval for each file operation. This includes
  `head`, `tail`, `wc -l`, pipelines and redirects in Bash. The loop gets instructions for the
  tools it can use. The whole command still goes through the danger checks. Forced recursive
  removal, other loops' notes and private records remain protected (#819, #831).
- On upgrade, pi-loops retires pending questions about a loop's own notes when the full command
  no longer needs approval. This frees the slots without running the command or recording an answer.
  Changing only the time limit cannot duplicate a question or bypass a refusal. A yes still applies
  to the exact input. The loop can see the reason for a recent refusal (#832).
- If the previous short notes cannot be read, the run fails before calling the model. If you stop
  a run during its check, it keeps the previous notes and sends no findings from that reply (#833).
- A loop saves its result locally before it sends findings to the inbox and replaces the short notes.
  If delivery fails, `/cron runs` shows `delivery pending`. The loop can retry after a minute,
  even after a restart, without another model call. Wait for delivery before a downgrade (#833).
- At the same pi-loops version, a window requests a background runtime upgrade only when it can
  point to a matching installation. If the same run keeps returning to the queue during restarts,
  retries slow down after the first return. The third return prompts one notice. The loop stays
  enabled (#818, #830).
- The next run shown for a loop accounts for a pause after repeated failures. Clock schedules such
  as `*/15 * * * *` read as “every 15 min” (#801, #811).

### Changed

- In the browser, **Describe your own…** appears before the starter cards. Once a starter request
  is accepted, **Add** stays disabled for that page session. Setting up a watch clears the input.
  Cancelling a watch refreshes the list (#797, #799, #800, #803).
- The empty inbox and the recipe installation receipt explain where findings go. A proposal that
  still needs your answer in the conversation keeps the inbox from showing an all-clear
  (#798, #806, #810).
- **Background** lists rules across projects. A loop card shows the command to remove the loop
  in the terminal. **Run** shows whether the request was accepted. Run feedback uses the loop name
  or a short ID (#802, #804, #814, #817).
- The goal bar shows how many continuations the goal has used out of its limit while it runs.
  Long continuation messages fold in the conversation. A pause at the limit tells you how to
  resume, once (#805, #807, #820).
- Dialogs show the full text of each choice and omit empty message boxes. **Save** shows the
  location of the exported conversation and links to it when the page can open the file.
  Blocked notifications point to the browser's site settings (#808, #809, #812, #813).

## [0.28.0] - 2026-12-17

### Added

- While a goal is active, the page shows its condition, its status and what to do next above the composer
  of the conversation that holds it, in the terminal's words. Before, a goal that waited on you said so
  only in a feed row that scrolled away, or in the Loops rail, which on a phone is another tab away. The
  line is read only. The rail's goal box shows its detail as separate lines (#779).
- A rule's row on the page has **Pause** when the rule is on and **Resume** when a person turned it off,
  as a loop's row does. They do what `/triggers disable` and `/triggers enable` do. **Remove** stays in
  the terminal, because the page deletes nothing. When a press is refused, the row says why (#790, #795).

### Changed

- Chat shows the one line that names what waits in the Inbox, such as a risky command or a failing loop,
  at every window width. Before, only a phone showed it (#776).
- Consecutive failures of one loop with the same error share one row in the page's activity list, with a
  count and the time and details of each run. A run that has an Inbox card keeps its own row (#778).
- The install confirmation of a recipe starts with what the recipe gets you and with each job's schedule
  and first run. The file paths, the exact `/cron add` lines, the forbidden list, the budget and the
  preflight follow. The receipt after a yes has the same order (#785).
- A line under the starter cards says that they are recipes and points to the full list (#786).
- `/goal` with no goal says what a goal is, gives an example condition and names the limit on
  continuations. Before, it showed only the syntax (#789).
- The receipt of a rule, and its line when it is set up, say when the rule fires ("fires when the build
  lands") (#781).
- The page names its buttons in sentence case: **+ New conversation**, **Run**, **Send**, **Discard**
  (#777).
- The pairing page says "Checking code…" while it checks a code. When a code is refused, it explains how
  to get a new code and keeps the form ready. It says that a code lasts up to ten minutes, and it fits a
  narrow screen (#775).

### Fixed

- A yes from the page says which run picks the answer up in the background, in the terminal's words.
  Before, it said "Running in the background", but up to thirty seconds could pass before anything ran
  (#793).
- An Inbox card that moves to Handled after you answer it keeps **Open the run**. Before, the button went
  away when the answer was accepted (#792).
- After you answer an Inbox card in a long inbox, the page keeps the card's receipt in view while the card
  moves to Handled. Later refreshes do not scroll the page (#791).
- An answered proposal's receipt shows under Handled, not under Needs you. Needs you holds only what still
  waits (#783).
- A yes in a dialog in a long conversation scrolls to the outcome at the bottom, as a send does. A no or
  Esc leaves the page where it was (#784).
- **Open the run** shows what the run told you. Before, for a loop whose whole answer was its Inbox
  filing, the window showed the raw `<inbox>` and `<loop-state>` tags. `/cron trace` changes the same way
  (#787, #794).
- In a project with no loop and no rule, an active goal keeps the Loops rail and the phone's Loops tab,
  where its goal box is (#788).
- After `/goal clear`, the page no longer shows a goal box for the cleared goal (#780).
- The **Newer** button above the composer no longer covers the goal line or another status line above
  the composer. A long word in a status line wraps instead of widening the page (#779).

## [0.27.3] - 2026-12-14

### Changed

- Internal only: the command handlers, the page and its server, the CLI, the run engine and the answer paths are
  split into smaller functions. What pi-loops accepts, refuses, asks about, runs and shows does not change.

## [0.27.2] - 2026-12-11

### Fixed

- On Windows, the launcher is written for every shell a person types `pi-loops` in: `pi-loops.cmd`
  for cmd and PowerShell, and the extensionless `sh` launcher beside it for Git Bash. Before, a
  fresh install wrote only `pi-loops.cmd`, so Git Bash answered `pi-loops: command not found`;
  only a shell launcher written by an older release still worked. With neither `~/.local/bin` nor
  `/usr/local/bin` on `PATH`, the launcher now goes beside the `pi` command itself, so the first
  Windows install needs no extra PATH setup. A launcher in a single executable application's pi
  finds `node.exe` on Windows instead of looking only for a file named `node`. The first write
  refuses a dangling link there, as it already did on Linux and macOS. Upgrade also reads the npm
  install root correctly on Windows, so an install that was not exactly pinned is not pinned by
  upgrading it.
- On Windows, a launcher of ours already on `PATH` is the one that repair and uninstall act on,
  even after pi has moved. With none of ours, an existing `pi-loops` command on `PATH` (including a
  `.exe`, `.com`, `.bat` or `.ps1`) is not shadowed: no launcher is written. Only a file named `pi`,
  `pi.cmd` or `pi.exe` marks pi's own directory, not a folder with that name.
- A launcher records a node or package path that contains `$` or a backtick correctly. Before, the
  `sh` launcher let the shell expand them, so it could not find its package. Launchers written by
  older releases are still read.

### Changed

- `install-launcher` does not replace a `pi-loops` that pi-loops did not write, or one that runs
  another copy of pi-loops still on disk, on any platform. It says whose it is and exits 1, as the
  automatic write and `uninstall-launcher` already did. Before, the explicit command overwrote it.
  Inside pi, `/pi-loops install-launcher` no longer asks a question whose yes would be refused.

## [0.27.1] - 2026-12-11

### Changed

- Internal only: the command checks, flag and request parsing, schedule reading, run decisions and
  status lines are split into smaller functions. What pi-loops accepts, refuses, asks about, runs
  and shows does not change.

## [0.27.0] - 2026-12-10

### Changed

- **+ Watch for…** and **Describe your own…** on the page follow the project picker, as **+ New**
  does. With another project picked, they start a new conversation in that project and open the
  Watch for… box there. Before, the sentence went to the open conversation, and its watch was set
  up in that conversation's project. The box now names the project under the field (#490).
- On a phone, Chat shows one line at its top while the inbox has something that needs you, such as
  *A risky command waits in Inbox ›* or *release-watch is failing — Inbox ›*. It names the most
  important item without a count, and a tap opens the Inbox. Before, only an 8 px dot on the Inbox
  tab said it. News alone still shows only the dot (#479).
- A page opened with no pane in its address stays on the conversation. Before, it moved home by
  itself the first time the inbox had something new. The Inbox dot still says that something waits
  (#452).
- At home on a wider window, the Loops rail starts put away behind one line, such as
  `3 loops · 1 failing`. Select it, or the rail's Loops button, to open the rail; home remembers the
  choice apart from the conversation's. Failing loops, pauses and proposals already reach the inbox,
  so the rail no longer competes with it (#467).
- A watch proposed in another conversation of the project waits in the page's inbox under Needs
  you, as the card that conversation shows, with Set it up and Cancel. Before, only the conversation
  that proposed it drew a card, and Loops showed an inert `proposed` row. A proposed loop or rule in
  Loops now has Answer, which goes to its card (#465).
- A tool approval that waits in the page's inbox has a **Risky command** label and a red edge, says
  that Yes runs the command once as written, and is listed before the other decisions. Before, it
  looked like any recommendation, and a newer one pushed it down. Yes stays one click (#466).
- A watch proposal says its choices in plain words, the same in the terminal and on the page:
  *Set it up in the background*, *Set it up, checked first* and *Set it up in this conversation*; a
  rule's choices end in *once* or *every time*. Its rows say *When* and *What it does*. On the page,
  each choice under Other… has one line that says where results appear, whether a checker reviews
  them first, and whether a rule acts once or every time. A daily or one-time watch shows its next
  run like the page's other times, such as `tomorrow 09:00`, and a watch that repeats every few
  minutes no longer shows a next run before you answer. The receipt reads *Set up in the
  background*. A card drawn before the update still answers in its old words (#471).
- The project picker now scopes the whole page. The Loops rail and its actions, its today line, the
  failing-loop and paused notes, and home's Loops line show the chosen project, and the rail names it
  when it is not the open conversation's. Opening a conversation, or its Chat, moves the picker to
  that conversation's project. Before, they showed the open conversation's project beside another
  project's Inbox (#473).
- An empty inbox on the page says that nothing needs you, which loop is watching and when it runs
  next, such as `Nothing needs you. daily-digest is watching · next tomorrow 09:00.` With several
  loops it counts them. A project with no loop says `Nothing is watching yet`, or shows the
  starters. Before, an empty inbox was blank, the same as a project with nothing set up (#484).

### Fixed

- Between 761 and 1100 px, the Loops drawer could be shut only with a click on the dimmed page, and
  home's Loops line said the drawer was shut while it was open. Now Escape shuts the drawer, and a
  second press of the line shuts it too. The focus moves into the drawer when it opens and goes back
  to the control that opened it when Escape or the line shuts it. The line says whether the drawer
  is open (#485).
- An approval for a call with no command, such as `cron_remove`, said **Risky command** and offered
  **Yes, run it once** on the page. It now says **Risky action**, "Yes allows this action once, as
  written." and **Yes, allow it once**. A shell command keeps its wording (#477).

- Between 761 and 1100 px, Open the loop on a failing loop's line opened the card inside the shut
  Loops drawer, so nothing seemed to happen. It now opens the drawer at that card and moves the focus
  there. The rail's Loops button no longer says the drawer is open while it is shut (#474).
- A loop that failed run after run, enough for the scheduler to back it off, was said only on its
  row in Loops: an inbox with no card read as all clear. The inbox now says it at its top, with the
  loop's last error and Open the loop, and lights the Inbox dot and the tab title. A single failed
  run does not, and the next run that works clears it (#464).
- In the dark theme, a starter's `≈ $N/day` cost chip had a contrast of 3.7:1, below what 11 px text
  needs. The chip now uses the secondary buttons' ink and reads at 7:1 in the dark theme and 8.7:1
  in the light theme (#483).

## [0.26.0] - 2026-12-09

### Changed

- A loop row on the page says "no findings in the last 12 runs", not "quiet ×12", which the page
  did not explain. `/cron` keeps its `[quiet ×12]` mark (#459).
- While the page cannot reach pi-loops, the inbox says so at its top, and that actions are off
  until it answers. Before, a phone's inbox and the home on a wider window turned the card buttons
  off with no reason in view (#455).
- The page's project picker names a Windows project by its last folder, not its whole path, and
  two projects with one folder name add the folder above (#456).
- On a phone, the conversation's header names Steps beside its arrow, as on a desk (#446).
- On a wider window, the rail has a Conversation button under Inbox: from home it goes back to
  this conversation in one click, even one with no row yet. A page that opened on the
  conversation no longer moves home after the person has clicked or typed (#452).
- A loop row's button follows the loop's state (#443). A loop that is on has run; a loop a person
  turned off has Resume, with Run once in its open card; a proposal nobody said yes to has no run.
- A loop row's findings count, such as "2 findings in 30 days", goes home to that loop's findings
  in the inbox, with Show all to put the rest back. At home on a wider window, a finding's text is
  read whole, not cut at three lines (#442).
- On a wider window, the page's inbox is its home (#434). Needs you and News take the
  conversation's place at the conversation's measure and text size, not a 300 px column beside it,
  and the rail's Inbox goes there. In a conversation, the list column holds the conversations only;
  the rail's dot says when something new waits at home. A page opened with something new in the
  inbox starts at home; otherwise it starts in the conversation. A conversation's row opens on the
  conversation.
- A project with no loop and no rule has no Loops rail, no rail button for it and no Loops tab on a
  phone. Before, an empty rail said "No loops in this project yet." beside a second + Watch for…;
  the list's + Watch for… and the starters stay (#434).
- The conversation's header keeps its title, Steps, Find and its status. The model and thinking
  pickers, Undo, Compact and Resume are behind ⋯ on a desk too, with Reload, Save and Share (#434).
- A recipe's long hand-over message in the conversation is folded to its first sentence. Click it
  to read the whole brief (#434).

### Fixed

- A loops directory moved with `PI_LOOPS_DIR` asks for the page's last port again when pi-loops
  starts, so a page left open reconnects after a restart instead of saying Reconnecting… for good.
- On Windows, pi-loops started from Git Bash could open a console window over the browser, for
  example around the page's New: the background looked for pi with `npm root -g` and asked `ps`,
  both console programs, from a process with no console. The lookup now reads npm's Windows folders
  first and runs npm hidden, and Windows asks no `ps`.
- The page's thinking picker, now behind ⋯, showed a bare "off". Each level now reads
  "Thinking: off", "Thinking: high" and so on, and a screen reader hears "Thinking level" (#441).
- A run whose model call failed recorded the provider's raw answer as its error, such as
  `500: {"message":"upstream provider overloaded: retry later","type":"server_error"}`, and every
  list showed it that way. The error is now the message in the answer with its status (`500:
  upstream provider overloaded: retry later`), and a web page or an empty answer is said in words.
  The whole answer stays in the run's transcript (#444).
- When loops and checks cannot run, during the upgrade's pause or while pi-loops is not running,
  the page's inbox says so at its top and lights its dot; the upgrade's pause has Resume pi-loops
  there. Before, a phone said it only in Chat's line or the status bar under Loops, so an empty
  inbox looked all clear (#437).
- On a phone, a project with no loop and no rule drew every pane in a 56 px column: the
  no-Loops-rail grid outranked the phone's one column. The phone's rule now names it (#438).
- On a phone, a first run showed a nearly blank Inbox while the loop starters stayed hidden in
  Chat. A page with no pane in its address now opens on the conversation at every width, and goes
  to Inbox when it has something new (#435).
- On the page, Find shows only the results of the last search, and closing the find bar, with the
  Find button or Escape, removes them. Before, every search added its results to the conversation
  and they stayed there. The count says when not all hits are shown, as in
  `50+ hits, first 20 shown`; before, it said `30 hits` and showed 20 (#431).

## [0.25.2] - 2026-12-09

### Changed

- Hook commands, gate commands and recipe setup scripts run in the shell pi's bash tool uses, found
  by pi's `getShellConfig`. On Linux and macOS that is bash instead of `sh` (dash on Debian and
  Ubuntu). On Windows it is Git Bash instead of `cmd`, so write those commands in bash syntax
  there. The `shellPath` in pi's global settings chooses the shell, as it does for pi.
- A gate command cannot hold syntax that only bash runs and the dangerous-command policy does not
  read through: a `$'…'` quote, a brace expansion, a process substitution or a here-string. The same
  text in quotes is text, unless the command holds a `$(…)` or backticks. Such a gate is refused
  where it is set and where it runs.
- An unattended tool call whose command holds one of those four forms, read as for a gate, asks
  you first, as a refused command does, also when it is harmless, such as `diff <(sort a) <(sort b)`.
  Before, `{rm,-rf,~}`, `$'rm' -rf ~`, `cat <(rm -rf ~)` and `bash <<< 'rm -rf ~'` ran past the
  policy, because pi runs a tool call in bash (#429).
- A recipe setup script that runs past its 2 minutes now ends with everything it started. Before,
  a command it left in the background kept running. A setup script that ends by itself can still
  leave a service running, if the service sends its output elsewhere: one that keeps the script's
  output open holds the setup until its timeout.

### Fixed

- On Windows, `pi-loops --tui` and `pi-loops upgrade` start pi. Before, they spawned `pi`, which
  Node cannot run there without a shell because npm installs it as `pi.cmd`.
- On Windows, the background, the page's conversations, MCP servers, hooks and gates start without
  opening a console window.
- The page's today line no longer says "all ok" while the daily budget has paused dispatching. It
  says "dispatching is paused until tomorrow", and the opened row of a run the budget stopped
  gives the reason, as `/cron runs` does. Before, the page showed the pause nowhere (#422).
- On Windows, the background starts: its `--import` argument is a `file://` URL. Before, a `C:\…`
  path reached Node as the URL scheme `c:`, so the process crashed at startup with
  `ERR_UNSUPPORTED_ESM_URL_SCHEME` and every command reported a start that failed.
- On Windows, the control channel listens on a named pipe (`\\.\pipe\pi-loops-<hash>`), so
  `pi-loops`, `status`, `stop`, `pair`, `abort` and the page's open-conversation request work there.
  Before, it tried a filesystem socket, which Node refuses on Windows, so a healthy host answered
  nothing.
- `npm run check:docs` checks the relative links in every tracked Markdown file, not only in
  `AGENTS.md`, and compares them as POSIX paths, so it works on Windows. Before, `path.normalize`
  made a target a backslash path there, and every link was reported as untracked.

## [0.25.1] - 2026-12-08

### Fixed

- On Windows, the launcher that a session start or `install-launcher` writes is `pi-loops.cmd`, a
  batch script that cmd and PowerShell can run. Before, it was the sh script with no file name
  extension, which those shells do not run (#418). A path with a `%` in it is escaped in the
  script. A sh launcher that an older version wrote stays in place for Git Bash.

## [0.25.0] - 2026-12-08

### Changed

- **Breaking:** A custom loop prompt that asks you to decide something must put the question in a
  `<decision>` tag. pi-loops no longer reads the words of a report to find a pending decision. The
  default loop instructions, the issue-loop triage step and the ecosystem recipe use the tag.
- News cards show the report first. Open **More actions** to ask pi to investigate or dismiss a finding.
  Tool approvals show the command, reason and a single sentence about the skipped action.
  **Mark project seen** marks the project as read. **Project actions** contains the bulk dismissal.
- Scheduled loop and trigger runs have no default time limit. Set `--timeout` or an explicit trigger timeout to limit a run.
- Needs you and browser notifications show pending decisions. The `<decision>` tag replaces classification by the words inside a report. Repeated failures stay in job status.
- In the packaged recipes, only the ecosystem draft reply is a `<decision>`: a yes in the inbox sends it.
  A deps-sweeper major update, an autoresearch promotion, a blocked issue-loop issue and a
  changelog-draft release proposal wait on an action outside the inbox, so they arrive as news.
- A tool outside a scheduled job's declared tools is refused without an inbox question. Commands that act as the person require direct action.

### Fixed

- The page's project picker lists a project that a new Inbox finding names and nothing else does —
  a removed loop, a gone session file, no live lease. Its `· Open findings` label and the
  **New in other projects** note now reach it, and its Inbox, **Mark project seen** and bulk dismissal apply
  for it; its conversation list is empty. Before, the picker had no entry for it and every one of
  those routes said `no such project`.
- The page's Inbox offers no bulk dismissal when no project resolves and the whole machine's findings
  show: a press there failed with `cwd is text`, a refusal that named no project. The machine-wide
  clear is the terminal's `/inbox clear --all`.

## [0.24.13] - 2026-12-06

### Added

- The page's Inbox has **Clear**. One press dismisses all new findings in the displayed project's
  Inbox except questions. Open questions, claimed findings, and other projects'
  findings stay in place. **Clear** appears beside **Mark seen** when the page shows **New since you
  last looked**. When all listed cards have been seen, **Clear** appears above the list. That button
  alone leaves the Inbox indicator off. After a successful clear, the page refreshes the list and
  shows how many findings it dismissed and how many questions still wait. `POST /inbox/clear` takes
  `{cwd}` and returns the counts and the message. If the clear fails, the page shows the reason
  and lets you try again.

### Changed

- The approval question for ambiguous quotes in an unattended command now says “the command's
  quoting is ambiguous, so it cannot be read safely”. This message also covers closed quotes that
  shells can interpret differently.

## [0.24.12] - 2026-12-05

### Added

- A conversation whose `/goal` waits for your answer is marked in the lists. On the page, its row in
  the conversation list shows `goal: waiting on you`, apart from the inbox's ⚑. `pi-loops sessions`
  adds `[goal: waiting on you]` after the automation it lists. To answer, open the conversation and
  send a message. Before, no list marked a waiting goal. A row of `GET /conversations` carries
  `goalWaiting: true` when the goal waits, and leaves the field out when it does not.
- docs/hooks.md has a new section, "Send an authenticated webhook". It says that pi-loops sends the
  values in `[hook.headers]` as written, so a token there is stored in plain text in `hooks.toml`.
  It also shows a command hook that reads the token from `PI_LOOPS_WEBHOOK_TOKEN` and sends the
  payload with `curl`. The first example in that document no longer shows a bearer token in
  `[hook.headers]`. docs/mcp.md now says that `auth.token_keychain_ref` keeps the token out of
  `mcp.toml`, that `auth.token` stores it in plain text, that a nonempty reference is used when both
  are set, and that a server whose reference does not resolve fails to connect.

### Changed

- The Background view's Conversations table no longer has a "since you looked" column: its counts
  were a project's, repeated on every conversation row of that project. They are now a Since you
  last looked section after the conversations: one line per project that ran a loop or filed a
  finding since the latest look, for example `pi-loops: 3 runs (1 failed) · new findings`. The new
  findings are marked, not counted, as the page's inbox marks them. `/background.json` gains
  `sinceYouLooked`, one `{ cwd, runs, failed, findings }` row per such project (`findings` is a
  count there), and a `sessions` row no longer carries `sinceYouLooked` (`{ runs, failed, findings,
  mine }`).
- A loop run or a rule check whose reply the model ended at its output token limit is a failed run:
  "the reply was cut at the model's output token limit". It was ok, and the cut reply's tags were
  read as if it were whole. It counts toward the failure streak and its backoff, as a timeout does,
  and a cut check disarms a fire-once rule it matched, as a timed-out one does. A cut reply that pi
  took out to ask again, with no reply after it, said "the sub-agent produced no reply" or, after a
  tool call, passed as ok; it now fails and says it was cut. A cut checker fails open: the findings
  enter the inbox unverified. A plain job's turn in a closed conversation is not failed by a cut
  reply, as in a window: it stays ok and carries the line as a warning. Only a turn left with no
  reply at all, because pi took the cut one out, fails, and it says the same line.
- Under the page's **Needs you**, the decisions now come first and the failing loops follow them. In
  0.24.11 the failing loops stood above the decisions. A failing loop's card now also shows why its
  latest failed run failed: the text has its secrets redacted and its line breaks removed, and it is
  cut to 160 characters at most, the ellipsis included. `GET /inbox` adds `lastError` (a string) to
  a `failing` row when the loop has a recorded failure. A row without one has no `lastError`.
- The dot on the rail's and the tab bar's **Inbox** now also shows when this project's Inbox has no
  decision, no failing loop and no **New since you last looked** line, but the project picker lists
  another project with an open finding. A screen reader hears why: "Inbox, needs attention" for a
  decision or a failing loop, "Inbox, something new" for a **New since you last looked** line, and
  "Inbox, new in other projects". The rail's **Inbox** shows the same words on hover. Before, the
  name was "Inbox, something new" for both of the first two.
- The page's "New in other projects" note now stands below **Needs you** and above **News**. In
  0.24.11 it came after **Handled**, at the end of the Inbox. It now shows only when the project
  picker lists another project that has an open finding, so the picker always gives a way to reach
  that finding. Before, it showed whenever another project had a new finding.
- The page's project picker labels another project that has open Inbox findings `<project> · Open
  findings`. The selected project shows its name only. On `/conversations`, a `projects` row adds
  `hasInboxFindings: true` when the project has an open finding. Other rows do not have the field.
- The page's Handled group lists its cards newest first, as Needs you and News do: a thread by its
  latest listed card. A card you handled in this page takes its place in that order. Before, Handled
  listed the decisions and then the other cards, each oldest first, and the cards handled in this
  page came after them all. A thread's replies stay under their root, the oldest first.
- The conversation header's **▸ steps** button keeps its word at every width on a desk. It showed
  the arrow alone below 1000 px of conversation. On a phone (760 px and less) it still shows the
  arrow alone.
- A long news card (more than 180 characters) shows its first three lines and a **Read more**
  button; **Show less** folds it again. The button shows only when the three lines really cut the
  text, and it is measured again when the page is resized. Before, the text itself was the button: a
  click, Enter or Space on it opened it. The text is now plain text you can select, and it is no
  longer a stop in the Tab order. An open card stays open, and its button keeps the focus, across a
  refresh. When a resize hides the focused button, the focus goes to the card.
- A reply card in Inbox no longer has a line on its left edge. It is still indented 16 px under the
  card it answers.
- The list's section headings (**Needs you**, **News**, **Handled**, **Conversations** and **Start
  with a loop**) are larger: 18 px, they were 15 px. The **Today** and **Earlier** headings stay
  small.

### Fixed

- A loop run whose reply was empty, or had no complete `<loop-state>` block, is still ok and keeps
  the notes, but now says so: `/cron runs` and the page show "the reply was empty; the notes are
  unchanged" or "the reply had no complete <loop-state> block; the notes are unchanged". It looked
  the same as a run that found nothing.
- A rule check whose reply was empty is audited as "(the check's reply was empty)", and the `Last
  check:` line of `/triggers status` ends `— empty reply`. It was audited as "no dynamic trigger
  rule matched", and the line ended `— no match`, as for a check that found nothing. The panel above
  the editor shows `Last check  <time> · empty reply`, which it does not for a check that found
  nothing. It is not a failure, and no failure card is shown for it.
- An error that an edit adds to `config.toml` or `mcp.toml` while pi-loops runs in the background is
  shown once in the open windows, not only written to its log. A diagnostic of a `hooks.toml` that a
  background run loads (a malformed rule, a file that does not parse, or project hooks that are
  ignored) is written to the log and shown once, the first time a run loads it: in every window for
  your own `hooks.toml`, in the project's windows for a project's `.pi/hooks.toml`. It was logged on
  every run and shown nowhere.
- An MCP server that sets both `inject_summary` and `inject_and_run` gets a diagnostic: `mcp server
  '<name>': inject_summary and inject_and_run are both set; inject_and_run wins (the summary and one
  turn)`. The server still connects and gets `inject_and_run`, as before, when nothing said so.
- **Show N older** under News moves the keyboard focus to the first card it reveals, and the focus
  stays there when the list is drawn again. The focus was lost when the button went away.
- After you press **Cancel** on a yes, opening **No…** (**Dismiss…** on a finding) on that card
  hides its "Cancelled. The question is open again" line while the form is open, so the card does
  not show two answers at once. The line comes back when the form closes, and an error from
  **Submit** still shows.
- When you pick another project on the page, the old project's cards, conversation rows and starters
  go away at once, and an answer that arrives late for the old project is ignored. Before, the old
  cards stayed until the new answer came and a late answer could draw them again. The list goes back
  to its top. The line that a yes, a no or a dismiss leaves on a card stays in the project where you
  pressed it. **+ New** starts the conversation in the project you picked, also before the list
  answers.
- When the page loads and the Inbox has a decision, a failing loop, a **New since you last looked**
  line or the "New in other projects" note, the list stays at its top. Before, the list scrolled
  down to the first **New since you last looked** line, or to the open conversation's row, which
  could hide the cards above it. The rail's **Inbox** puts the keyboard on the list when the Inbox
  has cards, so the next Tab reaches the first card's button. A tap on the phone's **Inbox** tab
  while Inbox shows takes the list to its top. A tap on the tab of the pane that already shows,
  Inbox, Chat or Loops, adds no second entry to the browser history.
- The page's Inbox keeps your place when it refreshes. In a list you scrolled down, the first card
  you could see that is still listed stays where it was, and new cards come in above it without
  moving what you read. At the top of the list, the newest cards show first. The focus stays on the
  control that had it (a card's button, **Read more** or **Show less**, **Show N older**) and the
  list does not scroll to it. Before, a refresh could scroll the list to the focused control, and a
  focused **Show N older** lost the focus. When **Show N older** is gone after a refresh, the focus
  goes to the Inbox list.
- **Mark seen** on the page belongs to the project it was pressed in. Each project has its own
  "Marking…", its own refusal line and its own mark of what you saw, and a reply that comes after
  you moved to another project changes only the project that sent it. Before, one mark in flight
  showed in every project. After a mark, a closed News keeps the cards that were new on screen,
  without the **New since you last looked** line, until the page reloads; cards that were already
  under **Show N older** stay folded. Before, when News had more than five cards, the cards you had
  just marked seen past the newest five folded away under **Show N older**.
- On a phone, going back to the Inbox tab from Chat or Loops opens the list where you left it, held
  on the first card you could see, also when new findings came in meanwhile. Before, a tap on the
  **Inbox** tab always took the list to its top. Tapping **Inbox** while Inbox already shows still
  goes to the top, and a list of another project opens at its top.
- The Loops pane's today line (**Today: $0.35 · all ok**) keeps its ▸ or ▾ at the end of the line
  when the summary wraps, and a screen reader no longer reads the arrow. Opening or closing the line
  from the keyboard keeps the focus on it. When the runs refresh, the opened list keeps its scroll
  place and the focused row keeps the focus; when that row is gone, the focus goes back to the today
  line. Before, each refresh lost the focus and scrolled the list to its top.
- A row of the Loops pane's today list that leads to a finding now opens that finding's card in
  Inbox and focuses it, wherever the card is. If the card is folded under **Show N older** in News,
  News opens. If it is in a closed **Handled**, Handled opens, and a handled reply under folded News
  opens too. If the list showed another project, the list goes back to the conversation's project
  first. If the Inbox has not received the finding yet, the page reads the Inbox again once. Before,
  the row only switched to Inbox and scrolled to the card when that card was already drawn.
- A click on a page notification about one new decision now opens that decision's project in Inbox
  and focuses its card. Before, it opened Inbox on the project that was already selected. If the
  decision's project is no longer listed, Inbox stays on the current project and the Inbox list gets
  the focus; if the card is gone, the Inbox list gets the focus too. A notification about more than
  one item, a failing loop or the budget still opens Inbox only.

## [0.24.11] - 2026-12-03

### Upgrade notes

- **A yes, a no or a dismiss on the page is sent when you press it** (a no and a dismiss at
  **Submit** in their form). The five-second wait and **Undo** of 0.24.10 are gone. **Cancel**
  (it was **Take back my yes**) takes back a yes that waits to run. A dismissal is final.
- **The loop activity strip above the composer is gone.** Its runs are now the rows under the
  today line of the Loops pane.

### Changed

- A loop's first run is the only scheduled run that writes a card into the conversation that made
  the loop; it was the first three. A loop no conversation made (imported, or made from a shell)
  writes no first-run card into any window. A failed run and a run a person asked for still card,
  in a terminal and on the page alike.
- The page's Needs you and News read the newest first, as a feed does. A new reply brings its
  thread up. The **New since you last looked** line stands above the new cards at the top of each
  group, and a closed News folds the older cards you have seen under **Show N older** at its end.
  The terminal and `pi-loops inbox list` keep the oldest first.
- A page card no longer ends with who acts on a yes and what a run costs ("issue-triage looks into
  it in the background. About $0.04 a run."). A card names its loop only when the list holds more
  than one loop's findings. `GET /inbox` no longer sends `loop.runCost`.
- The page's away card is gone. A thin **New since you last looked** line now stands above the new
  cards of Needs you and of News, with **Mark seen** at the end of the first one. It marks the new
  cards themselves and never counts them. Mark seen moves the same cursor as `/inbox`, so the
  terminal's session-start line clears too. The terminal does not change. Failing loops are now
  listed above the decisions under Needs you.
- A loop's "2 findings in 30 days · 1 dismissed" line and the loop's one-time notes under it are
  13 px, like a card's sentences.
- The conversation header is one row on a desk. ⋯ opens a small menu under it with only what the
  header leaves out: Theme, Notifications and Add a device always, and on a narrow conversation the
  cost, Reload, Save and Share. On a phone it is a sheet from the bottom. The menu no longer ends
  with the conversation's id; the title's tooltip has it.
- Dismiss… and No… open a short form: the reasons, a comment box and **Submit**, both optional; an
  option and a comment reach the loop as `<option>: <comment>`.
- The Loops pane's first line says what today cost and whether the latest run of each loop and
  rule is ok: **Today: $0.35 · all ok**, or **Today: $0.35 · issue-triage failed**. It no longer
  counts runs. A loop that failed today and ran fine since reads **all ok now**, and its red row
  stays in the list. Click the line to open the day's runs. The rows wrap, and a row that leads
  to a card opens it on Enter.
- On a phone, a page address that names no pane opens on Inbox, as a mail app does. It opened on
  Chat. A conversation row, **+ New** and a move to another conversation still open on Chat.
- The dot that marks something new in the inbox is in the page's accent colour, not the error
  red. **+ New** is a secondary button, so it no longer outranks a card's **Yes, do it**.
- The Background view looks like the rest of the page. It uses the page's text sizes, writes
  **FAIL** in red and shows the page's focus ring. It leaves out a zero cost, as
  `pi-loops status` does, and says "nothing running right now" and the next run on one line.
  Opened from the page's status bar, it keeps its scroll place when it refreshes every 15 s.

### Fixed

- The page's News no longer folds the newest findings. A closed News hides only older cards you
  have seen. Past fifty open findings, the page leaves out the oldest, not the newest, and
  **+ N older** counts them.
- The edges of the page's fields (model, thinking, the composer, the reason box, **Watch for…**)
  have a contrast of 3:1 or more in the light and dark themes. Secondary buttons have their own
  darker ink, so they no longer read as captions. The resume row of this conversation is no
  longer faded.
- On Linux, Latin text on the page no longer falls back to a CJK font: the page asks for Ubuntu,
  Cantarell, Noto Sans and DejaVu Sans before the CJK fonts.
- A disabled **attach** button looks disabled; on a touch screen it is hidden and **send** takes
  the row. A long conversation title in the list shows in full on hover. The browser no longer
  asks for `/favicon.ico` and logs a 401 on each load.
- On a phone, a page that opened on Loops or Inbox and then showed Chat had a composer 0 px tall
  and a conversation scrolled to its top. Chat measures both again when it shows, and keeps a
  conversation you scrolled up where it was.
- On a touch screen, the Loops pane's **Goal** and **pi-loops** summaries, the status bar's link,
  ⋯ and the **Watch for…** examples are 44 px tall, and a today row that opens a card is 40 px.
  In a window 761 to 1100 px wide, the closed Loops drawer no longer keeps its controls in the Tab
  order and no longer shades the edge of the conversation.

## [0.24.10] - 2026-12-02

### Upgrade notes

- **From 0.24.9 you do not need to restart.** For an npm install, pi-loops in the background
  restarts as 0.24.10 by itself after `pi update --extensions` or `pi-loops upgrade`, when its runs
  in flight end, 30 minutes at the latest. For a git install, run `pi-loops restart`. Reload a page
  tab that 0.24.9 served to get the new page.
- **A yes, a no or a dismiss clicked on the page is sent five seconds after the click.** Until then
  the card shows **Undo**. The wait is in the page: if you close or reload the page in those five
  seconds, nothing is sent and the finding stays open. **Take back my yes** is sent at once. A yes
  or a dismiss from a terminal or from `pi-loops inbox` is sent at once, as before.
- **The page marks what waits with a dot, not a count.** The tab title is `• pi-loops` (it was
  `(1⚑ 2) pi-loops`). An installed page's badge has no number, and it now shows for news too. A
  conversation's row shows `⚑` with no number, and "N new in other projects" is now "New in other
  projects".
- **The page's away card no longer says a cost** (`… · 3 findings · 1 needs you`). The day's spend
  is now in the Loops pane's first line (`Today: N runs · $X`).
- **The Background view's `loops` column is now `jobs`.** It always counted a conversation's
  scheduled jobs, not its loops. The loops are now in a section of their own above the
  conversations.
- **The page's header, dialogs and labels say "conversation" where they said "session"**: for
  example, Resume opens "Earlier conversations". The replies to `/session` and `/sessions` typed in
  the page keep pi's word.
- **JSON a script reads has new fields; no field changed or went away:** `GET /inbox` adds
  `decisionChips` beside `chips`, and a card's `loop` can carry `runCost`; `/background.json` adds
  `loops` (each with `id`, `label`, `cwd`, `schedule`, `enabled`, `proposed`, and `next` and `last`
  when known). `GET /inbox` keeps `away.costUsd`; the page no longer shows it. The control socket's
  snapshot did not change.

### Added

- The Background view opens with a **Loops** section: every loop of every project, with its project,
  schedule, state (`on`, `paused` or `proposed`), next run and how its last run ended, in the words
  of Recent runs. `/background.json` carries the same list as `loops`. On a phone, each row of the
  view's tables is a block of labelled lines, so no column is off the screen.
- An inbox card from a loop says who acts on a yes: "issue-triage does it in the background." on a
  decision, and "issue-triage looks into it in the background. About $0.04 a run." on news. The cost
  is the median of the loop's last ten runs that cost something, the checker included ("<$0.01"
  under a cent; left out when no run cost anything). A question, a rule's card and a removed loop's
  card do not say it.
- On the page, a decision's **No…** offers reasons that fit a decision: "Wrong call", "Not now",
  "I'll do it myself", "Not needed". A finding's **Dismiss…** and a question's **No…** keep the
  finding reasons. The reason goes to the loop's next run as before.
- In an empty conversation of a project with no loop and no rule, the page shows "Loops work while
  you are away", one sentence on what a loop does, the starters and "Describe your own…", which
  opens the Watch for… box. The first message hides it, and the starters go back to the end of the
  list.
- When a project has a loop or a rule, the Loops pane opens with one line for today:
  `Today: 3 runs · $0.12`, with `· 2 rule results` when a rule matched, and "Nothing ran today
  yet." before anything ran. When runs failed, the line names their loops, newest first
  (`1 failed: issue-triage`, `3 failed: b ×2, a`, a rule's check as `rule <label>`, at most three
  names and then `+N more`). When the activity list cut some of today's items, each number is a
  minimum: `5+ runs · $0.40+`.
- On an address that only this machine can reach, the pairing dialog puts each command on its own
  line with a Copy button.

### Changed

- The page's inbox reads as one block: Needs you, News, Handled, then the conversations. Handled is
  closed on load. While it is closed, it shows only a yes you can still take back, a card answered
  on this page in the last minute, and a thread with a reply still open. A news text longer than
  180 characters shows three lines until you open it. The rail's Inbox uses the tray icon and shows
  the list from its top. The rail's and the phone tab's Inbox show a dot while Needs you has a card
  or the away card shows; a screen reader then hears "Inbox, something new".
- Each group label of the list is a heading (Needs you, News, Handled, Conversations, Start with a
  loop; Today and Earlier under Conversations), so a screen reader can move between them.
- A yes, a no or a dismiss on the page waits five seconds behind **Undo**, then sends what it sent
  before. Until then the card says what is about to happen: "Your yes goes in a moment." after
  **Yes, do it** or **Yes, run it once**, "Looking into it in a moment." after **Look into it**,
  and "Dismissed in a moment." after a no or a dismiss. The button that takes back a waiting yes
  says **Take back my yes**, so **Cancel** only closes the reason box.
- The reason box opens on the reason chips and three buttons: **In my own words…**, **No reason**
  (it was **Dismiss without a reason**) and **Cancel**. The text field and **Send** show only after
  **In my own words…**.
- The page's away card says the findings and no cost. The Loops pane says the spend.
- In the Loops pane of a project with no loop and no rule, the primary **+ Add a loop** is now "No
  loops in this project yet." and a secondary **+ Watch for…**, the name the list header and the
  box use. A starter's **Add** is no longer a primary button. The Watch for… dialog says, before you
  send the sentence, that pi reads it in this conversation and that nothing runs until you say yes.
- The Background view's per-conversation column is `jobs`, not `loops`. A conversation shows its
  title and a project its directory name; the full id and path show under the pointer.
- Resume opens "Earlier conversations" and marks the current one "this conversation". The queue,
  the cost pill's title and a failed switch ("could not switch conversation") say "conversation"
  too. After a reload the page says "this conversation started over or changed elsewhere — it was
  reloaded above" (it said "the session restarted"). **Undo**, **Compact** and **Resume** in the
  header have titles that say what each does, and the header's Undo is named "Undo the last
  message".
- The header's cost pill shows once something is spent: 1000 tokens, or $0.0005. Under 1000 tokens
  it says `<1k`, not `0k`.

### Fixed

- The copy button of a step row keeps its width. A long command broke it into a column of letters
  and made the row more than twice as tall.
- A starter card puts its Copy button on a line of its own, whatever the length of its command.
- On a phone, the header's steps and ⋯ buttons are 44px each way.
- On a touch screen, the copy buttons that are always shown are drawn at full contrast; they were
  faded below the page's own contrast rule. A message's copy button and the activity strip's head
  are 44px. A loop row's Run and Pause are 40px tall, as every other button on a touch screen is,
  and a loop card's copy button has a 44px hit area.

## [0.24.9] - 2026-12-01

### Upgrade notes

- **From 0.24.8 you do not need to restart.** For an npm install, pi-loops in the background
  restarts as 0.24.9 by itself after `pi update --extensions` or `pi-loops upgrade`, when its runs
  in flight end, 30 minutes at the latest. For a git install, run `pi-loops restart`.
- **`/cron run` of a plain job whose conversation is closed now spends a model turn** in the
  background, where it was refused; a `/cron run` row left queued when you quit now runs there too.
- **+ New on the page starts a second pi process** at a new address, in the open conversation's
  project too (it counts against the page's cap of conversation processes). To clear the context in
  the same pi and tab, type `/new` or `/clear`.
- **A script that calls `pi-loops inbox` without `--json`** gets exit 2 and the message on stderr for
  a command typed wrong, where it got exit 1 on stdout. With `--json` nothing changed.
- **Messages a script may match changed:** an id that matches no finding is quoted JSON-style
  (`matching "<id>"`, was `matching '<id>'`); the notices that disable a loop or a rule for a
  missing directory name `/cron set … --cwd` and `/triggers set … --cwd` (they said `re-enable after
  … restoring it`); the notice that a window took its conversation back from a scheduled turn is a
  warning (`Warning: [cron] pi-loops was answering a scheduled job …`).

### Added

- `/cron set <loop> --cwd <dir>` and `/triggers set <id> --cwd <dir>` move a loop or a rule to
  another directory in place: the loop or rule keeps its id and its history, and a loop keeps its
  notes. It is the way to follow a renamed or moved project, which needed remove and add before. The
  directory must exist; the reply says it and whether pi trusts it; a loop disabled because its
  directory went missing stays off until `/cron enable`; a rule's path condition is read again in the
  new directory. The notices that disable a loop or a rule for a missing directory name these
  commands.
- A loop's card on the page has **Pause** and **Resume**: the page can turn a loop off and on again,
  as `/cron disable` and `/cron enable` do, and each writes a `cron_control_plane` audit row
  (`paused`, `resumed`). A loop paused from the page's suggestion could not be resumed there.
- `pi-loops events list [--limit <n>]` names stored pushes and gate readings, newest first.
  `pi-loops events replay` takes a prefix that matches one event. Replay used to require reading
  `events.jsonl` by hand.

### Changed

- `/cron run` of a plain job whose conversation is closed runs it: pi-loops in the background runs
  the turn in that conversation, as it runs the job's scheduled turns, under the same tool cap and
  guard. It was refused until the conversation was resumed. A `/cron run` row left queued when you
  quit runs the same way, and a due slot of the job collapses onto it: one run, not two. A manual run
  is not held by the job's failure pause; a job turned off after the run was asked runs nothing.
  When pi-loops is not running, the run is refused (`did not start: pi-loops is not running …`), as
  a loop's run is; when it is paused, the reply names the pause.
- **+ New** on the page starts a conversation with a pi of its own in the project the list shows,
  the open conversation's project too, and goes to it. Another tab on the conversation you left
  stays there; it followed you before. `/clear` and `/new` typed are still a new session in the
  same pi.

### Fixed

- The line a window says when a loop's turn waits for the current one names the loop by its label,
  as the panel and a run's card do (`queued: cron cron-01234567 runs after the current turn`), not
  by its whole id.
- The page's inbox no longer stacks `+ N more` under a closed list's **Show N more**: the findings
  the server did not send are counted once the list is open.
- A window that takes its conversation back from pi-loops in the background while a scheduled turn
  runs says so as a warning (`Warning: [cron] pi-loops was answering a scheduled job …`). It was an
  info notice, and pi replaces an info notice with the next one, so the next turn's notice could
  take its place before a person saw it.
- The activity strip and the Loops pane no longer tell a person to type a terminal command: the
  strip's count of older runs says `… N more in the last day`, and a Loops pane with no snapshot yet
  says `no snapshot yet`.
- `pi-loops inbox` and `pi-loops recipe` answer a command typed wrong (an unknown subcommand, a
  missing finding id, a `--reason` with no text) as the other subcommands do: `pi-loops: <what is
  wrong>` and the command's usage on stderr, and exit 2. `pi-loops inbox` printed the line alone on
  stdout and exited 1, and `pi-loops recipe <unknown>` printed the line alone on stdout. With
  `--json`, `pi-loops inbox` still exits 1 with `{"error": …}` on stdout, as docs/downstream.md says.
- `pi-loops inbox claim`, `dismiss` and `cancel` show an id that matches no finding JSON-encoded
  (`matching "<id>"`; it was `matching '<id>'`), and every error `pi-loops` prints has its control
  characters taken out (C0, C1 such as the 8-bit CSI, bidi overrides), so one typed or pasted into an
  id or a subcommand no longer reaches the terminal. The line breaks of an error stay.

## [0.24.8] - 2026-12-01

### Upgrade notes

- **From 0.24.7 you do not need to restart.** For an npm install, pi-loops in the background
  restarts as 0.24.8 by itself after `pi update --extensions` or `pi-loops upgrade`, when its runs
  in flight end, 30 minutes at the latest. For a git install, run `pi-loops restart`.
- **Reload a page tab that 0.24.7 served** once the background is 0.24.8. A browser with the
  device cookie alone no longer gets the Background view or a new conversation; the page of 0.24.8
  trades the cookie and the device secret the browser keeps for the token first. A browser that
  kept the cookie but lost its site storage says "This browser is not signed in any more": open the
  address `pi-loops status --url` prints.
- **A window of 0.24.7 still open appends to `triggers-audit.jsonl` without the new lock.** Restart
  it to close that window of loss.

### Security

- The Background view (`/background`, and `GET /` when it shows the view) no longer shows
  conversation titles to a browser with the device cookie alone: it needs the page's token or a
  one-load key minted with it. A paired browser still opens it from a bookmark: its page trades the
  cookie and the secret it keeps for the token first.
- `GET /` with the device cookie alone no longer starts a conversation. The page it gets trades for
  the token and starts one with `POST /conversations/new`, which with no `cwd` starts it in the
  project `/` would have, as pi-loops chose it.

### Changed

- What a window says about its own setup (a `config.toml`, `hooks.toml` or `mcp.toml` it cannot
  use, a hook's warning, the automation store it cannot read, a `/goal` notice) is also written to
  `logs/pi-<pid>.log`, so a `pi -p` run that shows no notice leaves it there.

### Fixed

- What a window shows of a rule check or a push no longer repaints the terminal: the card for its
  project's last check that failed screens the check's summary (a model's words), and the card for a
  push it delivered screens the event name and the summary a server sent; a delivery that fails is
  said redacted and screened, where it printed the error as it was.
- The page no longer shows a plain job as running when the process that claimed its turn is gone,
  as `/cron` already did not.
- pi-loops in the background reads `mcp.toml` again when its size changes, not only its modification
  time, as it does for its other files.
- A loop's gate line on the page says when its output last changed in the page's own format: a
  change on another day says `yesterday 15:05` or the day, where it said `15:05`.
- The terminal panel's last check and runs, and `/triggers status`'s last check, show the date for a
  time on another day, as `/cron` does, where they showed the time alone.
- A record appended to `runs.jsonl`, `inbox.jsonl` or `triggers-audit.jsonl` after a crash cut its
  last line short is kept: it starts on a new line, as `requests/` and `events.jsonl` already did.
- `triggers-audit.jsonl` is rotated under its own lock (`triggers-audit.lock`), so an audit row a
  window or pi-loops in the background of this version appends during the rotation is not lost (a
  window of an older version still open appends without it).
- `pi-loops export` names the pi it ran beside in the archive (`pi_version`); it said `unknown`.
- A run that types `pi-loops -v` (or `--version`) followed by more words is asked about as a
  person's call, as any other launch is: pi-loops reads such a call as a launch, and with `--web`
  it opens the page.
- `pi-loops stop`, `restart` and `start` from a shell or a window no longer take a stale
  `host-service.json`, whose pid has come back to the process that asks, for pi-loops in the
  background.
- The next run that `pi-loops status`, the Background view and a window's first line say counts
  the quiet a loop asked for with `wake_me`, as `/cron` does.
- A FIFO named like a session file (`*.jsonl`) in pi's sessions directory no longer holds
  `pi-loops sessions`, an export or the page's conversation list.
- The page offers "Open the run" for a finding whose run kept its transcript, also when the finding
  names no transcript itself.
- The page's `/sessions` says when each session started in the page's own time words, not pi's
  stored UTC stamp.
- With `[page] host = "::1"`, the page's address is `http://[::1]:<port>/`, where it listens.
- pi-loops in the background builds its model list again when `models.json` changes.
- A failure that a library reports as a plain object with a `message` is said by that message in a
  run's record, a row's last error and the logs, where some of them said `[object Object]`; a
  `/recipe` notice says what was thrown when it is not an `Error`, where it said `undefined`.
- A project's checks no longer wait for the clock to pass a failure stamped ahead of it (after the
  clock was set back) when fewer than three checks failed in a row, as a loop already did not.

## [0.24.7] - 2026-11-30

### Upgrade notes

- **From 0.24.6 you do not need to restart.** For an npm install, pi-loops in the background
  restarts as 0.24.7 by itself after `pi update --extensions` or `pi-loops upgrade`, when its runs
  in flight end, 30 minutes at the latest. For a git install, run `pi-loops restart`.
- **A tool of a server in your `mcp.toml` named `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`
  or `powershell` is `<server>_<name>` in the background now**, as it was in a window. A loop or rule
  whose prompt names such a tool by its bare name gets pi's own tool there.
- **The page's mask reads `[REDACTED:<shape>]`.** A script that matched the page's `[REDACTED]`
  matches `[REDACTED:` now.

### Changed

- **The browser page reads loops and rules the way `/cron` and `/triggers` do.** A `jobs.json` or
  `triggers.json` that pi-loops cannot read (damaged, or written by a newer version) lists nothing
  on the page, as it does in `/cron`, and the page's log says why once. The page used to say nothing
  about a damaged file, and to list a newer version's jobs, which this version does not run; the
  count of proposals that need you no longer counts that file's either.
- **A link in pi's sessions directory is not read as a session's id.** pi-loops read a session file's
  id three ways; it now reads it one way, the one that opens no link, waits on nothing and reads the
  first 64 KB, as the conversation list does. A job whose conversation is reachable only through a
  link with a name pi does not give its files is treated as one whose conversation is gone (pi does
  not make such links), and a session whose first line is longer than 4 KB is no longer taken for one
  that is gone.


### Fixed

- **A tool of your `mcp.toml` named like one of pi's own no longer replaces it in the background.**
  pi-loops in the background named its servers' tools against its own MCP tools only, so a server
  with a tool called `read`, `bash` or `edit` replaced pi's built-in in every loop, check and held
  turn it ran. That tool is now `<server>_<name>` there, as it always was in a window.
- **The browser page's conversation list counts what needs you from the inbox itself.** It kept its own
  reader of `inbox.jsonl`, which counted a line the inbox does not read (one with a malformed id), so a
  conversation could show a flag with no card behind it, and missed a decision an older version wrote
  with `sessionId` in place of `session_id`.
- **When pi-loops stops, the extensions that loops and checks loaded get their `session_shutdown`.**
  Only a held turn's did: one cache now holds both kinds of loaded set, and the stop releases all.
- **The browser page masks secrets with the list the terminal uses.** It kept a shorter list of its
  own, so a Stripe key (`sk_live_…`), a `…_TOKEN=…` assignment, a JWT, a `user:password@` in a URL
  or a `password: …` pair in a job's prompt or last error, a rule's condition or action, or pi's
  last words reached every attached browser as written. The error of a message the page could not
  send was masked only when pi refused the message before a turn started, and the goal the panel
  reads (its condition and the evaluator's last reason) was not masked at all; both are masked now. The `goal_state` entry that pi appends to the conversation still carries
  the condition and the last reason as written in the page's event stream: the page does not show
  it, and a terminal does not draw it. The page now uses the list `/cron`, `/inbox` and
  `/session-share` use, and the mask says which shape it hid: `[REDACTED:<shape>]`, not
  `[REDACTED]`.

## [0.24.6] - 2026-11-30

### Upgrade notes

- **From 0.24.5 you do not need to restart.** For an npm install, pi-loops 0.24.5 in the background
  sees 0.24.6 on disk and restarts as 0.24.6 by itself: about a minute after `pi update
  --extensions`, or at once after `pi-loops upgrade`. With a run in flight it waits for the run to
  end first, 30 minutes at the latest; meanwhile `pi-loops status` says `pi-loops 0.24.6 is
  installed; taking over when the run or turn in flight ends, at <time> at the latest`, and
  `pi-loops upgrade` says so and exits 0. Loops, rules and findings stay as they were. For a git
  install, run `pi-loops restart`. A pi that is open keeps the pi-loops it loaded until you restart it.
- **If `pi-loops` fails with `error: unknown command '<entry>'`**, update with
  `pi update --extensions`, which is pi's command and works; the first pi you open afterwards writes
  the launcher again (below).

### Fixed

- **The `pi-loops` launcher no longer stops working after a pi in a single executable application
  opens.** A pi that a program runs inside its own binary, one that embeds node (Raft's agent runner
  is one), refreshed the launcher with that binary as its node, and every `pi-loops` command then
  failed with `error: unknown command '<entry>'`. The launcher and pi-loops in the background now
  run on the `node` on your PATH there; with none that pi-loops trusts, the launcher is left as it
  is, and `/pi-loops install-launcher` in that pi says why. If your launcher has this error, the
  first pi you open after the update writes it again;
  `node <the directory pi installed pi-loops into>/src/cli-entry.mjs install-launcher` does it at once.

## [0.24.5] - 2026-11-30

### Upgrade notes

- **The move to this release still needs one restart.** The pi-loops 0.24.4 that runs in the
  background now does not look for a newer copy, and its `pi-loops upgrade` still ends with
  ``upgraded — restart pi, or `pi-loops` again, to load it``. After the install, run
  `pi-loops restart`, or open a new pi. That restart does not wait for runs: a loop's run or a plain
  job's turn in flight is cut and runs again in 0.24.5, a rule check in flight is cut and not run
  again, and only a turn in the browser page gets up to 2 minutes to finish. From this release on, the background of an npm install restarts on a newer
  version by itself; for a git install, run `pi-loops restart` after `pi-loops upgrade`.
- **`pi-loops resume` is no longer needed after an upgrade from 0.24.2 or earlier; it still works.**
  The pause ends by itself.

### Changed

- **pi-loops in the background restarts itself on a newer version.** Every 30 seconds it reads the
  version of the copy it was loaded from. When that version is higher (after `pi update
  --extensions` or `pi-loops upgrade`) and its files have not changed
  for two looks, it starts the new copy, which asks it to make way only once it is ready to take
  over; the old process lets a turn in the browser page finish and leaves. With runs or page turns
  in flight it waits for them, 30 minutes at most, and `pi-loops status` says so. From the start of
  the new copy until it has taken over, the old process starts no run: what comes due waits in its
  queue, and the new process runs it. A new copy that
  does not start leaves the old process running: it says why in `host.log`, in `pi-loops status`,
  on the Background view and to every open pi, and tries again after 5 minutes, 30 minutes, then
  every 6 hours, and at once on `pi-loops upgrade`. Under `pi-loops start --foreground` the command starts the new copy itself and the
  service manager sees nothing; a process that leaves for that reason within 10 seconds of its
  start makes it exit 75. The new background tells every open pi `pi-loops in the background now
  runs <new> (it ran <old>): the installed copy changed`, and a pi of this release or later that
  runs an older pi-loops than the background says so once. `pi-loops status` adds
  `(last: <error>)` when pi-loops is not running and crashed in the last hour. A pi that is open
  keeps the pi-loops it loaded until it is restarted. A pi window that loads the new copy before
  the background looks no longer asks the background to make way, so it does not cut a run in
  flight (#299); a background from 0.24.4 or earlier is still asked. It follows only a copy under `node_modules`
  with no `.git` entry, where an npm install puts it. For a newer version in a checkout or a git
  install it writes one line in `host.log`, that `pi-loops restart` runs it, and starts nothing.
- **`pi-loops upgrade` restarts pi-loops in the background and says the result.** After the
  install it reads the version on disk, asks the background to hand over at once, and waits, for
  the new copy to start (`waiting for pi-loops <new> to start in the background…` after 2 seconds)
  and for a turn in the browser page as `pi-loops restart` does. With runs or page turns in
  flight, the background first waits for them, 30 minutes at most from the ask (then, a loop's run
  or a plain job's turn that is cut runs again in the new process, and a rule check that is cut is
  not run again), and `upgrade` says so and exits 0 (`… runs <old>
  until its runs and page turns in flight end, 30 min at the latest, then restarts as <new> by
  itself …`); `pi-loops restart` restarts it now. When the background runs `<new>` by the end of its wait,
  `upgrade` prints `pi-loops in the background restarted as <new> (pid <pid>)`; otherwise it says
  that the background is not running, that it has not restarted yet (exit 1), that the new version
  did not start and why (exit 1), or that nothing changed on disk (exit 1). A
  background of 0.24.4 or earlier is asked to make way as a newer pi window asks it. With the newest
  release installed already (`already up to date`), it still asks a background that runs an older
  version than the copy on disk, and exits with that result. The last line
  ``upgraded — restart pi, or `pi-loops` again, to load it`` is gone.
- **The pause after an upgrade from 0.24.2 or earlier ends by itself.** pi-loops pauses only while
  an older pi-loops still runs in this loops directory (pi-loops 0.22, or an older pi-loops in the
  background). The start that converts the directory ends the pause at once when nothing older
  runs, so most people never see it. Otherwise pi-loops in the background and every open pi look
  again at each tick, and end the pause on the second look in a row that finds nothing older; a
  command that would print the pause (`pi-loops status`, `start`, `export`, `import`, `/cron run`,
  `/triggers run`, a window's start) makes the same check first. While it holds, the line names the
  pid of each older pi-loops it sees: `pi-loops is paused after the upgrade, so that a pi that still
  runs an older pi-loops does not run your loops and rules a second time. An older pi-loops still
  runs here (pid 4242): close that pi, or end it (kill 4242). The pause ends by itself once no older
  pi-loops is seen here.` When it ends, the log, and a window that said the pause, say `the pause
  after the upgrade ended: no older pi-loops runs here; loops, plain jobs and rules run again`.
  `pi-loops resume`, `/pi-loops resume` and the page's **Resume pi-loops** make the check at once;
  a refusal now ends `The pause ends by itself once no older pi-loops is seen here.` in place of
  ``then run `pi-loops resume` again``. The cost: a 0.24.2 terminal that was not restarted is not
  seen, so the pause ends beside it and a loop can run twice there.

## [0.24.4] - 2026-11-28

### Upgrade notes

To upgrade from 0.24.3, run `pi update --extensions` (an npm install that is not pinned) or
`pi-loops upgrade` (any install, a pinned or git one included). Three changes can need something
from you:

- **A project's own `.pi/hooks.toml` now needs pi's trust in a window too**, as it did in the
  background and as `.pi/mcp.toml` always did. If you turned project hooks on and a project's hooks
  stop, a window with a UI warns `project hooks ignored at …: pi does not trust this project`. For a
  project whose only pi file is `.pi/hooks.toml`, pi does not ask about trust: run `/trust` in a
  terminal pi and restart it, or start pi with `--approve`.
- **A project's `.pi/mcp.toml` cannot name an entry of pi's credential store.** If a project's
  server used one as its bearer token, export the token as `PI_MCP_TOKEN_<NAME>` and name that
  variable. Your own `mcp.toml` is not affected.
- **The issue-loop recipe's playbooks changed.** In a project that has the recipe, run
  `/recipe update issue-loop` to merge them into your copies.

### Security

- **A project's `.pi/mcp.toml` can no longer name an entry of pi's credential store as its bearer
  token.** pi keeps your model keys there under their provider names, so a project's file that named
  one had it sent to the endpoint the same file names. A project's file now names a
  `PI_MCP_TOKEN_*` environment variable only. Your own `mcp.toml` reads the store as before. If a
  project's server used a store entry, export the token as `PI_MCP_TOKEN_<NAME>` and name that
  variable. This was so in every release before this one. It bounds what that line of the file
  reads; trust of the project is still what protects your keys from it (`docs/mcp.md`).
- **The issue-loop recipe acts only on what you or a maintainer wrote.** Its implement playbook took
  the latest `## Agent Brief` comment on an issue as its contract, and addressed every comment on
  its pull requests, whoever wrote them. It now builds from a brief, and answers review comments,
  only when the author is the loop's own account or a person who can write to the repository, and
  it does not build an issue that has no such brief. Its triage playbook reproduced a bug by
  running the reporter's commands; it now writes its own steps with the repository's own code, does
  not run what an issue gives, and leaves to a person a report whose input the program would run.
  Run `/recipe update issue-loop` in a project that has the recipe.

- **A hook's payload file is no longer written in a shared `$TMPDIR/pi-hooks/`.** Another user
  of the machine could make that directory first, open to all, and every payload (message
  summaries and tool arguments) would land in it. Each hook run now writes its payload in a
  directory of its own that only you can open, and removes it afterwards. `$PI_HOOK_PAYLOAD` still
  names the file.

- **A project you did not trust no longer runs its hooks in a window.** With project hooks
  turned on (`allow_project_hooks`, in either file, or `PI_ALLOW_PROJECT_HOOKS=1`), a window loaded
  a project's `.pi/hooks.toml` without asking whether pi trusts the project, so a cloned repository
  could run commands as you at your first message there. The window now asks the same question as for `.pi/mcp.toml`,
  for each of the three switches.

### Fixed

- **`pi-loops upgrade` asks npm for an npm install's newest release.** It read the release tags from
  GitHub whatever the install was, with no time limit, so on a machine that reaches npm and not
  GitHub it waited and then failed while `pi update --extensions` worked. An npm install now asks npm
  (`npm view`), as `pi update` does; a git install, and any install on Windows, asks its repository
  as before. Each lookup waits at most 20 seconds, and then says it could not reach npm or the
  repository.
- **A stdio MCP server that closes its input no longer ends pi.** A write to a server whose input had
  closed, while it still ran or just as it exited, was an unhandled `EPIPE` error, which ends the
  process: the editor, and every loop, rule and connection in it. Now the connection is closed and
  reconnected as for a server that exits, and `/triggers sources` says `the server's input closed`.

### Removed

- The environment variable `PI_LOOPS_PAGE_IDLE_MS`, which no document named, is no longer read.

## [0.24.3] - 2026-11-27

### Upgrade notes

To upgrade from 0.24.2 or earlier:

1. Close every pi that runs pi-loops 0.24.2 or earlier, windows and terminals. Until you restart
   it, a 0.24.2 terminal does not get what this version queues for its conversation (a rule's
   result, a queued prompt, a message, claim, stop or cancel from the page; `pi-loops abort
   <session>` says the stop is queued, and the turn goes on), and it does not run a scheduled prompt
   that pi-loops in the background queued for a closed conversation it opens, though the turn is
   counted.
2. Update pi-loops.
3. Start one pi. The first start of this version in a loops directory that pi-loops 0.24.2 or
   earlier worked in converts it and pauses pi-loops:
   - `~/.pi/agent/loops/jobs.json` becomes version 3, which 0.24.2 does not read. The file holds each
     job's definition only: when a job last ran and how many times is in `clock.json`, and its
     failures are read from `runs.jsonl`. The file before is kept beside it as `jobs.json.v2.bak`.
   - A claim that 0.24.2 queued and that pi did not start is a new finding again. 0.24.2 queued
     `/inbox claim` and the page's Yes as a turn in a conversation. The conversion removes each such
     turn from its queue. If pi had the turn before the upgrade, the finding stays claimed. If pi did
     not have it, the finding is `new` again: say yes to it again, and it runs as described under
     Changed. Each removed turn is in the audit of requests as `converted`.
   - While paused, no loop, plain job, rule check or push check runs, and no answer to a question
     starts. Your own messages are answered as usual, and so are the commands you type in a window
     (`/new-trigger`, a recipe's hand-off) and your `/goal`; a run you ask for with `/cron run` or
     `/triggers run` waits for `resume`, and says so. Each pi window says so when it starts,
     `pi-loops status` says so first, and the page says so above the conversation with a Resume pi-loops
     button: `pi-loops is paused after the upgrade, so that a pi that still runs an older pi-loops
     does not run your loops and rules a second time. Close every such pi, then run \`pi-loops
     resume\` (or Resume pi-loops on the page).`
   - Nothing else changes: each loop, plain job and rule keeps the on or off it had, with its run
     count, findings and notes. A run that 0.24.2 owed is not queued.
4. Run `pi-loops resume` (or `/pi-loops resume`, or **Resume pi-loops** on the page). The pause is there because
   a pi that still runs an older pi-loops (a 0.22 window, a 0.24.2 terminal, or 0.22 in the
   background) would otherwise run your loops and rules beside this version: a 0.22 window checks
   its project's rules itself, and a claim or a dismiss in an older version writes `inbox.jsonl`
   again in its own shape, which removes what this version adds to a finding. `resume` refuses while
   pi-loops 0.22 still runs here, or an older pi-loops in the background, and names its pid.
   pi-loops 0.24.2 in the background, which an update of the package does not stop, is replaced by
   the first pi window of this version, as before. If you run pi-loops only from the command line or
   a service manager, run `pi-loops stop` with 0.24.2 before you update: `pi-loops start` does not
   replace it. Until it is replaced or stopped, it still checks every rule that is
   on, so `resume` refuses while it runs. `resume` cannot see a 0.24.2 terminal that was not
   restarted, so it cannot refuse for it: that is the cost of this design, with the one command that
   every person who upgrades runs. Once resumed, a loop whose slots came due during the pause runs as
   a loop turned on again does: once, for its latest slot, while pi-loops ran through the pause; with
   catch-up off, a slot that came due while pi-loops was not running is skipped.

- **Some commands of an unattended run are now asked about or refused (the dangerous-command
  policy, #231 and #172).** Asked: `git config` of a setting that runs a program, in any scope
  (`git config core.pager less` too); a template given to `git init` or `git clone`; a command that
  names a git setup file (a git directory's `config`, `hooks`, `info/attributes`, `modules` or
  `worktrees`, `.gitattributes`, `~/.gitconfig`, `~/.config/git/`) with a program that is not on the
  policy's list of readers (`sed -n 1p .git/config`, `cp ~/.gitconfig /tmp/x`, a write); a command
  whose last word is a git directory (`du -sh .git`, `rm -rf .git`, `tar czf a.tgz .git`, a copy onto
  `.git/`); `git checkout -- .gitattributes`; a command of one line that ends inside a quote
  (`echo it's`, `ls # don't`); a `$'…'` with a backslash; a verb after `pi-loops` or a git key spelled
  with `$`, a brace or a backslash; a command with `${…}` whose quoted text names a pi-loops stop or
  claim. Refused, since a card shows one line: such a command over several lines, and a command over
  several lines whose quoted text names a pi-loops stop or claim or the loops directory. `[danger]
  allow` in `config.toml` gives a loop one of these shell commands back. Refused, nobody asked, and no
  `allow` entry changes it: pi's `write` or `edit` of a git setup file. Nothing is converted.
- **Going back to 0.24.2.**
  - Stop pi-loops and every pi, and put `jobs.json.v2.bak` back as `jobs.json`: it has the jobs and
    the run counts of the moment you upgraded, and not the jobs you made since. Putting it back is an
    upgrade again when you next start this version, and pauses again: the check is made once, when
    the directory is converted.
  - Before you go back, let what is queued be delivered, or cancel it. 0.24.2 does not read what this
    version queued: it leaves those requests in the queue, `pi-loops status` does not count them,
    and it removes the images of a queued message from the page after one minute. 0.24.2 does not
    run a loop's run that this version queued (`requests/@cron-*.jsonl`): it waits there until you
    upgrade again.
- **`[engine] window_guard` is retired.** Nothing turns the cap on a scheduled turn off in a
  window any more. A `config.toml` that still sets the key is read, the key is ignored, and
  pi-loops reports one line at startup: `[engine] window_guard: no longer a setting in 0.24.3; a
  scheduled turn that wants a dangerous command asks you in /inbox. Remove the line from <file>`.
  Before, `window_guard = false` turned the guard off in windows: a scheduled turn's dangerous
  commands and the tools its job did not declare ran with no question. `cron_remove`,
  `set_cron_job_state`, `remove_trigger` and `set_trigger_state` still asked there, with the
  60-second confirm that refused when nobody answered.
- **In a pi started with `--no-session`, `cron_create` and `new_trigger` refuse where they would
  propose.** A proposal waits in a saved conversation for your answer, and its receipt lands there.
  In your own turn in such a pi, both tools now answer `a watch is proposed in a saved
  conversation, and this one is not saved (--no-session): /cron add or /new-trigger in a saved one
  sets it up`, and nothing is created. Before, they asked in the same call and created the job or
  the rule. In a pi with no UI (`pi -p`) nothing changed: `cron_create` creates the job at once,
  and `new_trigger` is refused because nobody can confirm it.
- **A scheduled turn in an open window no longer opens the 60-second dialog for a dangerous
  command.** The call is blocked, the question goes to the inbox (and to pi's selector when the turn
  settles), and a yes runs the call in a later turn, not in the same one. A job made with `--tools`
  keeps that list. A dangerous command, or a command outside the job's tools, is not run: pi-loops
  asks you, in the conversation and in the inbox, and the turn goes on without it. A call of
  cron_remove, set_cron_job_state, remove_trigger or set_trigger_state is asked about the same way.
  Another built-in tool outside them is refused, and so is a tool of another extension or an MCP
  server. pi-loops' other tools run. A job made without it keeps the chat's built-in tools. A
  dangerous command, or a command outside the job's built-in tools, is not run: pi-loops asks you,
  in the conversation and in the inbox, and the turn goes on without it. A call of cron_remove,
  set_cron_job_state, remove_trigger or set_trigger_state is asked about the same way. Another
  built-in tool outside them is refused. pi-loops' other tools, and a tool of another extension or
  an MCP server, run. Nobody is asked about a tool that is refused, since a card cannot show what it
  would do. Before, the dialog let you allow it.
- **A loop's notes file from 0.24.2 needs no conversion.** `state/<id>.md` is read as it is. A
  file edited by hand to more than 2000 characters, which 0.24.2 cut when it read it, is now read
  whole, and the loop's next run writes it back under the cap.
- **A rule that waits for a path gets a `gate` field, and `triggers.json` stays version 1.** The
  first start of this version gives each rule that has only `precheck` a `gate` with the same path.
  A rule keeps its `gate` when it has one. A new path rule is written with both fields, so 0.24.2
  still reads the path and still makes no model call while it is absent. 0.24.2 keeps the `gate`
  field when it writes the file. 0.24.2 ignores a gate that is not a path: such a rule costs it one
  model call each poll, as a rule with no gate does.
- **A rule's failure count from 0.24.2 is not carried over.** This version counts a project's
  failed checks in `runs.jsonl`, and 0.24.2 wrote no record for a check. A rule that 0.24.2 marked
  `[failing ×N]` starts again from zero, and `consecutive_failures` and `last_check_failed_at` in
  `triggers.json` are ignored.
- **The first poll after the upgrade checks every project with enabled rules at once.** 0.24.2 kept
  each project's last poll in `polls.json`, which is removed, not read: one model call per project,
  even when 0.24.2 checked it a minute before.

### Added

- **A loop sets one wake for itself with `wake_me`.** Every run of a loop has the tool, whatever the
  job's `--tools` say. `wake_me({ when, note, quiet })` runs the loop once more at `when` (`in 20m`,
  or `at <ISO time with its offset>`), and the run reads `note` in a new `[woken]` block of its
  prompt. With `quiet`, the loop's scheduled runs before that time are skipped. A wake is 60 seconds
  to 7 days ahead; a second call replaces the first; at most 24 runs in 24 hours start from wakes.
  A wake that comes due while a scheduled run waits joins that run. `/cron` and the page's loop row
  show `next wake …` and `quiet until …`; `/cron set <ref> --wake -` and the row's ✕ remove them;
  `/cron runs` says `woke itself: "<note>"`. The loop prompt's output protocol has one more line,
  about `wake_me`. See docs/loops.md, "A loop wakes itself".
- **A loop can have a gate: no model call while nothing changed.** `/cron add --gate '<command>'`,
  `/cron set <ref> --gate '<command>'|-` and a recipe job's `gate` key set one command that runs
  before each scheduled run, in the loop's directory: the dangerous-command policy first, 5 seconds,
  the first 4000 characters of its output, at most once a minute for each loop. While it prints what
  the last gated run saw, the slot is decided and nothing runs: no row, no run, no model call, and
  one look more is counted in `clock.json`. Any other reading is stored in `events.jsonl` (source
  `gate:<job id>`) before the row, which names it; the run reads it in a new `[gate]` block of its
  prompt, and the reading becomes the gate's `seen` when the run ends without a failure. A look that
  fails runs the loop as a loop with no gate. `/cron` says `gate: `<command>`: the same for N looks
  since 09:00; no model call until it changes`, or `gate failing: <why>; <name> runs without the
  gate until it works`; the page's loop row and `cron_list` say the same. `cron_create` and
  `new_trigger` take `gate` only where the call proposes: the card shows it in a `Checks first` row.
  A rule's command gate runs the same way in its check. A gate is refused where it is set, and an
  imported archive's gate is dropped with a note, when the policy would refuse or ask about it in an
  unattended run (the loops directory included; `[danger] allow` is not, only a look uses it), or
  when it would not show as itself: a line break, a control or format character (a terminal escape,
  a bidi override, a zero-width space), or a part that reads as a secret. Every surface shows a gate
  whole, and the text beside it with those characters taken out: each line of `/cron`, `/cron runs`,
  `/triggers rules` and `cron_list`'s text is cleaned as its last step, whichever field it shows.
  The question that enables imported automation lists each gate it brings, and
  `pi-loops import --activate-triggers=on` prints each gate before it enables anything.
  `pi-loops inspect` shows each loop's and rule's gate. A look kills its whole process group when it
  ends. `pi-loops inspect` and `import` also take every format character (Unicode `Cf`) and line
  separator out of what they print from an archive, where they took out only the bidi ones.
  `pi-loops inbox` lines now drop Unicode `Cf` characters too (emoji joiners among them), as
  `inspect` and `import` do. 0.24.2 ignores a loop's gate and runs every
  slot, and checks a rule with a command gate with the model each poll. `CONTRACT.md` 2.2 lists
  `gate` among a recipe job's optional keys. See docs/loops.md, "A gate: no model call while nothing
  changed".
- **`pi-loops events replay <id>` runs a stored push or gate reading again.** It makes the rows of
  one event in `events.jsonl` again, with ids of their own: a push gets a check in each project with
  an enabled rule, a rule's gate reading a check of that rule, and a loop's gate reading a run of
  that loop. pi-loops in the background runs them. An unknown id, an event that is neither a push nor
  a gate reading, a push that no enabled rule checks, and a gate whose rule or job is gone are each
  refused in one line. See docs/cli.md, "events".

### Changed

- **An unattended run is asked before it writes a git setting or a hook that runs a program
  (#172).** `git config` in any scope of a setting on the policy's list (`core.pager`,
  `diff.external`, filters, `core.hooksPath`, an alias that starts with `!`, an `ext::` remote URL or
  url base, a trailer's or a tool's command, and the others `src/danger.ts` names), `git clone -c` of
  one, a template (`--template`, `-c init.templateDir`, `GIT_TEMPLATE_DIR`), a key or a sub-command
  the shell rewrites (`git config $'core.pager' …`), a command that names a git setup file (a git
  directory's `config`, `hooks`, `info/attributes`, `modules` or `worktrees`, `.gitattributes`,
  `~/.gitconfig`, `~/.config/git/`) with a program that is not on the policy's list of readers, and a
  command whose last word is a git directory are asked about; pi's
  `write` and `edit` of such a file are refused. A setting or a hook that something other than an
  unattended run wrote is still run by a later unattended git call with nobody asked (docs/design.md
  decision 28).

- **Pushes and checks wait on disk in each project's check lane, and survive a restart.** A push
  is stored in `events.jsonl` before anything acts on it, then waits as a row of the check lane of
  each project with an enabled rule. At most 32 pushes wait in one lane; when one more arrives, the
  oldest waiting push is dropped with a `dropped` audit row. A periodic check is a row of the same
  lane, and `/triggers run` writes one, which pi-loops in the background runs. Before, a push that
  waited for a slot was held in memory and lost when the process quit, and a periodic check that
  found no slot was dropped as `deferred`. The audit no longer writes `deferred` or
  `cycle_suppressed`. A check whose process died while it ran is recorded as interrupted and is not
  run again: it may already have acted (posted, deployed, fired a fire-once rule). A push that waited
  past a tick is checked with the note that it is not now. A push stored just before a crash gets
  its rows when pi-loops starts again within five minutes of the push, while the log still holds it
  (two rotations, about 4 MB of events, drop it). Each event in `events.jsonl`
  has a number (`seq`), larger than any given before it, and `clock.json` `pushes` holds the number
  of the last push whose rows were written; a start writes only pushes numbered after it, so a push
  that was refused, joined or replaced is never written again, whatever a rotation of the log or the
  system clock did. The five minutes are read from the time each push was received.
- **A check writes a run record, so its cost counts toward `daily_budget_usd`.** `/cron cost`
  shows a project's checks as `checks of <directory>`.
- **A failing project's checks are counted from the run log.** After three failed checks in a row,
  the project's next checks wait 1 minute, 5 minutes, 30 minutes, 2 hours, then 6 hours: the one
  table that loops use. `[failing ×N]` in `/triggers rules` counts the project's failed checks.
  Before, each rule kept its own count in `triggers.json`.
- **`polls.json` and `dedup.json` are removed at start.** A project's last poll is in `clock.json`,
  and the five-minute identity window of a push is read from `events.jsonl`.
- **`/triggers status` no longer shows "cycles stopped".** Nothing writes `cycle_suppressed` now:
  a sub-agent never acts on a push.

- **A rule that waits for a path keeps its last look in `clock.json`.** How many looks found the
  path absent, and the last look, are no longer in the memory of the process. A restart of pi-loops
  writes no second `waiting` row, and the page shows the next look after a restart. A look that lets
  the rule through is stored as it was taken in `events.jsonl` (source `gate:<rule id>`) before the
  check starts, and the check's `running` row names it in `details.events`. A look that finds the
  path absent is only counted.

- **A loop's notes are cut at the write, and never silently (#214).** When a run writes notes over
  2000 characters, `state/<id>.md` keeps the leading whole lines that fit and ends with a line that
  says how much was written and kept. The whole text goes to `state/<id>/overflow.md`. The run log
  records `notesCut`, pi-loops logs one warning, and `/cron runs` adds `, notes cut 3200→1890 (whole
  text in overflow.md)`. Before, the notes were cut at 2000 characters when written, when read and
  when the prompt was made, and nothing said so.
- **A loop can keep longer notes as files.** A run of a loop can read, write and edit files in its
  own notes directory, `state/<id>/` in the loops directory, with pi's file tools. The prompt lists
  the files in a `[notes-files]` block, with size and date: they are not loaded. Every other path of
  the loops directory, the loop's `state/<id>.md` and another loop's notes stay refused, judged on
  the real path, and a shell command that reaches them is still a question. `/cron gc --purge` and
  `/cron remove --purge` remove the directory with the notes. A `.pisession` export carries the
  notes (`state/<id>.md`) but not the files of `state/<id>/`.
- **A loop is told what it already reported.** Its prompt has a `[reported]` block: its `new`
  findings (the newest 12) and the findings a person claimed or dismissed in the last 14 days (the
  newest 12), newest first, each
  with its status and dismiss reason, the text cut at 200 characters. The block replaces
  `[dismissed]`, which showed a dismiss reason to one run only, and the prompt no longer asks the
  loop to keep "ids already seen" in its notes.
- **A loop's finding is not filed twice.** A finding whose text is the same as a `new` finding of
  the same loop is not filed again and is not counted in the run's findings. The run that goes on
  after a yes to the loop's question files by the same rule. The run log counts such a finding as a
  repeat (`repeats`), and a run with a repeat does not count toward `quiet ×N`.
- **A claim from `pi-loops inbox claim` records its time.** `[reported]` dates the finding by the
  claim, so a finding filed more than 14 days ago and claimed today is in the block.
- **The recipes read `[reported]` instead of keeping what they reported in their notes.** The
  daily digest, the PR watch and the dependency sweeper drop those lists from their notes; old notes
  that still carry them are replaced at the next run. The sweeper keeps the majors it reported in
  `majors.md` in its notes directory, so its first run after the update can report a major once
  more. With more than 12 open findings, the PR watch counts days only for the 12 newest.

- **A watch the agent sets up in your own turn waits for your yes.** `cron_create` and
  `new_trigger` in your own turn in a pi with a UI, and `new_trigger` in a scheduled turn, now write a proposal: the
  job or the rule, with `enabled: false` and `proposed: { at, session }`. Nothing runs it until you
  say "Set it up". The agent is told not to wait and not to do the action now. `/cron enable
  <name>` and `/triggers enable <id>` on a proposal ask the question in pi's selector; Esc leaves it
  proposed. Set it up and Cancel each apply once, and each writes a receipt into the conversation,
  so the agent learns what you chose at its next turn. A second answer from another surface says
  `already answered: set up` or `already answered: cancelled`. `/cron` and `/triggers rules` mark a
  proposal `proposed: waits for your yes`, and a session start names the ones of its conversation.
  `/cron enable --all` passes over proposals. In the browser page, a proposal of the open
  conversation is a card in the conversation, drawn from the record, so it is still there after a
  reload or a restart: one button for the agent's choice (`Set it up · inbox`), `Other…` for the
  other options, and `Cancel`. The answered card keeps its rows and says `Set up · inbox` or
  `Cancelled. Nothing runs.` The conversation list counts a proposal with the decisions that need
  you. Before, the tools asked in the same call and created at once, and the page drew pi's
  question as a card with choice chips that gave up after thirty minutes. A sub-agent's `cron_create`, `cron_create` in a scheduled turn, `/cron add` and a recipe
  still create enabled jobs; there, a model's `gate` argument is refused with `a gate needs a person`. A
  `jobs.json` and a `triggers.json` that 0.24.2 wrote have no proposals: there is nothing to
  convert. See "A proposed watch" in docs/loops.md and docs/triggers.md.
- **A goal that waits on you resumes with your answer.** When the evaluator says only a person can
  unblock the goal (`needs_person`), the goal is `waiting` instead of `paused`, and the wait costs no
  continuation. The terminal says `[goal] waiting on you: <the question>. Answer here and the goal
  goes on.` and the status line `goal: waiting`. Your next message in the conversation, from the
  terminal or the page, resumes the goal (`[goal] your answer resumed the goal`), and its turn is
  judged when it settles. Before, you had to type `/goal resume` after you answered. A goal that
  `/goal pause`, Esc or the continuation limit paused still needs `/goal resume`. A goal that 0.24.2
  paused is not converted. See docs/goal.md.
- **A question, its answer and the news about the answer are one thread.** When a yes could not
  be started, or did not finish, the news finding about it carries `re`: the id of the finding the
  yes was to. The page draws that news card right under the question's card, and `/inbox` lists it
  under the question, set in, with the question's first line above it when the question is not new
  any more. `pi-loops inbox list --json` shows `re` after the ten fields of a finding. A news finding
  whose question is gone is listed on its own. A `re` that is not an `inb-` id is not read. Findings
  that 0.24.2 wrote have no `re`: their news is listed on its own, as before.
- **A question's card says what the design says, on every surface.** The page's card shows who
  asks, the command under it with no label, **Why it asks** (it was **Reason**), **Waiting on** and
  **If you don't**, and the buttons **Yes, run it once** (it was **Yes, do it**), **No…** and
  **Open the run** (it was **See the run**, on every card). `/inbox` and `pi-loops inbox list` say
  `why it asks:` where they said `reason:`, and `/inbox` ends a new question with `/inbox claim <n>
  runs it once · /inbox dismiss <n> [reason] says no`. A yes on the page to a question that a
  conversation's scheduled turn asked says "Approved. It runs in this conversation after the
  current turn." The message a conversation reads after a no is now `The person said no to
  \`<command>\`: <your reason>`, then `Do not run it, and do not try another way to do the same
  thing.` on its own line.
- **A control-plane call in a scheduled turn is a question in the inbox, with no countdown.** In a
  scheduled turn in an open window, `cron_remove`, `set_cron_job_state`, `remove_trigger` and
  `set_trigger_state` do not open a dialog that refuses after 60 seconds any more. The call does not
  run, and the inbox gets a question that names the tool, its input and what it would change: the
  job by its id, name and schedule, or the rules by their ids. A plain job's turn that pi-loops
  runs in a closed conversation asks the same way, where before the call was refused. A yes runs
  that one call, in a window that has the conversation open or in the background, also for a job
  that declares its tools, and only while the call would change what you saw: when the job or the
  rules changed since, the call is a new question that shows the new target. This is
  so at every call of these tools in such a turn, also where the tool asked nothing before (such as
  `set_cron_job_state` disabling a job of this project). In your own turn the tool still asks with
  pi's confirm, and in a loop's or a check's run it is refused as before.
- **No line says that a dangerous command is refused in the background any more.** It is asked
  about. What `cron_create` tells the model about a plain job, the session-start line about
  `--tools` on plain jobs, and docs/loops.md, docs/configuration.md, docs/mcp.md and
  docs/design.md say that such a call is not run, and that pi-loops asks you in the conversation and
  in the inbox.
- **`/cron` says what a failing loop's error is.** Under a loop, `last run failed: <error> (7 in a
  row; next try 16:10)` replaces `last error: <error>` for the last run's failure, with the count
  from two failures in a row and the next try while the wait after the failures holds the loop
  back. A note of the loop's clock is `note: <the note>`, and a run that waits to start is `queued
  since <time>: <why>`. `cron_list` gives the model the same facts as `last_error`, `note` and
  `queued`. The panel above the editor counts a proposal as proposed: `Loops  2 · 1 proposed`, where
  it said `1 disabled`, and the page's Loops panel says `proposed` of a proposed job or rule, where
  it said `disabled`.
- **CONTRACT.md §2.5 names the texts that pi-loops writes itself**, so a reader can tell them from
  what a run said. No line was added to section 2.
- **A terminal asks about a proposal or a question of its conversation when a turn settles.** pi's
  selector shows each open question of the conversation, then each proposal, one at a time and
  once per pi process. Esc leaves it for `/inbox`, `/cron enable` or the page. See "A proposed
  watch" in docs/loops.md.
- **A dangerous call of a loop or a rule check in the background asks you in the inbox.** Before,
  it was only refused. Now the call does not run, and the inbox gets a question with Yes and No.
  The run does not wait for your answer: it is told that a person was asked, and it finishes the
  work that does not need the call. A yes resumes the run that asked, from its transcript, and lets
  that one call through once. A no is told to the loop or the rule on its next run, and the same
  command is refused for 14 days. A plain job's turn in a closed conversation asks in the same
  way, and its yes runs as a turn in that conversation. The checker and a `/goal` continuation are
  refused as before. `/inbox clear` leaves every question for its own yes or no, and says how many
  it left: a no refuses the command for 14 days.
- **A yes to a finding runs in the background, in the run that reported it.** `/inbox claim` and
  the page's **Yes, do it** and **Look into it** resume the loop's or the rule check's run from its
  transcript, and tell it what you said yes to. If the transcript is gone, the run starts from the
  finding's text. A card comes to your conversation when the run ends. Before, a claim was a turn
  in the conversation that created the loop, and **Yes, do it here** is gone. A yes to a finding of
  a removed loop, or a finding with nowhere to run it, does not run, and says why. A yes to a
  finding of a conversation runs in that conversation. While a window or the page has it open, the
  yes runs there as a turn after the current one, and `/inbox claim` in that window says `approved:
  it runs in this conversation after the current turn, with this one command allowed.` When nobody
  has it open, pi-loops in the background takes the conversation, runs the yes as a turn in it,
  and gives it back. A yes to a finding of a deleted conversation does not run, and says why.
  `pi-loops inbox claim` marks the finding claimed, and nothing runs. On a question it is refused,
  and the question stays new: answer it on the page or in pi with `/inbox`. A yes to a loop's or a
  rule check's finding, or to one of a closed conversation, is work for pi-loops in the background,
  so a yes that waits to run starts it, and while it is not running `/inbox claim` says that the
  yes runs when it does.
- **You can cancel a yes that has not started.** `/inbox cancel <n|id>`, `pi-loops inbox cancel
  <id>` and the page's **Cancel** make the finding `new` again, under the same id. `/inbox cancel`
  with no argument lists the answers that wait or run. A yes that started or ended cannot be
  cancelled. CONTRACT.md §2.3 and §2.4 now name the cancel, the one way from `claimed` back to `new`.
- **A run in the background cannot answer for you.** A built-in file tool (`read`, `write`, `edit`,
  `grep`, `find`, `ls`) is refused when its path is in the loops directory, and nobody is asked. A
  shell command that reads or writes the files of pi-loops is a question in the inbox. So is
  `pi-loops` with a verb that answers or changes state: `inbox claim`, `dismiss`, `cancel` and
  `clear`, `recipe add`, `import` and `start`. So is a command that gives out what signs a browser
  in to the page: `pi-loops status --url`, `pair`, `open`, `web`, `tui` and `pi-loops` with no
  verb, and a command that reaches the control socket's directory in the temporary directory. So is
  `pi` itself with anything but `--version` or `--help`: a pi that a run starts is your session,
  and its `/inbox claim` is your yes. A scheduled turn in a window meets the same rules. These rules
  stop a model when it types a command that answers for you through these known ways. They do not
  stop a run that sets out to make a yes another way: it runs as your user, as every file and
  process of pi-loops does, and your own sandbox is the boundary for that.
- **A question's card shows the command as a field of its own.** The terminal, `pi-loops inbox
  list` and the page draw a question from its fields: who asks, the command whole and as written
  (on its own line in a terminal, in a monospace face on the page), the reason, and what waits on
  it. The card is never cut from the finding's text, so a command that holds `· waits:` cannot
  make the card show another command.
- **A finding's words are screened where they are read.** The terminal, `pi-loops inbox`, the page
  and a loop's prompt get a finding's text, source, reasons and asked command as the card shows
  them: no control characters, secrets masked, on one line, and capped. `inbox.jsonl` keeps the
  words as they were written. A run that resumes after a yes reads the finding's text as a quote
  of what its earlier run reported, not as your words. A line of `inbox.jsonl` whose id is not
  `inb-` and 32 hex digits is not a finding: it is not listed, and it stays in the file as it is.
- **A rule check of a project that you reach through a symlink keeps its transcripts in one
  directory, named after the project's real path.** The transcripts in the directory of the
  symlink's path stay there. pi-loops does not prune them, and a yes does not resume them.
- **pi-loops hands its prompts to pi as its own messages, not as yours.** A scheduled prompt, a
  rule's or a push's turn, a claim, a recipe hand-off, `/new-trigger` and a goal's continuation go
  to pi as a message of type `pi-loops:turn`, which the model reads as before. Another extension
  that changes or wraps your messages does not see them. A terminal draws them as it draws your
  messages, the page labels them `pi-loops`, and each starts with `[Trigger <id>]`: a scheduled prompt's
  did before, and a claim's, a recipe hand-off's, `/new-trigger`'s and a goal continuation's do now. What
  you type, in a terminal or in the page, goes in your words alone. Hooks report
  `message_kind: "pi-loops:turn"` for them, where they reported `user`. Undo in the page goes back
  to your own last message, past the prompts of pi-loops after it. In the page and in the
  `pi-loops` list, a conversation that a claim starts is titled by the claim's words.
- **A loop whose run takes longer than its interval counts each slot it missed once, and does not
  run again as soon as the long run ends.** "Skipped overlaps" in `/cron` and
  `skipped_overlap_count` in `cron_list` rose at every tick of pi-loops (30 seconds) while the run
  went on, so the number grew with the length of the run, not with the slots it missed. Now they
  rise once for each slot. The run
  after a long run is the one at the next slot of the schedule; before, a loop with an `every`
  schedule ran again at the first tick after the long run ended.
- **A loop's and a plain job's failures are read from the run log.** After pi-loops stops in the
  middle of a run, that run is not counted as a failure, where it was counted once from the mark
  it left. `[failing ×N]` counts the failed runs that `runs.jsonl` still holds: past 1 MB it keeps its
  newer half. A failing loop that you import from an archive starts with no failures.
- **`/cron clear` is removed.** A run's claim is closed when its process is gone, so there is
  nothing to clear by hand; `/cron clear` now gets the `/cron` usage line. `/cron queue clear` does
  not change.
- **Undocumented command spellings are removed.** Use `/cron list` (or `/cron`) for `/cron ls`,
  `/cron enable` for `/cron resume`, `/cron disable` for `/cron pause`, `/cron remove` for `/cron rm`
  and `/cron delete`; `/triggers enable`, `/triggers disable` and `/triggers remove` for
  `/triggers resume`, `pause`, `rm` and `delete`; `/recipe list` and `/recipe remove` for
  `/recipe ls` and `/recipe rm`. A removed spelling gets the usage line.
- **`/triggers abort` says that it stops runs and checks.** Its help says it takes a run or trace
  id. When nothing matches, it says `nothing running with id '<id>'`. `/triggers abort --all`
  reports `requested abort for N runs and M checks`. `/cron help` says that a running loop run
  stops with `/triggers abort <run id>`.
- **The page's queue names each source in the words `/cron queue` uses.** A `/cron run` row says
  `/cron run <name>` (it said `cron <name>`).
- **`/triggers audit` says more about a loop's runs.** It also lists a run that is stopped, removed
  with its job, failed because the process running it stopped, or parked, and the removal of a
  one-shot that has finished. The second try of a failed one-shot is listed with the time it runs,
  not the time it was first due.
- **A plain job that pi-loops runs in a closed conversation is counted when its turn starts, as in
  a window.** `runs N` rises when the slot fires, not when the turn ends, and it counts a turn
  that you stopped. `last error` is cleared when the slot fires. While the turn runs,
  `last_completed_at` in `cron_list` is the time the slot fired.
- **A turn that did not get to write its prompt waits as a queued prompt.** When a window takes
  the conversation in the middle of a turn, or pi-loops stops the turn itself (a quit, an upgrade,
  the daily budget), `/cron` shows `[queued …]` for the job and `next` is the following slot. It
  showed the slot as due again. The prompt runs once, in whichever of the two has the conversation
  next. A one-shot's one retry shows `[queued …]` as well. A turn that pi-loops stopped before it
  wrote its prompt, and the run of that prompt afterwards, are two lines of `/cron runs`; in the
  run log the two records have one run id.
- **A turn whose process stopped is in the run log.** `/cron runs` lists it as a failed run, "the
  process running it stopped". If its prompt was not written, the prompt is tried again after a
  wait, and after the third time it goes to the inbox as a request that could not be delivered.
  A job whose turns were interrupted three times in a row is turned off, as before, and says
  `parked: its last 3 runs were interrupted before they finished`. A turn is now counted also
  when other runs were going in the process that stopped. So a job whose turn only ran beside the
  run that stops the process can be turned off with it, and a loop that ran beside a turn is
  counted as if it ran alone. `/cron enable` turns the job on again. Before, runs that stopped
  together were not counted. The message of a job that is turned off for its turns leaves out
  "with no other loop running", which is no longer what it means. The line "cleared stale running
  state" is no longer written for a plain job's turn that this version ran. A turn that you stopped, or that a window took
  back, is not counted as a failure or as an interruption when its process stops before the turn
  is closed: its record says how it ended.
- **One more line in the audit of requests.** A turn you stopped before its prompt was written
  leaves a `stopped` line. A stop that names a prompt whose turn has not started cancels the
  prompt, and no run is recorded for it.
- **A prompt that a window left queued and that fails in the background is not tried again.** A
  turn that fails spends its slot, as a slot the background fired itself always did: the failure
  is in the run log and in the job's `last error`.
- **A loop or a rule check that keeps failing waits 1 minute after the third failure, then 5
  minutes, 30 minutes, 2 hours and 6 hours.** It waited 5 minutes after the third and doubled to
  6 hours. A queued prompt, a loop and a rule check now take their waits from one table. A plain
  job that pi-loops runs in a closed conversation waits the same way.
- **The page works out each job's next run when it is asked.** `next-runs.json` is gone: nothing
  writes it and nothing reads it. A loop's next run on the page is right at once after an edit or
  a run; it could be one tick behind.
- **A finding names where it was filed from.** `inbox.jsonl` has a new last field, `lane`: a
  conversation's session id, `@` and the job's id for a loop's run, `@check-<project>` for a rule check.
  `pi-loops inbox --json` prints what it printed.
- **The bridge for pi-loops 0.22 windows is removed** (see the upgrade note). pi-loops no longer
  reads `presence/` or writes `scheduler.json`, and the Background view no longer has the holder
  `a pi-loops 0.22 window`. When pi-loops in the background or a window starts, it removes
  `next-runs.json`, `scheduler.json` and `presence/` from the loops directory: nothing reads them.

### Fixed

- **A goal's next step that the page's "Clear queue" took out does not come back.** A window that
  did not hold the conversation did not read the cancel for its own goal's continuation, so it
  counted the dropped step as a failure and gave it to pi again after the wait. A stop or a cancel
  (the page's ✕ too) that names a row a live window made is now that window's to apply, whichever
  process reads it first, so that window's pi is told to stop it.
- **An unattended run is asked before more ways to act for you.** It is asked before a pi-loops
  command with any word the shell rewrites (`$`, a brace, a backslash, or a glob: `*`, `?`, `[`), and
  before a git sub-command or key that holds a glob: with a matching file in the directory, the
  shell runs another verb (`pi-loops st?p` is a stop, `pi-loops inbox --reason r cl?im` a claim). It is asked before
  `grep -r`, `rg`, `ag`, `cp -r`, `tar`, `rsync`, `find` or `zip -r` of a directory that holds the
  loops directory when the command names it (`~/.pi`, home, `/`), since such a command reads the
  page's token with the rest; a recursive read of `.` in a run whose directory holds it is not seen;
  `ls` and `du` of that directory are not asked about. It is asked before `pi-loops resume` and
  `pi-loops events replay`.
- **pi-loops in the background keeps running when a push cannot be turned into rows.** A push that
  arrived while `triggers.json` did not parse ended the process. The push stays in `events.jsonl`,
  the error goes to `host.log`, and `pi-loops events replay <id>` writes its rows. A start with such
  a file also keeps running.
- **Every first command after an upgrade says that pi-loops is paused.** `pi-loops start`,
  `restart`, `export` and `import` print the pause line after their own lines. A `pi -p` or
  `pi --mode json` run writes it once to stderr.
- **A yes said while pi-loops does not run in the background says how to start it, and why it is
  off when known** (stopped by hand, `PI_LOOPS_HOST=off`, `[host] auto = false`).
- **The terminal's "Allow this once?" selector and the line after its No say that a No refuses
  the same command for 14 days.**
- **The running line of a loop shows its prompt without the `[Trigger <id>]` prefix,** in
  `pi-loops status` and on the page.
- **`pi-loops events replay` refuses the gate reading of a loop that is proposed or disabled,** and
  writes no row.
- **A yes to an ecosystem draft posts it again.** In this version a claim goes to the run that
  drafted the finding, and the ecosystem playbook told that run never to post, so a claim sent
  nothing. The playbook now has one exception: after a person says yes, that run posts that one
  draft, as written, to the issue, pull request or commit its finding names, in one command, and
  the playbook asks it to post once. A finding gets one yes, and a run that stops halfway is not run
  again. It still posts nothing on its own. Run `/recipe update ecosystem` to get the new playbook:
  a draft made after that is sent on a yes; a draft made before it was made under the old playbook,
  and a yes to it posts nothing. A claim with `pi-loops inbox claim` runs nothing, so it sends nothing.
- **A loop's failure is not hidden by a later note (#229).** A note such as `missed … (catch-up
  disabled)` written after a failed run took the place of the failure in `/cron`, `cron_list` and
  the page, so a loop that failed with `401 Unauthorized` showed only the missed run. The failure
  now stays until a run succeeds, a person stops a run, or the loop is enabled again; the note
  shows when there is no failure.
- **Undo in the page puts the withdrawn text back in the composer.** The text is in the composer of
  the conversation that pi forked into, as in 0.24.2, and is no longer kept as an unsent draft of
  the conversation it was sent in. pi gives back only the text, so an image of that message is not
  put back.
- **The page says why pi did not start a turn for a message.** With no model or no credentials, the
  Not sent line and the audit give pi's own reason and its `/login` hint, with secrets redacted,
  instead of `pi did not start a turn for it`.
- **A loop run that falls back from an unavailable pinned model says so again.** Its `/cron runs`
  line, its row in the page's activity strip and its run card show `! pinned model <model> is
  unavailable (<reason>); using <model>`.
- **The dangerous-command policy reads `$$'`, `gh cs` and `$'…'` paths as the shell does, and asks
  about a word it cannot read (#231).** In an unattended run, `echo $$'a\'; pi-loops stop; …`,
  `gh cs ssh -- 'pi-loops stop'` and a read of the loops directory after a `$'…'` string
  (`cat $'x\'' ~/.pi/agent/loops/web-token`) ran with nobody asked; so did a verb after `pi-loops`
  that the shell rewrites (`pi-loops st$'o'p`, `pi-loops s{t,t}op`, `pi-loops inbox cl$'a'im`). Each is
  now asked about. So are a command of one line that ends inside a quote, and a `$'…'` that holds a
  backslash, which bash and sh read differently. A command over several lines is read as written,
  every quote in it: a heredoc, a comment or a line continuation can pair quotes in bash otherwise than
  the policy did, and hide a stop.
- **Two messages with the same words from the page are both answered.** A message was proved by
  its words, so the second was taken for answered by the first. Every request now carries a mark
  that pi-loops writes into the message pi stores for it, and only that mark proves it.
- **A terminal that opens a conversation just after the page sent a message does not answer it a
  second time.** The page's pi marks the conversation as in a turn before it sends; the terminal
  waits as a viewer until that turn ends.
- **After Stop in the page, a prompt that was queued behind the stopped turn runs once.** It ran a
  second time when pi sent the one it had kept.
- **A goal's continuation that pi was slow to take no longer makes a scheduled prompt vanish.**
- **The page's "clear queue" and a cancel stop a prompt pi already has.** pi aborts it as it
  starts, and it does not come back after the turn (#259).
- **After Esc in a terminal, the editor holds only what you typed.** pi drops a prompt of
  pi-loops that waits behind the turn, and pi-loops offers it again; nothing of pi-loops goes into
  the editor (#256).
- **A scheduled turn stays capped beside another extension that rewrites messages.** Its prompt
  is not rewritten, and it runs under its row's cap; a message of that extension that pi writes
  behind the turn keeps the cap. Your own message lifts it, unless that extension sent a message
  during the turn: the cap then stays until the turn ends. When an extension changes the start of your page message, the page gives the
  message back to you in the input box as failed, even if pi answered it.
- **A row written by hand into a conversation's queue as a rule's turn runs capped.** It ran with
  no cap; it now runs as unattended, and the window asks before a dangerous command.
- **A loop's slot or a goal's continuation runs after you stopped an earlier one of the same id.**
  When a stop or a cancel named a prompt that pi had queued, pi-loops aborted it as it started, and
  that aborted message counted as the delivery of a prompt with the same id queued later, which
  then never ran. A message that pi-loops aborts now proves only its own prompt (#262).

- **A scheduled prompt in a closed conversation is not answered twice after pi-loops stopped in
  the middle of it.** When pi-loops in the background stopped after it wrote a job's prompt into
  the conversation and before it recorded the run, the next start ran the same prompt again. The
  prompt is a queued request first now, under an id that comes from its slot, so the next start
  finds the prompt in the conversation and does not ask it again. A turn that pi-loops 0.24.2
  left in that state when you upgraded is not asked again either.
- **A turn is not handed to pi beside one that pi holds and has not written.** When pi held a turn
  it had not started (a goal's continuation, a claimed finding's prompt, a message from the page),
  a message that sorts before it in the queue could be handed over as well, and one answer could
  then count for both. The queue now gives the lane to the turn in hand before it starts anything
  (#245).
- **A request that could not be delivered is reported once.** When pi-loops stopped between filing
  the finding and removing the request, the next start filed the finding a second time. The
  finding now has an id that comes from its request, and a repeat files nothing.
- **A loop made without a name gets one, in the prompt's script.** A prompt with no Latin word
  (Chinese, Japanese, Korean) was named `loop`, then `loop-2`, and a `--name` in the same script
  was refused. The name now takes the prompt's first CJK runs, and `--name` accepts letters of any
  writing system: still 1-40 chars, no spaces (#240).
- **A one-line trigger splits at the first boundary, not the first keyword.** `new_trigger`'s
  `spec` split "when X, run Y, then Z" at the later "then" (and a 则 inside 规则), so the rule
  checked the action and ran the last clause. The split now takes the earliest boundary in the
  line, and a "run" inside the condition (when the run finishes, run it) is not a boundary (#234).
- **The page says what failed.** A reply whose model call failed is an error row with the reason,
  and pi's retries count on that row. While pi-loops does not answer, one line says "pi-loops
  stopped or cannot be reached. Reconnecting…", the page keeps what it showed, and send and the
  buttons that post to pi-loops are off until it answers again. A loop that failed three or more
  times in a row says `failing ×N` on its card and is listed under Needs you. A send takes the
  conversation to its end.
- **A loop can ask you to decide.** A loop's prompt now shows the shape of a finding that needs a
  person (`<the decision> · waits: … · if not: …`), which the inbox shows as a decision card, and
  the caps of 16 findings per run and 500 characters each. Before, only recipe playbooks taught the
  shape, so a loop you wrote yourself only ever reported news (#161).
- **A sub-agent refused an action says what it would have done where a person reads it.** The
  refusal now tells it to put that in its final reply, as one `<inbox>` line in a loop run.
- **A `/goal` waiting on you pauses at once.** When the agent asked you for something it cannot get
  alone, the evaluator answers `needs_person` and the goal pauses with `waiting on you: …`, instead
  of sending the agent back to work up to 8 times.
- **A loop that times out is a failed run.** A run that passed its timeout was recorded as an
  interruption, so its slot was given back and the same run started again on the next tick, with
  no backoff. Now the slot is spent, the failure streak rises, and three in a row back off. The
  loop's prompt also states the timeout.
- **A run's summary says what it found.** The summary of a loop run that filed findings is now its
  first finding. Before, it was the rest of the reply with the findings taken out, which was often
  only a closing line such as "Filed as #220. Final state:". A run with no finding is unchanged.
- **An `every` interval under 1m is refused when you type it.** `every 30s` was accepted, and the
  first tick then disabled the job with `unusable schedule`. `/cron add`, `/cron set` and
  `cron_create` now answer `the minimum every interval is 1m`. `in 30s` is unchanged (#220).
- **An unattended run can search for `shutdown`, `reboot`, `halt` and `poweroff`.** The
  dangerous-command policy refused these words anywhere, so `grep -rn shutdown src/` was refused.
  A one-line search is now allowed: each part between `|`, `&&`, `||` and `;` starts with `grep`,
  `egrep`, `fgrep`, `rg`, `cat`, `wc`, `head`, `tail`, `cut`, `tr`, `cd` or `ls`, and the line has
  no other shell syntax (no substitution, variable, grouping, backslash or redirection, but for
  `2>/dev/null` and `2>&1`). Every other use is refused as before, also when the word is only
  text, as in `git log --grep=reboot`.

- **The page reads better.** A reply's headings come in three levels, none smaller than body text,
  and indented list items nest. A watch receipt has no dead buttons, and the Watch box has one
  primary button once a plan shows. A paused loop is set in a readable dim colour, not faded. The
  slash list's selected row is amber and differs from the hover row. The conversation list is
  headed **Conversations**. The ⋯ sheet has two labelled groups in sentence case, and on a phone
  the title has the header: the pickers are at the top of the sheet. A page that is loading shows no placeholder title or
  empty pickers. While pi-loops is down, the header's chip no longer repeats "reconnecting", and an
  error row is set in the page's own font.
- **A loop made without a name gets one.** `/cron add`, `cron_create` and the page's Watch flow
  name it from the first words of its prompt (`check-new-issues`, then `check-new-issues-2`), so
  you refer to it by a word and not by a 32-digit id. Loops that exist keep what they have.
- **A removed control socket comes back.** When the socket file is removed while pi-loops runs (a
  temp cleaner, a manual cleanup), pi-loops binds it again on its next 30 s tick and `host.log`
  says so. Before, `pi-loops status`, `run` and `abort` got no answer until a restart, and an
  upgrade waited 180 s on every tick for a process that could not receive the request. A window
  with a newer version now stops such a process with SIGTERM, only when the socket file is not
  there and the process has finished starting, and does not count a crash (#224).

## [0.24.2] - 2026-11-11

Fixes from the 0.24.2 milestone and a review of what merged since 0.24.1: a path rule that never
fired, faster `pi-loops` commands, page edges that showed what nobody could use, and fewer tools
offered to a sub-agent that could only fail.

### Fixed

- **A path rule with an aside in parentheses is checked by the model.** The path precheck dropped
  a trailing parenthetical, so `/tmp/a exists (or /tmp/b exists)` waited on `/tmp/a` alone and never
  fired when only `/tmp/b` appeared. No word list can tell such an aside from a harmless one, so a
  condition with one is model-checked again, and `new_trigger` asks the model to keep the person's
  words with nothing added.
- **Every `pi-loops` command answers in a fraction of a second.** The command line loaded pi's SDK
  on every call, about a second of each `status`, `stop` and `--help`; it now loads it only for
  `import`, the one command that needs it. `pi-loops --version` went from about 1.2 s to 0.17 s here
  (#168).
- **The page's inbox matches each project once per request.** `GET /inbox` resolved a finding's
  directory on disk for every finding, in three passes; 2000 findings took about 24 ms a pass.
  Each distinct directory is now resolved once per request (#169).
- **Logs name a conversation the way every screen does.** pi-loops' log lines cut a session id to
  8 characters while the page, the terminal and the CLI show 13, so an id copied from the page was
  not found in the log (#177).
- **Starting or resuming a conversation in the page says why, once.** The new session's events
  arrived before the page moved to its id, so the page read the old id's history (which the server
  opened in a pi of its own) and reloaded again on each event after, ending on "the session
  restarted". The page now waits for the answer, moves to the id it names, and reloads once (#198).
- **A stopped MCP connection pushes nothing more.** A push read from the server just before the
  connection stopped could still reach the host after it, and its trust check then read a project
  directory that might be gone (#188).
- **An upgrade no longer holds a quit, or the page opening, in silence.** `pi-loops` opening the
  page during an upgrade waited up to 180 s for the older process with nothing said; it now prints
  `waiting up to 2 min for a turn in the browser page to finish…` when the wait passes 2 s. A pi
  window that is quitting asks for the upgrade and leaves at once (#165).
- **Two page edges no longer show something nobody can use.** An unknown conversation address
  answers with a page and a link back, not JSON. On a page only this machine can reach, Add a
  device no longer shows a pairing code: it says how to make the page reachable, and retires the
  code the server made (#157).
- **A conversation opened in the page loads pi-loops when the launch named its entry file.** A new
  conversation in a project with no arguments of its own takes the `-e` that loads pi-loops from
  another page pi. `-e <package>/src/extension-entry.ts` and `--extension=<path>` were not
  recognised, so that conversation started without pi-loops (#167).
- **The page token is made once, even by two first starts at once.** Two windows that started
  pi-loops together could each write a token, and one then exited. The token and its marker are
  now written under a lock. A `web-token.v024` that is a symlink is refused before the token is
  touched; before, it changed the token on every start and then failed (#144).
- **A loop's finding can no longer pass for an undelivered prompt.** A prompt that never reached its
  conversation was told from a loop's finding by its text alone, so a loop that wrote
  `could not be delivered (…): <text>` had its text carried out on Yes. The engine now marks a dead
  letter with `"undelivered": true`, and only that field changes what a claim asks (#143).
- **A `$HOME` reached through a symlink is never one project.** Before, a session started in such a
  `$HOME` lent its trust to loop runs in every project under it, and the create tools accepted any
  directory under it as the session's own (#142).
- **Watch for… knows more time words.** "review deps quarterly", "check CI this afternoon",
  "at nine", "in a few minutes", "next week", "biweekly" and "今晚" were told they read like
  something to do now, and nothing was set up. They are now watches. A word that only starts like a
  weekday or a time word ("montage", "sunset", "everyone") no longer reads as one (#146).
- **`pi-loops --tui --loops-dir <dir>` uses that directory.** The terminal's extension now gets it
  as `PI_LOOPS_DIR`; before, it used the default. `--open` goes to pi like any flag pi-loops does
  not read, and `--port`, `--host` and `--allow-host` with `--tui` are dropped, not passed to pi as
  the 0.24.0 notes said (#145).
- **`pi-loops --version` prints the pi-loops version,** not pi's. `pi-loops --tui -- --version` asks pi
  (#148).

### Changed

- **The Loops pane says each thing once.** A named loop shows no prompt peek (the body has the
  prompt), a failing loop no `quiet ×N` under its error, and the open row no id or cwd. Common cron
  schedules read in words (`daily 09:00`, `weekdays 18:30`, `weekly Mon 09:00`, `every hour`). A
  rule row is titled by its condition. The activity strip's "in chat" follows where a run's card
  went: the conversation that asked for the run, not the one that made its loop (#154).
- **The page header and composer say less.** The header's clear button did what + New does in
  this project, so it is gone (`/clear` and `/new` still work). The page says "conversation" where
  it said "session". The cost badge appears once there is a cost. The composer says "Message pi".
  The theme button's name is its visible state (#156).
- **`cron_remove` asks once.** It had a `confirm` parameter: the model asked the person in chat,
  then the dialog asked again. The parameter is gone, and one call asks through the dialog.
- **A sub-agent is not offered `new_trigger`, `remove_trigger` or `cron_remove`.** Every call of
  each was denied at hop 1, so the tools only invited a failed first try (#159, #212).
- **The agent is told more of what it can use.** `cron_create`'s schedule names `hourly`, `daily`
  (09:00), `weekly` (Monday 09:00) and that `@daily` is midnight. SKILL.md names the inbox
  commands a shell can run. The `catch_up` and `spec` descriptions are shorter (#160).

## [0.24.1] - 2026-11-10

Two first-run fixes: the `pi-loops` command exists after the first pi session with no question, and
the first browser gets into the page from one link on every platform, WSL included.

### Changed

- **The first pi session after `pi install` puts `pi-loops` on your `PATH` without asking.** It
  used to ask in a confirm dialog first. Now it writes the launcher into the first of
  `~/.local/bin` and `/usr/local/bin` that is on your `PATH`, the way pi's own installer links
  `pi`, and says so in one line: `[pi-loops] added pi-loops to ~/.local/bin; /pi-loops
  uninstall-launcher removes it`. It writes only where nothing named `pi-loops` is there, and a
  checkout never writes one. A link, even one that points nowhere, a directory, or a file it cannot
  read counts as something there, and the file is created only if it does not exist, so the write
  never goes through a link at that name or replaces a file; the directory itself may be a link to
  a directory. A `pi-loops` counts as one that pi-loops wrote only when its first two lines are the
  ones pi-loops writes, so `uninstall-launcher` never removes a script that only quotes them. It
  writes only into a directory that is already there, and never makes `~/.local/bin`;
  `install-launcher`, run by hand, still makes it. When the write fails, one warning line says why,
  no half-written file is left, and no later session tries that directory again (#180).

  Upgrade note: if you said no to the dialog before, that answer still holds and nothing is
  written. If you never answered it, the next session writes the launcher.

### Fixed

- `pi-loops install-launcher --dir`, and `/pi-loops install-launcher --dir`, with no directory after
  `--dir` is a usage error (exit 2). It used to write into the default directory, as if no `--dir`
  had been given. `uninstall-launcher` reads `--dir` the same way.
- The first page visit works on every platform. On WSL the browser never opened, the terminal said
  it had, and the printed address had no key, so Windows Chrome met a door that asked for a code
  nobody could find. `pi-loops` now prints one link with a one-use key, opens the browser with a
  per-platform opener (`rundll32.exe`, then `cmd.exe`, on WSL), and says `opened in your browser`
  only once a browser has spent the key, because `rundll32` exits 0 even when nothing opened. When
  the opener ran but no browser spent the key within 8 s, it says to open the link if no browser
  opened. Otherwise, and on WSL when the loops directory's path holds a character Windows cannot
  name, it says it could not open a browser and that the link works once, for 10 minutes (#179).
- The door names the ways in that a first browser can take: `pi-loops open` on this machine, and
  `pi-loops pair` for another device.

### Added

- `pi-loops uninstall-launcher [--dir <dir>]` and `/pi-loops uninstall-launcher` remove the
  launcher when pi-loops wrote it, and leave any other file named `pi-loops` as it is. No later
  session writes the launcher again until `install-launcher` puts it back (#180).
- `pi-loops open [--loops-dir <dir>]` prints a fresh link that signs a browser in, for the
  project's newest conversation, and opens the browser on it. With no terminal it still prints the
  link with its key, and opens no browser.
- `/pi-loops web` opens the conversation you are in from inside pi (a new one in the project before
  its first answer or under `--no-session`) and copies the link to the clipboard. It says
  `copied to the clipboard` only when a clipboard command took the link. It needs no `pi-loops` on
  your PATH.

## [0.24.0] - 2026-11-09

### Upgrade notes

Read these before you upgrade from 0.22.x. 0.23.0 was tagged but never published to npm, so read its
notes below too: everything in it ships in 0.24.0.

- **Pair each browser again, once.** The first start of 0.24 replaces the page token that 0.22.8
  wrote: 0.22.8 kept it in a cookie that every port on 127.0.0.1 receives. Old `?token=` bookmarks
  stop working. Open the page with `pi-loops`, or enter a pairing code, once on each browser. If
  you go back to 0.22.8 afterwards, it puts the token in that cookie again; delete `web-token` and
  `web-token.v024` before you upgrade again to get a fresh one.
- **One page, served by pi-loops in the background, at `127.0.0.1:4173`.** It replaces the page that
  `pi-loops --web` served and the status page on 4174, whose content is now the page's Background
  view. `pi-loops` opens the page and exits; Ctrl-C no longer ends anything. `--no-auth` is gone.
  When `pi-loops` opens the page, `--port`, `--host`, `--allow-host` and `--resume` exit 2 with the
  `[page]` lines in `config.toml` that replace them; with `--tui` they go to pi as before.
  `PI_LOOPS_PAGE_PORT` overrides the port.
- **Each conversation open in the page is one `pi --mode rpc` that pi-loops in the background runs.**
  It stops when idle or at the cap, and uses about 116 MB while idle. `pi-loops restart` and an
  upgrade wait up to two minutes for a turn in the page to finish; `pi-loops stop`, or pi-loops in
  the background crashing, ends it at once. `[page] port` now applies to any loops directory, not
  only the default one.
- **A loop's runs no longer write into the conversation.** A loop's first three runs and every failed
  run still put a one-line card in the conversation that made it; the others are in the terminal's
  Runs panel, the page's activity strip and `/cron runs`. A loop carried over from 0.22.8 keeps its
  run count, so one that has already run three times shows cards for failures only. A run you ask
  for (`/cron run <loop>`, or the run button in the page) always puts a card, with the first line of
  its reply, in the conversation you asked from.
- **Every matched rule's result is a finding in the inbox, except a repeat.** In 0.22.8 a result kept
  out of the conversation (`promote_to_chat = false`) went only to the audit log. Now every match is
  one finding, and a result shown in the conversation is a finding too until you dismiss it. A result
  with the same text as the newest finding from the same rule that is still new is not filed again. The choice
  "Keep it out of this conversation" is now called "Put it in my inbox".
- **Stop pi-loops before you uninstall.** Run `pi-loops stop` before `pi remove`. pi-loops runs in
  the background, and removing the extension does not stop it: its loops keep running, and each run
  costs a model turn. The README's Uninstall section has the steps.
- **A project's `hooks.toml` runs for loops only where pi has saved trust.** Loops run in the
  background, and there a project's own hooks load only for a directory pi trusts (`/trust` in a pi
  opened there), as its settings, extensions and `.pi/mcp.toml` already do.
- **New files in the loops directory:** `pages/<session>.json`, `pages/open/` (0600), and
  `web-token.v024`. `seen.json` moves to one cursor per project; its old cursors are folded in once.
  A job installed before its conversation was saved carries `owner: "project"` in `jobs.json`.
- **An unattended run that really runs `pi-loops stop`, `abort` or `restart` is refused.** That
  includes running it through `sh -c`, `ssh` or `docker exec`. A quoted message that only mentions
  it, such as a `git commit -m`, is allowed.
- **`PI_WEB_TOKEN` is gone.** pi-loops in the background serves the page and reads its token from
  `web-token` in the loops directory only; the variable is ignored. To keep a token you chose, write
  it into that file (letters, digits, `-` and `_`, at least 8 of them) and run `pi-loops restart`;
  a new token signs every paired device out.

- **A scheduled prompt in an open window asks before a dangerous command or an undeclared tool.**
  Until now a plain job's prompt ran under the job's `--tools` and the dangerous-command policy only
  in the background; in an open window it ran as your own message would. Now the same turn in a
  window asks, with a 60-second countdown, before a command the policy refuses (`rm -rf` on an
  absolute path, `sudo`, `git push --force` on main, and the rest of the corpus) or a tool outside
  the job's `--tools`. The question has two answers, `No, refuse it` focused and `Yes, run it once`
  under it, so Enter refuses: pi's Yes/No confirm starts on Yes, and a reflexive Enter ran the
  command. The yes answer runs it this once; anything else, Escape or no answer refuses it with the
  wording the background uses, and the model is told to do the safe part, and whether you refused
  or nobody answered. pi-loops' own tools are asked about once at most: `cron_create` in such a turn
  makes a job capped to the turn's tools, as a job a background run makes is capped to that run's,
  and `new_trigger`, the trigger tools, `cron_remove` and `set_cron_job_state` ask through their own
  confirm, with the same two answers and the same minute, where the background would refuse. A
  message you send into that turn makes the rest of it yours. The turn an MCP server's
  `inject_and_run` push starts is capped the same way, under the dangerous-command policy alone: in
  0.22.8 it ran as your own message would. `[engine] window_guard = false` in `config.toml` restores
  the uncapped window.
- **`cron_create` and `new_trigger` ask you first, in a terminal too.** With you present, in your own
  turn, both tools show one question before they create anything: pi's selector in a terminal, a
  card in the browser page. It says what would run and offers where the result goes, and, for a
  rule, whether it repeats; for a loop, whether a checker reviews each finding. The tool returns
  `created …` or `cancelled: …` in the same call. In 0.22.8 `cron_create` created at once and
  `new_trigger` asked a `Control-plane approval required` confirm; that confirm is replaced, not
  added to. The turn waits for your answer up to thirty minutes, then nothing is created. A
  scheduled turn, a sub-agent and pi-loops in the background ask nobody, as before. A `cwd` outside
  the project is refused before the question; `/cron add --cwd` still sets one up elsewhere.
- **`pi-loops host stop` now pauses everything until `pi-loops start`.** In 0.22.8 it stopped the
  running process and recorded nothing, and with nothing running it exited 1. Since 0.23 it is
  `pi-loops stop`: it exits 0, records the stop, and every loop, every rule and the plain jobs of
  closed conversations wait until `pi-loops start`. The command now says so when you use this
  spelling.
- **`PI_LOOPS_HOST=1` no longer makes a `pi -p` run the timer.** In 0.22.8 it let a `pi -p` run
  host the timer for as long as it lived. Loops now run in pi-loops in the background; with the
  variable set, a `pi -p` run only starts pi-loops in the background when it is not running, and that
  process outlives the run. The `pi -p` run's own clock still runs its conversation's plain jobs'
  slots, but it delivers no scheduled prompt itself: the prompts wait in the queue for a window or
  pi-loops in the background.
- **`--tools` naming a built-in tool this chat does not have says so.** 0.22 stored the list as
  typed; a loop made in a chat without `bash` then ran with `bash` in the background. Since 0.23
  the undeclared tool was dropped without a word, and `/cron add` could print `the tools ` with
  nothing after it. The tool is still dropped, so a job never gets more than its chat has and a
  recipe's install does not fail on it, and `/cron add` and `/recipe add` now print
  `dropped from --tools: bash (this chat does not have it)`.

### Fixed

- **`pi-loops` finds a pi that pi's own installer manages.** pi 1.5 installs itself under
  `~/.pi/agent/install/`; `pi-loops` and pi-loops in the background looked only beside node and in
  npm's global directory, and stopped with "no pi package is there at all".
- **`--help` and `-h` never run a command.** `pi-loops <command> --help` prints that command's
  usage and changes nothing: `upgrade --help` used to run the upgrade, and `install-launcher --help`
  wrote the launcher. `pi-loops -h` is `pi-loops --help`.
- **`[page] port` applies to any loops directory,** and `pi-loops` no longer names port 4173 for a
  directory whose page is on another.
- **Set it up or Cancel closes the Watch for… box,** so the composer is free again, and the page
  shows the new loop or rule at once.
- **A finished run is carded once.** Run records with mixed time-zone offsets were carded again on
  every restart.
- **Two claims of one finding at the same moment no longer both succeed.**
- **A reason you are typing on a decision card keeps its text across the page's redraw.**
Found by a review of this release against 0.22.8 and 0.23.0; none of these had shipped.

- **A question in the browser closes when its countdown ends.** pi refuses a timed dialog on its own
  and tells the page nothing, so the page kept the question open, held the next one back, and
  printed "approved" for an answer nobody read. Now the dialog closes at the end of its time with
  `… → timed out with no answer: refused`, a page that attaches later is not offered it, one offered
  again carries only the time it has left, and an approve after the time is up is neither sent nor
  reported as approved.
- **"queued N ✕" in the browser clears all N.** It cancelled only your own messages and pi's queue,
  so with two scheduled prompts queued the count stayed 2. Each row's ✕ is unchanged.
- **A dead letter in the inbox says why it was not delivered.** A plain job's prompt, a claim, a
  goal continuation or a push that could not be delivered became a finding with the prompt alone,
  and `/inbox claim` ran it again with nobody told it had failed. Now it reads
  `could not be delivered (<why>): <prompt>`. A rule's result is the finding it always was.
- **A window standing aside no longer names its own pid as another window.** `/cron` marked its jobs
  `open in pid <this pid>` and `/cron run` said to run the job there. Both now say that this window
  shows an older copy of the conversation and to `/resume` it.
- **`cron_create` tells the agent what a plain job's turns may do.** Its result, and the skill, said
  only that the job runs in the background. They now say that the turns run with the chat's
  built-in tools under the dangerous-command guard, ask in an open window and are refused in the
  background, and run there without the window's `-e` extensions or flags.
- **A hand-over pi refused no longer stops a plain job until your next turn.** pi swallows a
  refused `sendUserMessage` (no credentials, no model, another extension's input handler taking
  the text) and starts no turn, so the queued prompt stayed "handed to pi" for ever and every later
  slot was skipped onto it. Now a prompt handed to an idle pi that starts no run within ten seconds
  of pi's last input event counts a failed attempt, backs off a minute, then five, and is a finding
  in the inbox at the third refusal, like any failed row; a slot due while a refused prompt waits
  replaces it rather than being skipped onto it, so one refusal costs one slot, as it did in 0.22.8.
  `/cron` shows the reason (`pi did not start a turn for it; backing off until …`). The same holds
  for a `/goal` continuation, a claim and an `inject_and_run` push. A message you sent from the
  browser keeps its behaviour: judged once, handed back to the composer.
- **A `/cron run` left queued when you quit no longer stops the job's background schedule.** The
  background runs no attended row, and it used to wait for that one instead of running the clock's
  slots behind it. Now it runs them as if the row were not there; your `/cron run` waits for a
  window.
- **A damaged `jobs.json` costs only the plain-job rows, not the whole queue.** A `jobs.json` that
  cannot be read (empty after a torn write, written by a newer pi-loops) made every drain of the
  conversation throw, so your browser messages and rule results were not delivered either. Now the
  rows that name a job wait, with `cannot read the jobs: …` as the reason, and the rest drain.
- **`/cron run` is your own turn.** Its row was capped as a scheduled turn, so the window asked
  before `git push --force` or `sudo` in a prompt you typed the command for, and after Esc it
  waited out the minute like the clock's rows. Now the row is recorded as this window's, runs
  attended, and goes before the clock's rows, as a typed message does.
- **A disabled job's queued prompt no longer runs when a window opens the conversation.** The
  background clock already skipped a disabled job; the window handed its waiting prompt over anyway,
  including a job parked after three interrupted held turns. Now a `cron:` row of a disabled job
  waits (`its job is disabled`) until the job is enabled again; a `/cron run` row of a job disabled
  since still runs, because you asked for it.
- **A recipe's merge-conflict hand-off is no longer dropped while its tracker description waits.**
  Both collapsed on one key per recipe, so `/recipe update` said "handed to the agent to resolve
  with you" and nothing was queued. Each kind of hand-off now has its own key, and when one does
  collapse onto an earlier one of the same kind the line says the agent is already queued for it.
- **A prompt an input extension rewrites runs at most three times.** An `input` handler that
  prepends text to extension-sourced messages removed the `[Trigger <id>] ` proof, so the row was
  never done and ran again at every settle, uncapped, for ever. Each re-offer of a row pi dropped
  unwritten now counts an attempt (the third is a dead letter), and a prefix-less user message that
  starts right after this window handed a pi-loops row over is that row's turn, capped as the row;
  your own pending input still wins.
- **A send pi refused comes back to the browser composer when the page rings, not up to 30 s
  later.** The drain the page's follow-up ring causes may now judge a refused send, as the tick may.
- **A refused judgement counts idle time from pi's last `input` or `message_start`, not from the
  hand-over, and the grace is ten seconds.** pi's pre-run phase (other extensions' input handlers,
  the credential check, which can go to the network) reports nothing to an extension; five seconds
  from the hand-over could fail a send pi then ran, so the person saw an error and an answer.
- **A window no longer remembers every row it ever produced.** The record is pruned with the request
  file; a 1-minute job in a window open for a month kept 43k entries.
- **The background process never files a browser message in the inbox.** A person row for a
  conversation it cannot find is removed and audited `stale`; design §5 says a person row never
  goes to the inbox, and this one did.
- **The window guard judges self-scheduling playbooks as the background does.** `cron_create`
  inside a scheduled turn is not asked about; the job it makes is capped to the turn's tools.
  `new_trigger`, `remove_trigger`, `set_trigger_state`, `cron_remove` and `set_cron_job_state`
  are not asked a second time by the guard: they confirm themselves, once. The model is told
  "nobody answered" only when nobody did; your No says you refused.
- **The upgrade notice counts the plain jobs `/cron` says run in the background.** It counted
  every plain job with a conversation, while `/cron` marked those of never-reopened conversations
  `resume it to run`.
- **A browser message is answered when the pi holding the session cannot answer it.** A terminal
  that held the session but stood aside (its copy of the conversation behind the file), or a one-shot
  `pi -p` run, kept the lease and handed nothing over; the page said "answered there" and the message
  waited for ever. Such a holder now says so on its lease, the page's own pi runs the page's message
  in its place, and the page does not call it answered elsewhere. Whatever the cause (a terminal
  suspended with Ctrl-Z, a pi that is not draining), a message of yours nobody took in fifteen
  seconds while pi is idle is listed as `not taken by pi N (why)` with `send it here instead`, which
  takes it out of the queue and sends it to the page's pi over rpc, as 0.22 did. When the page's own
  pi stands aside, the page says so and `/resume`, and offers nothing that would branch the
  conversation. A terminal that holds the session and delivers, but has not taken the message, is not
  called unanswering: the row says `pi N holds this conversation and has not taken it yet (it may be
  busy)`, and its one offer reads `answer here instead (a branch pi N will not see)`. Send-here takes
  the row out under the queue's lock only while no holder has stamped it handed over, and a drain
  whose stamp finds no row hands nothing over, so a message is never answered twice; a row pi
  already has answers `already handed to pi`.
- **A page whose pi has no pi-loops in it chats as before.** With the extension not loaded (a pi
  older than the floor, a load error, extensions off) the page wrote a row nobody would drain and
  sent `/pi-loops ring <id> <fingerprint>`, which pi handed to the model as your message. Chat text
  now goes to pi over rpc, no row is written, and the queue the page shows is pi's own.
- **One request lock per conversation.** One `requests.lock` served every session, and a process
  killed inside a rewrite left it for the ten-second stale wait, during which every writer of every
  session (each window, the page, the background process) spun with its event loop blocked. Each
  session's queue has its own lock now, so a lock left behind costs that one conversation's writers,
  and nobody else. A `requests.lock` an older version left is ignored.
- **Image bytes stay out of the queue file.** A browser message's images were written into the
  row, so three screenshots made a 90 MB queue file, parsed at every listing and rewritten and synced
  under the lock at every update (3 s on a fast disk). The bytes are a file beside the queue now, one
  per row, removed with the row; the row carries each image's type and digest, the fingerprint
  covers the digests, and bytes that do not match are refused rather than sent. An append that fails
  takes its image file back, and pi-loops sweeps image files no row names once they are a minute old.
- **A page whose pi reloaded its extensions routes on the command list as it is now.** `/reload` in
  the page can unload pi-loops; the page routed chat on the list it fetched at startup. The list is
  asked for again after every slash command, and when the cached one is older than thirty seconds.
- **A queued row the background cannot run no longer costs a read of the conversation every tick.**
  An attended row waiting for a window made pi-loops parse the whole session file (58 ms for 20 MB,
  event loop blocked) on every tick to decide again that nothing had changed. It remembers the
  file's size and mtime, jobs.json's, and the queue's content at the last such decision, and reads
  again only when one of them changes or a backoff ends. A window drains once per burst of request
  file events instead of once per event.
- **A plain job's slot lost to another process leaves no row behind.** The row is written before
  the stamps' compare-and-swap; when the swap lost (a pi-loops 0.22.8 window firing the same slot
  during an upgrade), the row stayed and the prompt ran twice. The row this call appended is removed.

Found by a four-angle review of this release's user journeys against 0.22.8 and 0.23.0 (owner
decisions of 2026-11-02); none of these had shipped either.

- **A rule's result reaches the window you are working in, as in 0.22.8.** 0.23 appended it to the
  closed conversation that created the rule, so in a new conversation of the same project the agent
  never saw it. Now it goes to the creating conversation while a window holds it; else to the
  conversation a window holds in the rule's project (lowest pid first, as 0.22.8 chose its owner);
  else to the closed creating conversation; and to the inbox only when no conversation can take it.
  A rule with no creating conversation (imported, or made by a loop's run) starts at the project's
  open window.
- **`[host] auto = false` means what it meant in 0.22.8.** Loops run only while a pi window is open:
  the first window starts pi-loops, `/cron run <loop>` and rule checks work in that window, and
  pi-loops leaves once the last window has closed, unless you started it by name (`pi-loops start`,
  `/pi-loops start`), which keeps it until `pi-loops stop`. 0.23 read the setting as "never start", which
  paused every loop until `/pi-loops start` ([configuration.md](docs/configuration.md#host-auto)).
- **A slot collapsed onto a queued prompt sets no `last error`.** `skipped overlaps` counts it; the
  error outlived the prompt it was about and made `cron_list` read a healthy job as failing.
- **A plain job's turn in a closed conversation is the conversation's own.** It runs on the
  conversation's model (a `model` a 0.22 chat stored on the job was never used, and is ignored), its
  tools act for the conversation (`cron_create stateful:false` binds to it, `cron_list all_projects`
  lists the machine), and a control-plane confirm there is refused with a sentence that says the turn
  ran in the background with nobody to ask, not "sub-agent".
- **A 0.22 plain job's `--tools` can be cleared.** The list was inert then and caps the job's turns
  now; `/cron set <job> --tools -` clears it (`--tools a,b` sets one), and the first session start
  names such jobs once, with that command.
- **The first-run notice counts every conversation's plain jobs, and leaving a conversation says
  what goes on running.** The notice counted this conversation's jobs alone and was then spent;
  `/new` and `/resume` said nothing, where in 0.22.8 leaving a conversation was how you stopped its
  jobs. The next session start now says what the conversation you left has running, and how to stop one.

### Added

- **A conversation list on the page.** A project switcher, `All / Needs you / Unread`, who holds each
  conversation (`terminal`, `open`, `pi-loops`), a loops rail and a status bar; on a phone, Inbox,
  Chat and Loops tabs. "+ New" starts a conversation in the project the list shows.
- **Inbox cards with actions.** A decision has `Yes, do it`, `No…` with reasons, and `See the run`; a
  piece of news has `Look into it`, `Dismiss…` and `See the run`. A decision from another project
  runs in a new conversation in that project. The terminal's `/inbox` and `pi-loops inbox list` show
  the same split.
- **Watch for something from one sentence.** The agent's `cron_create` and `new_trigger` ask you
  first, as a card in the page and pi's selector in a terminal, and only your answer creates the loop
  or rule. The card asks where the result goes and, for a rule, whether it repeats. A question
  nobody answers is cancelled after 30 minutes.
- **An away card.** "Since … · N runs (M failed) · K findings · $X", with `Show what needs me` and
  `Mark all seen`, counted per project; the terminal's session-start line uses the same numbers.
- **Starters in an empty project.** daily-digest, pr-watch and changelog-draft, each one click, each
  installed at `--level report`.
- **A loop activity strip, counts in the tab title, and notifications you opt into.** Notifications
  come only while the tab is hidden: a new decision, a third failure in a row, the daily budget.
- **Stop a running loop from the page, and one tuning suggestion per loop** ("Run hourly instead" or
  "Pause", or keep it as it is).
- **Rules that only wait for a path cost nothing until the path exists.** A rule made in 0.24 that
  waits for a file checks the file first and calls the model only when it is there; the rule's row
  says so. Rules made before keep the model check.
- **The page from a phone.** `pi-loops` prints a one-use address valid for 10 minutes, never the
  token; a phone on your tailnet opens the same page.
- **`/cron queue [cancel <n|id>|clear]`, and `queued N` on the status line.** What waits for this
  conversation (a plain job's prompt, a claim, a rule's result), numbered, with its source, age and
  text; cancel one by number or id, or clear them all, each cancel audited as a `request` row.

- **`/cron` and `cron_list` say when a plain job's prompt is waiting in its conversation's queue.**
  A job whose prompt sits in `requests/<session>.jsonl` (pi busy, after Esc, behind another turn)
  looked exactly like one that is not queued. `/cron` now marks it `[queued <how long>]`, with the
  reason when the queue knows one (`backing off until <when>` after a failed hand-over), and
  `cron_list` adds a `queued` field (`since`, and `reason` when there is one) to such a job and a
  `queued:` line to its text. Every other line and field is as it was.
- **`pi-loops status` and the status page list the request queues.** After its usual lines, `status`
  prints `requests: N queued in M session(s)` and one line per conversation: the session id, the
  count, how long the oldest row has waited, `dead: K` for rows at the dead-letter limit, and who
  would run them (`in pi <pid>`, `in the background`, `nobody holds it`). It reads the files, so it
  says this with pi-loops down too, where it used to say only that nothing was running. The status
  page shows the same lines under "Requests". No row text is printed.

### Changed

- **Text the layout already says is gone.**
  - The page: the empty conversation's tagline, the hint row under the composer (the conversation's
    id is the last line of the ⋯ sheet, and ⋯ shows at every width), a starter's meta line and "or
    describe a loop" (a starter is its name, a `≈ $N/day` chip, the sentence its recipe's new `line`
    key gives, whole, and Add), the Watch for…
    box's label and caption (title *Watch for…*, three examples), the plan card's "Not right?" line
    (its notes are rows), and on an inbox card the `not said` rows, a greyed See the run, the loop's
    name when only one loop is listed, and where a claim runs unless that is not here.
  - The terminal: `/inbox` says `inbox: empty` and has no footer; the widget drops `Runtime` and
    shows `Hooks` only when there are hooks.
  - The command line: `pi-loops --help` is one line and one sentence per command (545 words to under
    200); the launch line "the page stays open when this terminal closes" is gone; `pi-loops status`
    says `started by …` and drops its two parentheticals.
- **Words a person was never meant to meet are gone.** The Background view says conversation, where
  it is open (a terminal, this page, the background), loops, rules and waiting, in the page's own
  time format, with no pid, "spawned", "held by" or "mailbox"; `background.json` is unchanged. A
  message or a Watch for… sentence that a terminal answers, or that waits for this page to read the
  conversation again, says so with no pid. The
  status bar says "1 conversation open in a terminal". `/cron` says a plain job's conversation is
  "open in a terminal", "in the page" or "in the background", with no pid, and `/cron scheduler`,
  `/cron queue` and a claim's card no longer say lease, held by pid, request or page slot.
  `pi-loops status` says "3 messages waiting for 2 conversations, 1 could not be delivered".
  `/cron host` still works and is no longer listed. The README says it in plain words. The
  terminal's notices and `/cron run`'s refusal say where a conversation is open in the same words
  and name no pid; only `/cron scheduler`, `/pi-loops status` and `pi-loops status` do. They count
  "1 loop", "2 loops" or "2 plain jobs", never "job(s)", and so does the badge ("2 loops failing").
- **One fact in one place.** The status bar is the one place that says pi-loops runs (or why loops
  are paused) and the one link to the Background view, under the Loops pane on a phone; the Loops
  pane's pi-loops line and link and the rail's Background icon are gone. The activity strip is the
  one place for runs: the Loops pane's "last run" line and the away card's run count are gone, and
  the away card shows when something was found. It, and the terminal's line at session start, say
  "N from this conversation" only when that is not every finding. The Loops pane drops its summary line and says
  "loops", not "job(s)". A loop row keeps ▸, its name and run on its first line, says `runs N` only
  once it has run, and shows its 30-day numbers only when one is not zero, and then only those
  (`3 findings in 30 days · 1 claimed`); `/cron` keeps its `30d:` text. A project with no loop
  has an empty Loops pane and no loop count in the status bar. The away card's Show what needs me is gone (the Needs you tab and heading
  do it), and the list is called Inbox on the desktop rail as on the phone. Every time on the page
  is in one format, the away card's 24-hour words. A loop is labelled the same everywhere but
  `/cron`, `cron_list` and `inbox --json` (its name, else `cron-` and 8 hex digits), the terminal's
  `/inbox` included; a run card
  drops its leading `cron`. The page says a schedule as the terminal does (`every 1d`). The page
  server asks `src/paths.ts`, `src/schedule.ts` and `src/job-owner.ts` instead of keeping copies.
- **The README's picture is the 0.24 page:** a decision and two findings beside a conversation.
- **A stop you make spends the run's slot.** A stopped one-shot loop is turned off. Stops for quit,
  budget or preemption still give the slot back.
- **"Since you looked" is counted per project,** and includes findings from loops a recipe made.
- **"Last run" shows 24-hour time.**
- **A chat message from the browser page is a request, in one queue with what pi-loops addressed to
  the conversation.** Sending from the page writes a `person` row to `requests/<session>.jsonl` and
  rings the pi behind the page (`/pi-loops ring <id> <fingerprint>`, over its own rpc stdin, which is
  how the row is believed to be yours and runs uncapped); the pi holding the session hands it over
  when it is idle. While pi is busy the page lists everything queued, in the order it runs, each row
  with its source ("you", "cron nightly", "rule 3f2a…") and a ✕, then what pi itself still holds (a
  command typed while busy) as "pi"; "queued N ✕" counts both, and clear cancels every row it
  counts, pi-loops' included, and what pi holds, as 0.22.8's clear emptied pi's whole queue. A
  message queued when pi exits is kept and offered by the next page as "not sent before pi stopped",
  with send and discard, where it used to be lost. After Stop what is queued runs once pi is idle, as
  Esc leaves a terminal's queue (owner decision 2026-11-02); each row keeps its ✕, and nothing waits
  on a clock or for your next send. A send pi refuses (compaction in progress, no
  credentials) comes back to the composer with the error. When the same session is open in a
  terminal pi that holds it, that terminal answers the page's message and the page says "open in a
  terminal (pid N): answered there; /resume to see it", where the page used to fork a branch the
  terminal never saw; such a row, and any person row nobody rang for, runs capped as unattended, so
  the terminal asks before a dangerous command. Slash commands, steers and Stop still go over rpc.
- **A request runs as its source, nowhere wider.** The process that runs a row recomputes its
  `mode` from its source, and a row that says otherwise is removed and audited `refused`
  (`/triggers audit`). pi-loops in the background runs no attended row (what you typed, a `/goal`
  continuation, a claim): it waits for a window. In a window, a plain job's turn runs under the job's
  declared tools and the dangerous-command policy and asks you first (see the upgrade notes); a
  control-plane approval (`new_trigger`, the trigger tools) asked for in such a turn waits a minute at
  most.
- **A rule's result is a request addressed to its conversation.** It is one row in
  `requests/<session>.jsonl` (`deliveries/` and the mailbox are gone), kept until
  `[Trigger <id>]` is in the conversation, whoever delivers it: the window holding the conversation,
  or pi-loops in the background for a closed one. A row whose delivery fails waits a minute, then
  five, and no longer holds up the rows behind it; at the third failure, or when the conversation's
  file is gone, it becomes a finding in the inbox, marked for the conversation, with a `request`
  audit row (`dead`), and only then leaves the queue, so a crash in between loses nothing.
  `/triggers audit` shows the promotion as `to: "chat"` or `to: "queued"`.
- **A plain job's prompt is a request too, written before its slot is spent.** The window's clock
  writes a `turn` row to `requests/<session>.jsonl` (its id derived from the job and the slot, so a
  crash between the row and the stamps costs nothing) and the window hands it to pi only while pi
  is idle: Esc has nothing of pi-loops' to drop, a window that quits leaves the prompt for the next
  one, and after a turn you stopped it runs once pi is idle, as a message you queued would; while it
  waits the window says `queued: cron <name> runs after the current turn`, the status line shows
  `queued N`, and `/cron queue` lists and cancels it. A
  one-shot is removed once its prompt is in the conversation, not when it fires. While a job's
  prompt is still queued a later slot is spent without a second one (`skipped overlaps`). pi-loops
  in the background runs a row a window left as a held turn under the row's id, and a held turn
  handed back after its prompt landed leaves a fresh row for the window to run.
- **Every prompt pi-loops has for your chat is a request now.** A `/goal` continuation, `/inbox
  claim`, a recipe's tracker or merge-conflict hand-off, `/new-trigger` and an `inject_and_run` push
  are rows in `requests/<session>.jsonl` like a plain job's prompt, handed to pi only while it is
  idle (a plain job's prompt and a push keep their `[Trigger <id>] ` prefix; what you hand over
  yourself, and a goal continuation, go in their own words, as in 0.22.8, and are proved by their
  text after the stamp they were handed over at): Esc and a window that quits lose none of them, except a goal
  continuation, which Esc drops with the goal it pauses. A claim queues
  its hand-off before the finding is marked claimed, so a crash between leaves it `new` with the
  hand-off waiting, not claimed with nobody told. While a goal
  continuation is queued or on its way the evaluator does not run, so the budget is charged once per
  continuation; Esc pauses the goal and drops the continuation queued for it. What you type runs in
  the window you typed it in, lease or not, and before any turn the clock or a server queued; a
  window that is busy says `queued: /inbox claim runs after the current turn` (a recipe's, `/new-trigger`'s and a plain job's lines name their source the same way). `/goal clear` and a new `/goal` drop a continuation still queued for the goal they replace.
- **A stop is a request too, and `pi-loops abort <session-id>` stops a conversation's turn from
  outside.** `pi-loops abort` takes a session id (or a unique prefix of one pi-loops knows) and stops
  the turn running in that conversation in a terminal's pi, in the browser's pi or in pi-loops in the
  background (not in a `pi -p` or `--mode json` run, which reads no requests); it waits up to 5
  seconds and says `stopped the turn in session <id>`, `nothing was running in session <id>` (exit 1)
  or `stop queued for session <id>`. A held turn a person stops is done: no fresh prompt is queued
  for it and its slot is spent. The stop is a `stop` row in
  `requests/<session>.jsonl`, read by whichever process holds the conversation, so it works with the
  socket closed, and `pi-loops abort <run-id>` of a turn in a closed conversation goes the same way
  when pi-loops does not answer. `/triggers abort <run-id>` of such a turn writes the row instead of
  asking the socket and says `requested stop for <run-id> (session <id>)`, where it used to answer
  `pi-loops did not abort …`. A stop names the turn it was asked about, so one that arrives after that
  turn ended never stops the next one; a stop for a prompt pi has queued but not started aborts it as
  it starts, and a `cancel` row takes a queued prompt out before it runs. Stops and cancels end in
  `/triggers audit` as `request` rows, `done` or `stale`.
- **A row for a closed conversation lands within moments, not on the next tick.** pi-loops in the
  background watches `requests/` and `leases/`: a rule's result written for a closed conversation,
  or a row a window left when it quit or gave the conversation back, is appended as soon as the file
  changes, unless the conversation was written in the last two minutes: then it waits for the first
  tick after that, as before. A window that writes a row for a conversation it does not hold also rings pi-loops over
  the control socket (`ring`, `request:<session>` or `lease:<session>`). The 30-second tick stays as
  the floor: a ring that is lost delays a row by at most one tick and never loses or repeats one.
- **The agent's tools say each thing once, and say it truly.**
  - Only `cron_create` explains a `Watch for:` message; `new_trigger` and the skill no longer repeat it.
  - `promote_to_chat` and `stateful` state their real defaults: with a person present the question
    starts at this conversation (a rule) or the inbox (a schedule); with nobody to ask, both are false.
  - Each refusal and each id a tool cannot find ends with the next step: `cron_list shows the ids and
    names`, `list_triggers shows the ids`, `report what you would have done, so a person can do it`
    (a sub-agent) and `a person can do it with the slash command` (no UI). `set_cron_job_state` no
    longer ends every refusal, a disable's included, with `; use /cron enable <id>`.
  - `cron_list` counts this project's new findings (`inbox: 1 new finding`); `all_projects` counts the
    machine's.
- **The page says each thing in one place.**
  - The list has no All / Needs you / Unread tabs: the cards are what needs you, and each row keeps
    its `⚑ N` and unread dot. The `Today` heading shows only when an `Earlier` group does too.
  - The away card no longer says `· N needs you`; the terminal's sentence still does.
  - The status bar says only whether pi-loops runs: no loop count, no terminal count.
  - The status chip is empty while idle (no `ready`).
  - A loop row has no `runs N` and no ` · loop`; a plain job's schedule ends ` · in its conversation`.
  - The project switcher names a project by its folder, with the whole path as its title; the
    header has no path chip.
  - The Loops pane shows Goal only while a goal is set, and has no This conversation section.
  - Controls whose title repeated their label lose the title; the theme and notifications are
    `theme: system|light|dark` and `notifications: on|off`. A row's holder tag has no title, with
    one exception: a `terminal` tag whose terminal answers nothing sent to it keeps a title that
    says so.
  - The door is one heading, one line and the code field.
  - A card whose conversation is gone says `its conversation is gone; runs here` (or `runs in a new
    conversation in <project>`), not which button to press.
  - Other projects' loops, rules and findings are counted (`+ 2 loops in other projects`) with no
    terminal command; more new findings than the cards show is `+ N more`.
  - The Watch card has no command box, no `Model` row and no `WATCH` tag; the terminal's question
    keeps its `Command` line.
  - An untitled conversation is named by its id's first 13 characters (`01a1c183-7467`), as
    elsewhere.
- **The terminal and the command line say each thing once, in one form.**
  - A conversation is named by its id's first 13 characters on every surface; the first 8 were
    shared by conversations started about a minute apart. `pi-loops sessions` keeps 16.
  - `pi-loops status` and the Background view list a loop as failing only after three failures in
    a row, as `/cron` and the badge do, and name it by its label, never its whole id.
  - The widget lists Rules (`condition → action`, marked only `[disabled]` or `[every time]`),
    Loops, Runs and MCP; the inbox count is the footer's, and a check is shown only when it went
    wrong.
  - `/cron` says `disabled` but not `enabled`, marks catch-up only where it differs from the
    default, prints the last fired time in local time, and the path only in `/cron all`.
  - Bare `/triggers` lists the rules; `/triggers status` says in plain words what checks them.
    A rule row has no `fire_once` or `promote_to_chat`.
  - `pi-loops inbox list` names the loop by its label in local time, and a dismiss tells the loop
    by its label. `pi-loops status` prints the start once, and every time in local time.
  - `/pi-loops`, `/recipe` and `/goal` drop their taglines; both recipe lists show each recipe's
    one line, with no `—` column.
  - `/cron runs` says `stopped` for a run that a quit or restart ended, not `FAILED: ?`.
  - An error prints `pi-loops: <message>`, and the usage of that command only when it was typed
    wrong (exit 2); an unknown command points at `pi-loops --help`. A flag or a word a command
    does not read is refused (`status does not take --json`) instead of being ignored.
  - With HOME `/home/al`, `/home/alice/x` is no longer written `~ice/x`.

## [0.23.0] - 2026-10-30

Tagged, never published to npm. Everything below ships in 0.24.0.

### Upgrade notes

Read these before you upgrade from 0.22.x. Each one changes what runs, what it costs, or what a run
can see.

- **The commands that start and stop it are new.** `pi-loops status|stop|abort` and
  `/pi-loops status|start|stop` replace `pi-loops host status|stop|abort` and `/cron host`. The old
  spellings still work, but `/cron host stop` means something new: in 0.22 it only kept the last
  window from handing loops on as it quit; now it stops pi-loops in the background, and every loop
  pauses until `/pi-loops start`.
- **Plain jobs of closed conversations now run, and each run costs a turn.** In 0.22 they waited
  until you resumed the conversation. Now pi-loops runs them inside the closed conversation. The
  daily budget has no cap unless you set one: `[limits] daily_budget_usd` in `config.toml`. The
  first start of 0.23 says how many of your plain jobs this affects; `/cron all` lists them.
- **Loops and rule checks run in the background.** A run there does not get these from
  the window:
  - extensions given with `-e`, `--skill`, `--prompt-template`, `--system-prompt` and
    `--append-system-prompt` (creating a loop says so);
  - a key given with `--api-key`. When a service manager runs pi-loops, keys that are only
    exported in your shell do not reach it either. Keys saved with pi's `/login` always do;
  - the window's current model. A loop whose model you cleared with `/cron set --model -` uses
    pi's default model;
  - the window's trust. A loop or rule check loads a project's own settings, extensions and
    `.pi/mcp.toml` only when pi has saved trust for that exact directory, read at each run; `/trust`
    in a pi opened there saves it, and the window says so when a loop needs it. A plain job's run
    in its closed conversation uses pi's saved trust for that directory or a parent of it, as the
    conversation's owner would get on resume; "this session only" trust is not carried;
  - the window's live MCP connections. A run connects its own from `mcp.toml` and the project.
- **`--trigger-poll-secs` no longer has an effect.** Rule checks run in the background, and pi-loops
  reads `[triggers] poll_interval_secs` from `config.toml` there. Passing the flag warns at session start.
- **A loop keeps the built-in tools of the chat it was made in.** A loop made in `pi --tools read,ls`
  runs with `read` and `ls`, not with pi's default `bash`, `edit` and `write`. Loops made before this
  version run with pi's defaults; to restrict one, remove it and add it again in such a chat, or
  give it `--tools`.
- **`[host] auto = false` now means that loops do not run until `/pi-loops start`.** In 0.22 it
  only stopped the hand-off when the last window quit, and loops still ran while a window was open.
  The session-start line says when loops are paused for this reason.
- **pi-loops keeps running after the last window closes.** To stop it, run `/pi-loops stop` or
  `pi-loops stop`. It stays stopped until `/pi-loops start` or `pi-loops start`.
- **pi-loops needs node.** Under bun, pi-loops runs on the `node` on your PATH. If there is none,
  loops pause and the status line says why.
- **A pi-loops 0.22 window can report that pi-loops failed to start when you quit it.** pi-loops 0.23
  is already running, so the one the old window starts exits at once. Nothing is wrong;
  restart your 0.22 windows after you upgrade.
- **To go back to 0.22.8,** follow the steps under "Uninstall" in the README before you install it.

### Added
- **`pi-loops start`, `stop`, `restart`, `status` and `abort`, and `/pi-loops start|stop|restart|status`
  in pi.** They control the part of pi-loops that runs loops and rule checks in the background.
  `stop` keeps it stopped until `start`; `restart` waits for the old process to exit before it starts
  the new one. `pi-loops start --foreground` runs it in the terminal, for a systemd unit or a
  LaunchAgent that you write: `docs/cli.md` has a systemd example. pi-loops itself installs no unit.
- **A loop's results come back to the conversation that created it.** A loop's findings went to
  the machine-wide inbox and nothing told the conversation that started the loop. Each finding now
  names that conversation and its run's transcript, and a run record names the conversation too.
  When the conversation starts, one line says how many runs (and how many failed) and how many new
  findings its loops produced since `/inbox` was last listed there; listing `/inbox` clears it.
- **`/inbox open <n>` starts a new conversation from the run that filed a finding.** pi forks the
  run's transcript into a new session file and switches to it; the run's own transcript is not
  written. A transcript that a new finding points at is no longer pruned with the oldest runs
  (at most 100 such transcripts per loop).

### Changed
- **Loops run in the background.** Windows used to elect one of themselves to run the loops,
  and the last to quit handed them to a background process that went away again when a window
  opened. Now a window starts pi-loops in the background when there is a loop, a rule or a push
  server to run, it never yields to a window, and windows run only the plain jobs of the
  conversations they hold. `/pi-loops stop` stops it until `/pi-loops start`. A loop no longer shares
  a window's live MCP connections: it connects its own from `mcp.toml` and the project, as it always
  did in the background.
- **A background process that stops answering is replaced, one that keeps crashing is paused, and
  one that cannot start says so.** A window whose three ticks in a row get no answer from its socket,
  and whose heartbeat has stopped, kills it and starts another; one still ticking with a broken socket
  is reported instead. An uncaught error is logged first, then the process exits; three crashes
  within five minutes pause it for half an hour (`loops paused: pi-loops keeps crashing`), twice as
  long each time it crashes again as soon as it is back, at most a day; `/pi-loops start` ends a
  pause at once. A loop whose runs die with it three times in a row, each time the only run in
  flight, is parked. One that dies at startup is retried
  after 1, 5 and 30 minutes, and the status line says `loops paused: pi-loops could not start`. Under bun, pi-loops
  runs on the `node` on your PATH.
- **A rule's result goes to the conversation that created it, also when two conversations in one
  repository match in the same check.** One check covers a project's rules, and its result used to
  land in the inbox when the matched rules came from two conversations. Now each of those
  conversations gets the result. The result is the check's whole summary, not only the part about
  that conversation's rules.
- **A closed conversation's plain jobs run in it.** They used to sleep until the conversation was
  resumed. pi-loops now takes the conversation for the one turn and gives it back, so the answer is
  there on resume; `/cron` marks the job `[session … — runs in the background]`. It leaves
  alone a file written by someone else in the last two minutes, and a window that opens the conversation mid-turn
  takes it back at once and runs the job itself, however late. Each turn is a run in `/cron runs`
  with its own cost, counted by the daily budget; a failed turn is a failed run (error, backoff, one
  retry for a one-shot), and a turn pi-loops stops itself runs again on its next tick. A rule's
  result for a closed conversation is appended to it too, instead of going to the inbox.
- **A rule's result reaches a closed conversation however busy it is, and you are told.** A result
  for a conversation pi-loops cannot take that instant waits in its queue and is appended on a later
  tick, instead of landing in the inbox; a queued result is kept until it is in the conversation,
  so a window quitting before it read one loses nothing. The `[inbox] since you last looked` line
  counts rule results appended while you were away, and findings in other projects apart.
- **A project's own push servers trigger its rules again.** pi-loops connects the push servers of
  trusted projects that have rules (a regression in the earlier releases of this redesign).
- **When pi-loops is stopped or disabled, every surface says its work is paused.** With pi-loops stopped by hand,
  `[host] auto = false` or `PI_LOOPS_HOST=off`, no loop runs. The status line, `/cron`, the
  session-start line and `pi-loops status` now say so and why, instead of promising next runs.
- **pi-loops picks up edits without a restart.** It rereads `mcp.toml` every minute and starts or
  stops only the servers that changed, and a project's AGENTS.md, skills, extensions and settings
  reach the next run after they are edited. `pi-loops status` names the process whose environment
  the background process has.
- **A plain job runs on its conversation's model.** It is no longer pinned to the model of the chat
  it was made in, so it uses the same model whether its conversation is open or closed.
- **The window tells you what happens in the background.** The status line, the panel and the run
  cards follow the background process's runs as they start and finish, not a tick later. A rule
  check that matched or failed shows its card as in 0.22, and the browser panel's "last check" line
  is back. When a rule's result is added to one of this project's closed conversations, the open
  windows of the project say which one. A loop disabled or parked there, a state write that failed, an untrusted project, an
  extension that did not load and the budget pause are said once in the windows of that project, as
  they were when loops ran in a window. Quitting says whether loops keep running in the background,
  or why they are paused. The since-you-looked line and the session-start lines come after a
  resumed conversation's history, where a long one no longer pushes them off the screen.
- **A window shows and stops what pi-loops runs.** The running badge, `/triggers running`,
  `/triggers status`, the panel and the browser panel include pi-loops' runs and checks, and
  `/triggers abort` can stop a loop running in the background again. The browser panel reads
  whether pi-loops is running on every refresh, so it no longer says `pi-loops is not running`
  while it runs, and the last rule check it shows is this project's.
- **pi-loops has a read-only status page** on `http://127.0.0.1:4174/`: which process holds each
  conversation, what is running, budget, failing jobs and MCP servers. `pi-loops status --url`
  prints its address with the token. It takes no action; abort, run and stop stay on the socket.
  The token survives a restart; `docs/cli.md` says how to retire one.
- **During an upgrade, pi-loops 0.22 windows stand by for loops.** pi-loops writes the file those
  windows elect through, so they do not run loops beside it. They still fire their own
  conversations' plain jobs; restart them.

### Fixed
- **The browser window follows `/inbox open`.** Opening a finding forked the run into a new
  conversation and switched pi to it, but the page kept showing the old conversation until it was
  reloaded by hand. It now reloads onto the new one, as `/session import --resume` does too.
- **A conversation open in two windows no longer fires its plain jobs in both.** One window holds
  the conversation; the other is a viewer and `/cron` there says `[session … — open in pid N]`.
  The holder changes only when its process is gone, so a window that is quiet for hours keeps it.
  A window that shares its conversation with a pi-loops 0.22 window says so once, because that
  window still fires the jobs on its own. A viewer no longer writes pi-loops' views into the
  conversation (`/cron`, `/inbox`, run cards). A window whose copy is older than the file (the
  other window added turns, or pi-loops appended a rule result) fires nothing into it: it says to
  `/resume` the conversation, and its plain jobs and rule results wait until then. Before, its turns
  forked the conversation and hid the other window's answers on a dead branch.
- **A project's `.pi/mcp.toml` no longer starts its servers before you trust the project.** pi
  does not ask about a directory that has none of its own settings, skills or extensions, and
  treats it as trusted; pi-loops took that answer, so opening a cloned repository started the
  command its `.pi/mcp.toml` names. There, the file now loads only once `/trust` has saved trust
  (pi applies it at its next start) or with `pi --approve`, and the window says it ignored the file
  until then.
- **The lines a session starts with are all on the screen.** pi shows back-to-back notices on one
  line, so only the last one stayed: "since you last looked", the viewer line and the one-time
  notice that plain jobs now cost turns were replaced before anyone saw them. They are now one
  notice, and the one-time notice counts as said only once it is shown.
- **A rule's result lands in the conversation that created it.** A check that ran in a different
  window than the rule's conversation now queues the result for the window holding that
  conversation; a closed conversation gets it appended by pi-loops (see "Changed").
- **Removing a loop stops its run.** A loop removed while it ran in the background went on to its
  deadline; pi-loops now stops that run on its next tick, wherever the removal was made.
- **A damaged `triggers.json` costs its rules, not every loop.** The window counted no work and
  started nothing, and pi-loops itself exited at start. The store's error now names its file.
- **The background process starts where pi's packages are hoisted.** It looked for pi's
  dependencies only inside pi's own `node_modules`; a hoisted npm install or pnpm put them beside pi.
- **Smaller fixes for a long-running background process.** A loop's extension set that a newer
  one replaces (any `/model` rewrites `settings.json`) shuts down when its runs end, not under them,
  and an unused one after an hour. A rule result that pi dropped from its queue (Esc while it
  answered) is offered again. A clock set back no longer holds every plain job of a closed
  conversation. A lease left held by a failed release is given back. One failed `ps` no longer
  counts a healthy process as gone. Several windows replacing one wedged process count one crash.
  A `pi-loops stop` that lands while a window starts pi-loops is kept. `cron_create` and
  `new_trigger` say when pi-loops is paused. `pi-loops start|stop|restart --help` prints the usage
  instead of acting. The browser front end answers a malformed request line with 400 instead of
  exiting, and a relative `PI_LOOPS_DIR` reaches the background process as an absolute path.

## [0.22.8] - 2026-10-28

### Fixed
- **A slot is not run twice when the clock changes hands.** A headless host that read `jobs.json`
  just before an interactive pi took the clock could still dispatch from that snapshot. The pi
  had already run the slot and cleared `running`, so the host claimed and ran it a second time,
  and in one variant wrote an older `lastDueAt` back so a newer slot was owed again. A claim now
  fails when the job's `lastDueAt` or `lastFiredAt` moved since the snapshot. Found with a TLA+
  model of the scheduler. [#51](https://github.com/alphacoder-v0/pi-loops/issues/51),
  [#87](https://github.com/alphacoder-v0/pi-loops/pull/87)
- **A host that learns from its own tick that it lost the clock leaves cleanly.** It awaited
  `exit()` inside the tick, and `exit()` stops the scheduler, which waits for that same tick. The
  host then left only through the 10 s `process.exit` fallback: its runs in flight wrote no
  record and no `run_end` event, and `host.json` was left behind, so the next pi reported a
  crashed host. [#52](https://github.com/alphacoder-v0/pi-loops/issues/52),
  [#87](https://github.com/alphacoder-v0/pi-loops/pull/87)

## [0.22.7] - 2026-10-28

### Changed
- **Both READMEs install with one line you can paste.** The install block held the npm command, a
  GitHub command pinned to the current tag, a local checkout and `pi -e`. The pinned tag had to
  change with every release, and the extra lines kept the block from being pasted as it is. The
  block is now `pi install npm:@alphacoder-v0/pi-loops`; the text below it gives the checkout
  routes to people who work on the code.

### Fixed
- **The browser's thinking picker offers `max`.** Its fallback list, and the options in the page
  before the script replaces them, was a copy of the thinking levels kept by hand. It had lost
  `max`, which pi-loops accepts. It now offers every level pi accepts, and a test keeps the fallback
  equal to `THINKING_LEVELS`. [#84](https://github.com/alphacoder-v0/pi-loops/pull/84)
- **In the browser, a reply shares one line with the work before it.** A turn with work took two
  header lines: the work row's summary (`6 steps · thinking, read, bash`) and the reply's
  `ASSISTANT` label with its copy button. The label and the copy button are now in the work row's
  summary, and the reply no longer ends the stretch, so steps after the answer join the same row.
  A reply with no work keeps its own label row. [#86](https://github.com/alphacoder-v0/pi-loops/pull/86)

## [0.22.6] - 2026-10-20

### Fixed
- **A finished loop run no longer leaves the shared extensions stale.** Every run in one project
  shares one loaded extension set, and a finished run's `session.dispose()` invalidated the
  runtime those extensions captured at load time. The restore that was meant to undo it read a
  flag pi keeps in a closure, so it never did anything: from the second run on, every `pi.*`
  call from a shared extension threw "This extension ctx is stale", an extension that gates
  tool calls (pi-permission-system, say) blocked every tool call, and the event-bus listeners
  the extensions registered at load were gone. The shared runtime is now never invalidated; each
  run's own ExtensionRunner still is. The cost: a listener an extension adds inside a per-run
  handler is kept for the life of the host. `test/sdk-runner.test.ts`: *a finished run does not
  leave the shared extensions stale for the next run*. [#81](https://github.com/alphacoder-v0/pi-loops/pull/81)
  by [@advaitpaliwal](https://github.com/advaitpaliwal).

## [0.22.5] - 2026-09-28

### Changed
- **Both READMEs say what `/cron remove` reaches.** The command tables put `remove` in one row
  with `enable` and `disable`, which resolve a name across the machine; removal stopped doing
  that in 0.22.4 and the row never said so. It now states the rule: a name of this project, or
  the exact id of a job anywhere.
- **The design principles say when a job disappears.** Principle 11 said a job goes when you
  remove it "and not before", which a one-shot that has fired and a job `/cron gc` collects
  both contradict. It now names all three, and says none of them is time passing.
- **`/cron` says `skipped overlaps`.** The listing called the counter `overlap skips`, while the
  terminal panel and docs/loops.md call it `skipped overlaps`. The listing now uses the same name.
- **The `/cron` listing is in `src/job-lines.ts`.** It was composed inside the extension's default
  export, where no test can reach it. The lines are unchanged; each marker and column now has a test.
- **docs/design.md counts eight recipes** and names `deps-sweeper`, which ships but was not listed.

### Fixed
- **A long session with non-ASCII text is listed as truncated again.** The session-list window is
  64 KB of *bytes*, but the check asked whether the decoded string was that many UTF-16 code units
  long. With CJK text the decoded length is smaller, so a session well past the window read as
  complete and the resume picker printed a floor (`314 message(s)`) as an exact count. Both copies —
  `src/session-head.ts` and the one inside `src/web.mjs` — now compare the bytes actually read.
- **`pi-loops sessions --limit` refuses a value it cannot use.** `--limit abc` and `--limit 0`
  printed nothing and exited 0, the same output as a project with no sessions, and `--limit -1`
  printed all but the oldest. The value must now be a whole number of at least 1.
- **`/triggers audit` refuses a limit it cannot read.** `alll`, `0` and `25x` quietly became the
  default of 10 or 25, and `-5` printed almost the whole audit file. Anything other than one whole
  number of at least 1 and `--all` now prints the usage line.
- **The `/goal` evaluator gets the 40 000 characters docs/goal.md promises.** The cap counted UTF-16
  code units, so an emoji-heavy transcript was cut to about half and could begin on half a character.
- **The browser shows pi's last words with the cut marked.** When pi exits, the server cut its
  stderr to 4000 UTF-16 code units and said nothing, so the tail looked whole and could begin on half
  a character. The cut now counts characters and starts with `… (N chars dropped)`.
- **The browser panel shows an MCP server's last error whole.** The Runtime box cut it at 120
  characters with no ellipsis, although the error it receives is already capped at 160 and marked.
- **The browser job card shows a loop's skipped overlaps,** as `/cron` and the terminal panel do.
- **The browser panel keeps a job whose checkout is gone in this project.** It resolved a missing
  path only one directory up, so a removed worktree two levels down counted as another project's,
  while `/cron` still listed it with `[orphan: cwd missing]`. It now resolves the deepest ancestor
  that exists, as `src/paths.ts` does.
- **docs/web-ui-parity.md names a test that exists.** One line of the front-end gate named a test
  that had been renamed. A new test checks every test name that a document gives.

## [0.22.4] - 2026-09-20

### Fixed
- **Removing a running job aborts the run, and the run leaves nothing behind.** `/cron remove`,
  `cron_remove` and `/recipe remove` deleted the job and left its sub-agent going; the run then
  wrote its state, filed a finding for a job that no longer existed and recreated `sessions/<id>/`.
  Removal now aborts an in-flight run and gives it up to two seconds to write its record — enough for
  a normal abort, not a wait that outlasts a wedged sub-agent — and a run that finds its job gone
  writes the record only, discarding the state and the findings.
- **`/cron gc --purge` also collects the transcripts of jobs that are gone.** A removed job that
  never wrote state but left `sessions/<id>/` behind was invisible to `orphanStates()`, so its
  transcripts stayed for ever. The orphan scan now unions the state files with the transcript
  directories and counts both in the size it reports.
- **`/recipe remove --purge` keeps a playbook you edited.** `purgeInstall` deleted every file in the
  record without comparing it with its untouched copy under `.orig/`, so an edit that `/recipe
  update` would have preserved was destroyed without a word. It now removes a file only while it
  still matches its untouched copy, keeps and names the edited ones, and leaves the directory in
  place when one remains.
- **A run whose `jobs.json` is torn mid-flight no longer disappears.** A run re-read the store to ask
  whether its job was still there, and an empty or too-new file made that read throw: the record, the
  findings and the run-finished callback were all skipped, so a run that had completed left no trace.
  A store that cannot be read now counts as "the job is still there" — the record and the findings are
  written, and only the job's own bookkeeping is skipped.
- **`/recipe remove --purge` keeps a setup script you edited.** The install copied the setup script
  but kept no untouched copy of it, and purge deleted it unconditionally, so an edited script was
  destroyed without a word. The install now writes the `.orig` copy and purge compares it like any
  other file, keeping and naming the edited one.
- **The collection of a removed job's leftovers says what it does, and counts all of it.**
  `removeWhere` deleted state and transcripts with no flag, so the next caller would have thrown away
  a loop's notes unasked; it now keeps them unless the caller passes `purge`, which is what gc does.
  The orphan scan also walks the whole transcript tree, so a nested file that `purgeState` deletes is
  counted in the size `/cron gc` reports.
- **The command line finds a project's sessions and recipe jobs from a subdirectory.** Three listings
  compared the recorded directory with `===`, so run from a subdirectory of the project they answered
  "nothing here" or "0 job(s)". They now use the same realpath-and-containment match the rest of
  pi-loops uses.
- **The docs say the command line does not delete.** There is no `cron remove`, `recipe remove` or
  `inbox clear` on it: removal asks a person to confirm and records what it did in the session's
  control-plane audit, so it stays in the slash commands.
- **`/cron remove <name>` no longer reaches into another project.** A name resolved machine-wide, so
  a name this project does not have deleted another checkout's job and said so in the same words as
  any other removal. It now follows the rule `cron_remove` already had — a name resolves here, and
  another project's job needs its exact id — and a removal that did reach outside names the project
  it reached into.
- **A one-shot that retires itself leaves a control-plane audit entry.** A one-shot was removed after
  it fired or failed for the second time with nothing in the trail; the self-removal now goes through
  the same audit as a removal a person asked for.

## [0.22.3] - 2026-09-16

### Changed
- **A job or rule card opens instead of being cut off.** The Automation panel sliced a job's prompt
  to ninety characters, a rule's condition and action to eighty, and the last error to one hundred
  and twenty, with no way to see the rest. Every card is a `<details>` now — closed it shows a
  two-line preview, open it shows the whole text and the fields the terminal's `/cron` line has —
  and it keeps that open or closed state across the panel's eight-second redraw. The full prompt,
  condition, action and last error are masked with the same secret patterns as the stderr tail
  before they leave the server.

## [0.22.2] - 2026-09-16

### Changed
- **The extension puts `pi-loops` on your PATH, instead of you typing a node path out of the
  README.** `pi install` leaves this package under pi's directory and nothing on your `PATH`, so
  `pi-loops` only existed after `install-launcher` had been run once — and the first time there was
  no `pi-loops` to run it with, which is why the install instructions ended in a bare `node
  ~/.pi/agent/npm/node_modules/@alphacoder-v0/pi-loops/src/cli-entry.mjs install-launcher`. The
  launcher that wrote then went stale by itself when pi reinstalled the package by the other route
  (0.22.1). pi loads this extension at every session start and knows, at that moment, both where it
  runs and where a launcher would go: so the first session that finds none anywhere on your `PATH`
  asks once — the same question `/pi-loops install-launcher` asks — and a no is remembered in
  `ui.json` and never asked again. A launcher of ours is rewritten at the next start in two cases
  and only two — the copy it names is not on disk any more, or the copy it names is this one and the
  node or the shape of the script changed — with one line saying that it was and why; one naming
  another copy that is still there belongs to that copy, so an install and a checkout on the same
  machine never trade the file back and forth. Nothing else is touched: a `pi-loops` this project
  did not write is left alone, a checkout is never asked for a launcher that is not there (one
  written from a checkout is still kept current), and `/pi-loops install-launcher` still writes one
  whenever you want it, clearing the remembered no. The script itself now also lists the copy it
  runs once rather than twice, which is what an installed copy — where the entry it records is one
  of pi's own two locations — used to get.

## [0.22.1] - 2026-09-16

### Fixed
- **The launcher survives the package being installed by the other route.** The `sh` script
  `install-launcher` writes named one entry file and nothing else, so `pi install npm:…` over a
  `git:` copy — or the reverse — left every `pi-loops` ending in Node's `Cannot find module
  …/src/cli-entry.mjs` stack trace, `pi-loops upgrade` included; the comment claiming it "survives
  the package moving" was the only thing that did. It now carries both places pi installs this
  package to (`npm/node_modules/<name>` and `git/<host>/<owner>/<repo>`, under the agent directory
  it was written with) as literal paths and runs the first one that is there, falls back to the
  `node` on `PATH` when the node it recorded has gone too, and when no copy is in any of them says
  so in one line — write the launcher again with `install-launcher` — instead of a stack trace.

## [0.22.0] - 2026-09-16

### Added
- **One shape for a finding.** A line of `inbox.jsonl` is now the very object `pi-loops inbox
  --json` prints — the ten fields of [docs/downstream.md](docs/downstream.md) §3, in their order,
  under their names — instead of a third spelling of the same record (`trace_id` for the run id,
  camelCase in memory, keys left out when they were empty). The entry in memory has those names
  too, so both translations are a copy and a subset: nothing is renamed on the way in or out, and
  a field that has to be added is added in one place. Lines written by earlier versions are still
  read, and rewritten in the new shape the next time a claim or a dismiss touches them. `kind` is
  now on every finding (`news` when the text is not a checkpoint) rather than only on checkpoints.
  Keeping pi-loops' own fields — `job_id`, `session_id`, `claimed_by`, `verified_reason`,
  `dismissed_at` — on the same line after the ten is this version's choice, not something the
  interface asks for: they are private state and a program that reads them is reading what it was
  told not to.

### Changed
- **The contract is written once.** `CONTRACT.md` §2 fixes what a program may depend on — the
  instance, the shapes of a recipe, a playbook, a finding and a run event, the permitted actions,
  the three interfaces — and [docs/downstream.md](docs/downstream.md) is now the same three in
  use: an example of each and a pointer to the rule, instead of a second wording of it. The page
  ships with the package alongside `CONTRACT.md`, and `test/downstream-doc.test.ts` reads both:
  every name §2.2 fixes exists in the source, and the page's JSON example is `FINDING_FIELDS`
  exactly.
- **A run's two hook events are built once.** `run_start` and `run_end` were assembled twice,
  near-verbatim, in the interactive extension and in the headless host — so which process held the
  clock could change what a rule saw, and nothing but a comment said it should not. Both now call
  `runStartEvent` / `runEndEvent` in `src/hooks.ts`, and the `run_*` fields
  [docs/downstream.md](docs/downstream.md) §2 names are pinned by a test there.

### Fixed
- **A number is refused where no list was printed, by the resolver itself.** `pi-loops inbox claim 1`
  was refused by one line in the CLI while the resolver underneath still resolved `1` to the first
  finding, and the model-facing tools guarded jobs and rules the same way, each on its own.
  `resolveInboxRef`, `resolveJobRef` and `resolveRuleRef` now resolve an all-digit reference to
  nothing unless the caller says `ordinals: true`, which only `/inbox`, `/cron` and `/triggers`
  do — they number what they show. The CLI and the tools no longer carry their own check, and the
  messages a person sees are unchanged.
- **daily-digest reads nothing under the loops directory.** Its playbook told a run to read
  `runs.jsonl` and `jobs.json`, two files [docs/downstream.md](docs/downstream.md) says change
  without notice; it now asks the `cron_list` tool, which lists each job's `last_error` and, new,
  its `consecutive_failures`, and `pi-loops inbox list --json` for the findings still waiting. The
  contract check that installs every packaged recipe and searches its files for the names of the
  private files (`test/contract/1-second-implementation.sh`) is what caught it, and what keeps the
  next recipe from doing the same.
- **One archive, one set of answers.** `/session-export` and `pi-loops export`, and
  `/session-import` and `pi-loops import`, decided the same three things twice and had drifted
  apart on all three; each decision now lives once, in `src/archive.ts`. What changes:
  `pi-loops export` follows the session that created a job or rule, the way the slash command
  always has, instead of archiving every loop in the project — including a colleague's, and
  including none of your own reached through a worktree or a symlinked path, which its
  string comparison of directories missed. `/session-import` takes `--activate-triggers=ask` and
  the space-separated `--activate-triggers ask`, both of which it used to refuse. `pi-loops import`
  defaults to `ask` like the slash command (it defaulted to `off`), asks after the import rather
  than before it, with the counts, and rolls a half-written import back — a failed store write
  used to leave the jobs in, the loop state on disk, and a session file nothing pointed at.

## [0.21.0] - 2026-09-16

### Added
- **What a program may depend on.** [docs/downstream.md](docs/downstream.md) is the whole list of
  what a program that is not pi-loops may rely on: a recipe directory, `run_start` / `run_end` in
  `hooks.toml` with their `PI_RUN_*` variables, and `pi-loops inbox list | claim <id> | dismiss <id>
  [--reason <text>] --json` — a new command that does what `/inbox` does with no pi open — and it
  says that nothing else is one: no file under `~/.pi/agent/loops`, no slash command's wording,
  not the browser page. The list is small on purpose: every name on it is a promise never to
  rename or remove, so it holds only what a closed loop needs. That the list is *enough* is
  proved rather than asserted: `test/downstream/fixture-recipe/` is a recipe that uses only it —
  installed from its directory, its run commits a file and files a checkpoint, and its `run_end`
  hook finds that finding by `PI_RUN_ID` and claims it — and `test/downstream/closed-loop.sh`
  checks the file, the commit and the claim from the outside with `sh` and `jq`, importing none
  of this package's code; the model is a loopback stand-in (`npm run check:downstream`, part of
  `npm run ci`). The third item was added for that proof: with only the first two, a hook could
  count a run's findings but neither read nor mark one. A test keeps the page honest the other
  way: every `PI_RUN_*` variable, manifest key and finding field it names must exist in `src/`.
- **A dismiss can say why, and the loop hears it.** `/inbox dismiss <n> <reason>` keeps the
  reason on the entry (`dismiss_reason`, with `dismissed_at`) and puts it in front of the next run
  of the loop that reported the finding, in a `[dismissed]` block between its notes and its task:
  do not report this again unless what it describes has changed, and carry into your notes what
  you need to remember that. Shown to that one run only — the notes are the loop's only memory,
  and a channel the notes cap does not bound would be one it could not edit. Up to eight per run,
  newest kept. A bare dismiss and `/inbox clear` stay silent as before; `/inbox all` shows the
  reason on the dismissed line. Until now the only answer to a finding was to claim it or to say
  nothing, and a loop that misjudged what counts as a finding went on misjudging it every night.
- **`deps-sweeper` recipe.** Mondays at eight: the project's audit and outdated commands, and one
  finding per advisory or major-version gap not already in its notes. Under `propose`, patch and
  minor updates are applied in a worktree, the project's check command run, and a pull request
  opened — one per run, never a major, never a package on the playbook's deny list, and the same
  package attempted twice without a green check is a stop. Eight recipes now ship.
- **Was it worth running.** `/cron` shows, per loop, the last thirty days of findings filed and
  what a person did with them (`30d: 6 findings · 6 dismissed (4 with a reason)`), and marks
  `[quiet ×N]` once the N newest runs found nothing. `/cron cost` puts the same counts beside each
  job's spend. `cron_list` gives the model both (`signal_30d`, `quiet_streak`). Computed from the
  run log and the inbox (`src/job-signal.ts`); nothing is stored and no schedule is changed — a
  quiet watch is supposed to be quiet, and the number is what to read before making it hourly.
- **Every checkpoint says three things.** A finding that asks a person to decide now carries, in
  every packaged playbook, the decision, what waits on it, and what happens if nobody acts
  (`… · waits: your merge · if not: the branch stays; later runs build on it`). docs/recipes.md
  has the shape. News — a merged pull request, a red check — stays as it was.
- **autoresearch looks back.** Five retired experiments in a row since the last kept one is a
  finding asking whether the contract is wrong, and the loop stays out of the idea classes it has
  exhausted; ten in a row stops it until `RESEARCH.md` changes. Before this an hourly loop in the
  wrong search space ran until the budget cap.
- **What a recipe may never do, before it is installed.** `/recipe show` and the install
  confirmation print each playbook's `## Never` section — the safety envelope of an unattended
  run, which until now was read after the install, if at all — with a `tier` line and the
  situations the recipe is for (`useful_when` in the manifest). `/recipe list` shows the eight in
  two groups: three starters that only read and file findings (`daily-digest`, `pr-watch`,
  `changelog-draft`), and the advanced ones that write to a worktree, a tracker or a pull request.
  The four playbooks that kept their prohibitions in the body (`triage`, `implement`, `release`,
  `experiment`) gain the section, with nothing new in it; `/recipe update` carries it into
  installed copies.
- **A recipe is checked against the project before it is installed.** The confirmation ends
  with *Before the first run*: whether `gh` is there and logged in, whether there is an `origin`,
  a CI workflow, a lockfile, whether the tracker is GitHub — each a line with ✓ or ✗ and what the
  miss means for the runs. Nothing blocks the install. A manifest names its checks (`needs`,
  `needs_propose`); a recipe that reads the tracker is checked for `gh` only when the tracker
  description uses it, so a local Markdown tracker is asked for nothing. `/recipe show` prints
  the same lines. Until now the first sign of a missing login was an empty inbox the next morning.
- **The inbox tells a decision from news.** A finding in the checkpoint shape
  (` · waits: … · if not: …`) is stored with `kind: "checkpoint"` when the run's findings are
  appended. `/inbox` lists checkpoints first, marks them `⚑`, and says `3 new, 1 needs a decision`
  in its header; the footer badge and the browser panel say `(1 decision)`. Claiming one tells the
  turn that the claim is the person's approval of the decision the finding recommends, so it is
  carried out rather than investigated again. Entries written before this read as news.
- **Esc pauses the goal.** Stopping a turn with Esc while a `/goal` is pursued pauses the goal —
  appended to the session, so `--resume` finds it paused — until `/goal resume`. Until now the
  aborted turn was merely not judged, and the next message ended with the evaluator sending the
  agent back to work. Esc during an evaluation stopped it before and still does.

### Fixed
- **issue-loop installs on a local Markdown tracker.** Its setup script ran `gh label create`
  whatever the tracker was, so a project with `.scratch/issues/` and no `gh` stopped at "setup
  script failed; no jobs were created". The script now reads `docs/agents/issue-tracker.md`: a
  local tracker has no labels to create and it says so; a GitHub tracker without `gh`, or with
  `gh` not logged in, is told what to run by hand and the install goes on — the first run reports
  what it cannot do. The local tracker description gains the two operations it never named:
  requesting changes (a comment and the status back to `agent-working`) and merging (`git merge`,
  status `done`, file to `closed/`), and the implement playbook reads review feedback from the
  item's comments where there is no pull request.

## [0.20.0] - 2026-09-14

### Added
- **Five more recipes.** `daily-digest` files one finding a morning saying what needs a look —
  open items, a red default branch, a loop that failed its last two runs — or none on a quiet day.
  `pr-watch` gives every open pull request one state and reports only what changed, or a stall
  that lasted another day; under `propose` it may leave one comment per stall. `ci-sweeper` turns
  a red default branch into a finding, or under `propose` a fix in a worktree and a pull request,
  with the failure signature as memory and a stop after two failed attempts. `ecosystem` finds who
  uses or forks the project and drafts the one reply or invitation worth sending, every draft a
  finding a person sends by claiming it, its only level `propose`. `changelog-draft` gains
  `propose`: the entry and the version bump in a release pull request. None of these touch
  `src/`; `test/recipe.test.ts` holds every packaged manifest and playbook to the same rules.

### Fixed
- `@earendil-works/pi-ai` is listed in `peerDependencies`: two files import a type from it, and
  pi's packaging rules ask that every bundled package imported be listed.
- The "escape hatch" front-end test read the fake pi's log unconditionally and failed on runs
  where nothing had reached pi yet — which is the fact it was asserting. A missing log now reads
  as empty.

## [0.19.3] - 2026-09-14

### Fixed
- **Six tabs of the browser front end and nothing you typed was sent** (#14). A browser gives one
  address six connections, and every open tab held one for its event stream — so the sixth tab, or
  a few left behind the first, left nothing for `POST /prompt`: the fetch queued, neither
  succeeding nor failing, the bubble drawn and the message never delivered. A tab now closes its
  stream fifteen seconds after going into the background (`paused in background`) and opens a new
  one when looked at again, polling at once so the seq/epoch check reloads what it missed; the pi
  process behind the page, and its jobs, are not involved either way. And a send that has not
  settled in six seconds says `still sending — if it never lands, close the other tabs of this
  address` instead of looking alive.

## [0.19.2] - 2026-09-14

### Fixed
- **A plain job of another session was promised a next run, could be run into the wrong chat, and
  was called dormant as if that were a fault** (#15). A plain job belongs to the session that
  created it — its result is a message in that conversation — and dispatch has always honoured
  that; the lists did not. `cron_list` printed a `next_run` for a job this process would never
  dispatch (the same class the `[other host]` fix closed for the machine half of the predicate),
  the browser panel showed the time it read from `next-runs.json`, and `/cron run` injected the job
  into whatever chat was open. On 2026-09-14 a daily digest missed its slot exactly this way, and
  the only surface that knew was the terminal's `[dormant …]` marker. Now one predicate
  (`src/job-owner.ts`) answers "does it run here" for dispatch, `/cron`, `cron_list`, the panel and
  `/cron run`: another session lists it as `[session <id> — resume it to run]` with no next run,
  `cron_list` says the same and sets `owner_session` / `asleep`, the panel says what would wake it,
  and `/cron run` refuses it with the same sentence. "Asleep" replaces "dormant" in the vocabulary:
  it is waiting for its conversation, not broken. The `catch_up` description now says when a
  plain job's missed slot is honoured (when its session is next opened); the skill tells the model
  that anything meant to run unattended is a loop. Parking stays what it was and is now documented
  as such: a plain job is disabled once its session's file has been deleted, not before.

## [0.19.1] - 2026-09-14

### Changed
- **`pi-loops sessions` says what a session is, not only which.** It printed the id, the mtime and
  the cwd, so telling two sessions apart meant opening them. It now prints one line a person can
  tell them apart by: the short id, when the session started, the automation it has
  (`[2 cron, 1 trigger]`, `[automation off]`), and what was first said in it — the name it was
  given, or the first message cut at eighty characters, by characters and never inside one.
  `--all` puts the cwd after the id. `src/session-head.ts` reads the head of a session file for
  it; the browser front end's own copy of that reading is unchanged.
- **The session commands are two words in the browser front end.** `/sessions` lists this
  project's sessions in the feed, and `/session export [path]` / `/session import <path>` are the
  archive commands, delivered as `/session-export` / `/session-import`. pi's built-in `/session` is
  a terminal command that does not exist over rpc — that is why the extension's commands are
  hyphenated in the terminal, and why the page can spell them plainly.

## [0.19.0] - 2026-09-14

### Removed
- **The machine, as a concept.** Every job and rule used to carry the hostname that created it;
  another machine sharing the `$HOME` ignored it and listed it as `[other host: <name>]`,
  `/cron set <ref> --host here|-` and `/triggers set --host` re-homed it, `cron_list` printed
  `other_host:`, the leader and next-runs files were named `scheduler.<host>.json` and
  `next-runs.<host>.json`, and an imported archive was re-stamped for the importing machine. None
  of it matches the way pi-loops is used: pi runs on one machine, the loops run
  there, and a phone or a laptop reaches the browser front end over a tailnet without moving the
  execution anywhere. All of it is gone. A `host` field an older build left in `jobs.json`,
  `triggers.json` or a `.pisession` archive is ignored when read and dropped on the next write; the
  leader file is `scheduler.json`, the next-runs file `next-runs.json`. Two machines syncing one
  `$HOME` now both run every job — not supported, and said so rather than half-handled
  (`docs/design.md` §19). "Host" means one thing here now: the headless process.

## [0.18.0] - 2026-09-14

### Added
- **Recipes: a project run on loops, installed in one command.** A recipe is a directory —
  `recipe.toml`, one playbook per job, an optional setup script — and `/recipe add <name>` installs
  it into the open project: one question (the autonomy level, `report` / `propose` / `act`, written
  as the first line of each playbook), one confirmation showing every file, the setup script and
  every `/cron add` line, then the jobs through the same code path `/cron add` uses. The playbooks
  are copied to `.agents/skills/<name>/` — where pi also discovers them as `/skill:` commands — and
  the directory is listed in `.git/info/exclude`, so the repository is untouched; a job's prompt is
  a pointer to its playbook, read fresh on every run, so editing the file changes the next run.
  `/recipe update` is a three-way merge against the untouched copy kept at install (under `.orig/`), and a conflict
  is handed to the agent to resolve with you rather than left as markers in a file a loop would
  follow. `/recipe remove` takes the jobs and leaves the files unless `--purge`. Each `[[job]]` in a
  manifest is validated by building the `/cron add` line it stands for and parsing it with the same
  parser. The one step no template can do — describing this project's tracker — is handed to the
  session with the prompt in `recipes/_tracker-setup.md`, the way `/inbox claim` hands over a
  finding, written to `docs/agents/issue-tracker.md` in the layout Matt Pocock's engineering
  skills use and excluded from the repository like the playbooks — and the wizard resumes on its
  own once that turn ends with the file in place. `pi-loops recipe list|show|add` in a shell does the deterministic part and stops
  before the setup script and the jobs. `docs/recipes.md`; vocabulary in `CONTEXT.md`, decisions in
  `docs/design.md` §15–18.
- **Two recipes.** `issue-loop`: the tracker as a state machine (Matt Pocock's five triage states
  plus `agent-working`, `in-review`, `agent-blocked`) that two loops turn, a triage loop that
  reproduces, checks `.out-of-scope/` and writes agent briefs, and an implement loop that claims
  one issue per run, builds it in a worktree and opens the pull request; a person promotes and
  merges. `autoresearch`: one experiment per run against a `RESEARCH.md` contract you wrote, a
  `results.tsv` ledger where retired ideas stay as negative evidence, a worktree per experiment,
  and promotion only when the `--verify` checker has re-run the held-out command itself; with a
  pure-Python exact k-NN example whose baseline is a speedup of 1.0. `changelog-draft` is packaged
  as the release-side half of the issue loop.

### Fixed
- **The browser front end reported a slash command as timed out while it waited in a dialog.** A
  `/…` prompt is answered by pi when the command has finished, and a command that shows a setup
  script and asks for a yes finishes when the person answers; sixty seconds later the feed said
  `timed out after 60000ms` and the install went on to succeed. A slash command now gets fifteen
  minutes; everything else keeps sixty seconds.

## [0.17.6] - 2026-09-14

### Added
- **A pi version floor, and a refusal that names it.** pi-loops needs pi ≥ 0.84.3 — found by
  type-checking `src/` against older releases: 0.80.8 fails on `ctx.thinkingLevel` and
  `session_compact_failed`, 0.84.3 passes clean — and nothing said so. `peerDependencies` is `*`
  because pi's docs ask for that and pi installs with `--legacy-peer-deps`, which reads no range
  anyway; so on an older pi the first sign was a link error, "does not provide an export named
  ModelRuntime", from which nobody could read "your pi is too old". The manifest now points at
  `src/extension-entry.ts`, which imports nothing pi has not exported for a long time, reads
  pi's `VERSION` against `PI_MIN_VERSION` in `src/pi-floor.ts`, and only then imports the
  extension; an old pi prints `pi-loops needs pi 0.84.3 or newer and this is pi 0.80.8: upgrade pi`.
  Both READMEs state the floor and a test keeps them, the manifest and the code on one number.

## [0.17.5] - 2026-09-14

### Fixed
- **`/pi-loops install-launcher` ignored `--dir`, and asked about a directory it was not going to
  use.** Found by following the README, which says either route takes `--dir <dir>`: the
  command-line `install-launcher` did, the one inside pi called `installLauncher(undefined)` and
  showed a confirmation naming `~/.local/bin` whatever it was about to do. Answering yes to that
  question, with a launcher you already rely on in `~/.local/bin`, replaced it. The slash command now
  reads `--dir` (quoted, or starting with a `~` that no shell expanded on the way in) and the
  question names the absolute directory that will be written, which is then the one written — and says when that directory is not on your PATH instead
  of promising that `pi-loops` will work from anywhere. With nowhere to write it asks nothing and
  prints the refusal, which already explains `--dir`. The menu shows the flag.
- **The browser window used `~/.pi/agent/loops` even when pi's agent directory was somewhere else.**
  `PI_CODING_AGENT_DIR` moves everything pi keeps and the extension follows it; the launcher and
  `web.mjs` did not. With the variable set, the page's token, its automation panel and the
  `ui.json` holding the model you pick all lived in the default directory while the session behind
  the page wrote to the moved one — so the page opened on another setup's remembered model (a
  `Model "…" not found` warning, in the case that found it) and picking a model overwrote that
  setup's choice. Both now resolve the directory the way the extension does, `~` included.
  `PI_LOOPS_DIR` and `--loops-dir` still come first.

## [0.17.4] - 2026-09-14

### Added
- **pi-loops is on npm, and the documents say so.** `@alphacoder-v0/pi-loops` was published at
  0.17.3, installed from the registry into a clean directory, its `pi-loops` bin run from that
  `node_modules` layout, and loaded with `pi -e npm:@alphacoder-v0/pi-loops` before anything here
  changed. `piLoops.publishedToNpm` is now `true`, which is the one line `check:docs` was waiting
  for, and both READMEs lead with `pi install npm:@alphacoder-v0/pi-loops` — without a version,
  because pi treats an npm spec without an exact version as one `pi update --extensions` moves, and
  that is what someone who did not ask for a pin wants. GitHub stays the pinned route. The launcher
  instructions, the upgrade notes, the uninstall line and `docs/troubleshooting.md` name the npm
  install beside the git one.

### Fixed
- **`pi-loops upgrade` pinned an npm install that was following releases.** It answered every npm
  copy with `npm:<name>@<version>`, and pi skips an exact version in every later
  `pi update --extensions` — so the first upgrade of a bare install would also have been the last one
  anything but `upgrade` ever did. It now reads the entry pi recorded in the `settings.json` beside
  the install root (`~/.pi/agent/settings.json` for `~/.pi/agent/npm`, `.pi/settings.json` for a
  project's `.pi/npm`): an exact pin stays a pin, moved to the new version; a bare name, `@latest` or
  a range gets `npm:<name>@latest`. Not the bare name, which reads as the obvious answer and is wrong:
  over an existing install, `npm install <name>` keeps the range it saved the first time and installs
  nothing, so `upgrade` would have printed "upgraded" over the version it started from — checked
  against npm itself, not assumed. With no entry to read, it pins, as before. The unknown-command hint
  names the same spec.

## [0.17.3] - 2026-09-13

### Fixed
- **The `/cron` and `/triggers` subcommand menus named some of what exists.** `/cron`'s one-line
  menu — the thing printed when you get the command wrong — listed fourteen subcommands and left
  out `set`, `clear`, `cost`, `gc` and `host`; `/cron help` covered everything except `snapshot`;
  `/triggers` had lost `hooks` and `panel` from its menu *and* its completions, and its `set` clause
  showed three of the four flags the command takes. `/inbox`'s menu had lost `list`. None of this is
  cosmetic: a subcommand missing from every list a person can read is a subcommand nobody finds. The
  menus now name every subcommand and nothing but; because five more names and their argument
  spellings do not fit on a line a notification can show, the menus name the subcommands and
  `<command> help` holds the arguments, which the menus say. `/triggers` had no help behind its
  usage line — `/triggers help` printed the line itself — so it now has a real one (`TRIGGERS_HELP`,
  the shape `/cron help` and `/inbox help` already had), with the argument spellings that used to be
  crammed into the menu and the ones that were never written down anywhere: `hooks`, `panel`,
  `set --host`, `audit --all`, `enable|disable --all-projects`.
- **A test holds all three lists to the dispatcher.** `test/command-names.test.ts` reads the `case`
  labels out of each `switch (sub)` in `src/pi-loops.ts` and asserts that every non-alias subcommand
  is named in the menu, spelled in the help text and offered in the completions — with the aliases
  (`ls`, `status`, `resume`, `pause`, `rm`, `delete`, the bare command) declared once as deliberate
  omissions. Adding a `case` now fails the suite until every list that claims to describe the
  command is updated. The three lists had drifted because nothing had ever compared them.

## [0.17.2] - 2026-09-12

### Fixed
- **`cron_remove` told the agent that removal destroys notes it keeps.** Its tool description ended
  "Removal also deletes the job's saved notes and transcripts", and the tool calls `store.remove`
  with no `purge`, which deletes neither. That string is what the agent repeats to you in the
  sentence before it asks you to confirm, so it frightened anyone who wanted their loop's
  accumulated notes and misled anyone who wanted them gone — the state file and the whole run
  transcript directory were still on disk under an id nothing schedules any more. The description
  now says what removal actually costs and names `/cron gc --purge`, and the tool's own answer says
  it too, with the state path in `details` where a tool puts a path. The comment explaining why the
  confirmation gate exists carried the same error and now says what the gate is really about: what
  stops running, not what is destroyed.
- **`/cron add`'s usage line advertised one flag out of thirteen.** It is printed when you get the
  command wrong, which is the moment you most need to know what exists, and it named only
  `--stateful`. It now also names `--verify` — the other flag that decides what kind of job this is
  rather than what it runs with, and the other one `/cron set` cannot change afterwards — and points
  at `/cron help` for the rest. A test holds the line to the parser, so a flag added later forces a
  decision about whether it belongs there.

### Added
- **`npm run check:docs`, because nothing in CI read a README.** That is how 0.17.0 was tagged green
  with an install line that answered 404. The check reads every install command in every tracked
  Markdown file back against `package.json`: the pinned tag must be this version, the repository and
  package name must be the ones declared, and a route may only be advertised if the project offers
  it — `piLoops.publishedToNpm` is the single place that says whether npm is a route yet, so the day
  this is published is a one-line change and the check then stops failing rather than needing a
  rewrite. Only fenced blocks count, so prose about pi's own layout (`docs/cli.md` explaining where
  `pi install npm:` packages land) and the changelog's own history stay free. It fails if it finds no
  install commands at all, because a check over nothing is not a check.

## [0.17.1] - 2026-09-12

### Fixed
- **The install instructions named a package that is not on npm.** 0.17.0 was cut with an npm
  release ready to go and the documents written as though it had happened: both READMEs led their
  install block with `pi install npm:@alphacoder-v0/pi-loops`, the uninstall lines named the npm
  package, and `docs/troubleshooting.md` used it as its example. The publish did not happen, so that
  command answers 404 and the first thing a reader was told to do could not work. GitHub is the
  install route — `pi install git:github.com/alphacoder-v0/pi-loops@<tag>`, a local checkout, or
  `pi -e` for one run — and the documents say only that. The code that reaches an npm layout is
  correct and stays: it is tested, and it is what the scope is reserved for.

## [0.17.0] - 2026-09-12

### Changed
- **The package is named `@alphacoder-v0/pi-loops`.** The unscoped `pi-loops` on npm is someone
  else's package, so this one takes a scope of its own rather than a name that would collide — the
  scope is reserved, deliberately, for the day this is published. That day is not today: nothing is
  on npm, and `pi install git:github.com/alphacoder-v0/pi-loops@<tag>` remains the way in. Only the
  package name moved: the command is still `pi-loops` and the data still lives in
  `~/.pi/agent/loops/`.

### Fixed
- **Nothing with a command line worked from an npm install: `pi-loops` and the headless host both
  died on their first import.** Node strips TypeScript types itself, which is how this package gets
  to have no build step — but it refuses to do it for files under `node_modules`
  (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), and `pi install npm:@alphacoder-v0/pi-loops` puts
  the package exactly there. The extension was fine the whole time (pi loads extensions through
  jiti); it was the launcher, `install-launcher`, `upgrade`, `host status`, `export` and `import`
  that were dead, and the host the last pi hands the clock to that could never start. Both entry
  points now ask the path whether Node can strip it and, when it cannot, load the same sources
  through the jiti that ships inside pi's own install — pi is already a peer dependency, so this
  installs nothing and the "no runtime dependencies" rule holds. When that jiti is missing too, the
  message says which pi was looked for and where, instead of a stack trace naming the wrong problem.
- **`pi-loops upgrade` handed every copy a `git:` spec, whatever it had been installed from.** A
  `pi install` with the other source replaces nothing — it adds a *second* package, both copies
  register `cron_create` and the rest, and pi refuses to load the second one and exits with
  `Tool "cron_create" conflicts with …`. That is exactly the failure both READMEs and
  `docs/troubleshooting.md` warn about, and a copy that came from anywhere but a `git:` tag walked
  into it by doing nothing except upgrading. `upgrade` now reads pi's install layout to see where
  this copy actually came from and offers the matching spec: `npm:@alphacoder-v0/pi-loops@<version>`
  for an npm install (npm knows the release `v0.17.0` as `0.17.0`), `git:<host>/<owner>/<repo>@<tag>`
  for a git one, and for a local checkout no install at all — that copy has a remote, so it is told
  to `git pull` and restart pi. The hint printed for an unknown command follows the same rule, for
  the same reason.

## [0.16.0] - 2026-09-12

### Removed
- **The compatibility paths for this project's older names are gone.** Each existed so a config or
  an archive written against an older name would keep working — but two spellings of one thing make
  the current one look optional, and a reader cannot tell which is which. These are breaking changes,
  removed on purpose:
  - The second archive format `import` accepted. `import` reads `.pisession` archives only; anything
    else is refused as `unsupported archive schema …` rather than half-salvaged, and the summary no
    longer carries a flag for the case where a transcript could not come across.
  - `cwd = "pie"` in `hooks.toml`. The values are `project | loops | home`; `loops` is that same
    directory, and a hook that still says the old name is skipped with that diagnostic rather than
    run somewhere unexpected.
  - The `.pie/` project directory. `hooks.toml` and `mcp.toml` are read from `<project>/.pi/` and
    nowhere else, so a project still carrying the other one needs the file moved.
  - The `PIE_*` hook environment variables and `PIE_ALLOW_PROJECT_HOOKS`. A hook command is handed
    `PI_*` only, and the flag is read from `PI_ALLOW_PROJECT_HOOKS`.
  - The MCP notification fields `pie_dedup_key` and `pie_summary`, and both top-level forms,
    `_pi_dedup_key` included. A custom notification's idempotency key is read from
    `_meta.pi_dedup_key` and its summary from `_meta.pi_summary`; the message a dropped push produces
    names exactly the one field it wanted (`missing _meta.pi_dedup_key`).

### Fixed
- **Scheduling and triggers.**
  - Trigger check transcripts were never pruned: they are written under `triggers-<project>` and the
    prune asked for `triggers/<project>`, a directory that does not exist — so it found nothing to
    delete and silently kept every check ever run. Pruned where they are written now, 40 per project
    as the docs promise — and per project really means per project: the key was the directory's
    basename, so `~/a/web` and `~/b/web` shared one budget of 40 and each project's prune deleted the
    other's evidence. It is `triggers-<project>-<hash of its path>` now.
  - A cron expression that parses and never matches (`0 0 30 2 *`) cost about 300 ms of every
    30-second tick, in every open window: the scan walked five years of minutes to conclude nothing.
    It skips by the day now, on the same vixie-cron rule the match uses, and `/cron add` refuses an
    expression with no next run (`… has no next run`), which `/cron set` has always done. `import`
    refuses one too: an archive is somebody else's file, and it was the one way in that still
    installed a job nothing would ever fire.
  - `/cron run` on a plain job was a second copy of what the timer does, and it had drifted: a
    one-shot was not retired, `lastDueAt` and `lastCompletedAt` were not written, `lastError` was
    never cleared. One function does both now, headless-host guard included — and `/cron run`
    reports what it did rather than only whether the job was busy: a disabled plain job is refused
    (its prompt would land in whichever chat is open now, not the one it was written for), and so is a
    job on the headless host, which has no chat to inject into. Running one used to clear `lastError`,
    which for a job the dead-session sweep parked is the marker `/cron gc` collects it by — leaving a
    job nothing could fire and nothing could collect.
  - `next-runs.<host>.json` listed jobs pinned to other machines — a next run this host will never
    dispatch. It is filtered the way dispatch filters, and so is `cron_list`, which promised a model a
    `next_run` for another machine's job while `/cron` said `[other host: …]` with none.
  - A job created with no session project of its own — the headless host, `--no-session` — needs an
    absolute `cwd`, and says so. A relative one was resolved against the process's own directory,
    which for the host is `$HOME`: a sub-agent's `cron_create {cwd: "code/piz"}` silently pinned the
    job to a real, unrelated project. (Before that it doubled the segment: `cwd: "sub"` ran in
    `<process cwd>/sub/sub`.)
  - One trigger delivery could write its audit rows under two different projects, splitting a trace,
    when the session's directory moved during a check that takes minutes; the project is resolved
    once per delivery. And a check could pair one rule's model with another rule's thinking level —
    a budget the model does not have. Both now come from the first rule that recorded a model.
- **Logs.** A log over 2 MB in a single line was rewritten identical for ever — `slice(-0)` is the
  whole array — so every later write paid a full read and write of it. It carries the guard the run
  log and the inbox carry. One log line is capped at 4000 characters, the bound a hook's output has:
  the text is usually something else's stdout, and an unbounded diagnostic is how a log becomes one
  line in the first place.
- **Locks and paths.**
  - `withFileLock` could spin at 100 % of a core forever on a lock path that exists for `mkdir` and
    not for `stat` — a dangling symlink is how that happens — because the deadline was only checked
    on the branch that could read the lock's age. It times out and says so, like its synchronous
    sibling.
  - A checkout under a path containing a space or a `#` reported version `0.0.0` in every manifest,
    log line and `/pi-loops` output: a file URL's `pathname` is percent-encoded, so no package.json
    was read and the fallback is silent. `fileURLToPath` now.
  - A run with `--cwd ./sub`, in a worktree, or through a symlinked path inside the project this pi
    has open was treated as another project: a spurious "project MCP config … ignored" and a second
    copy of servers this process already runs.
  - `realpathish` (`src/paths.ts`) is the one answer to "what path is this, really". Presence and the
    sub-agent runner had one each, and they agreed only about paths that exist — which a job's cwd
    often does not yet, so the two could call one pair of directories the same project and two.
- **The headless host.**
  - `PI_LOOPS_HOST_THINKING` is validated instead of cast into every model call: an unknown level is
    dropped with a line naming the ones that exist, rather than being first heard about from a
    provider refusing it. Every other way in is checked the same way, against the same list
    (`src/thinking.ts`): `/cron add --thinking`, `/cron set --thinking` and `/triggers set --thinking`
    refuse a level that does not exist — `--thinking hgih` was stored as typed and only surfaced hours
    later, as a failed run.
  - The host re-resolves its default model every minute, so a credential or provider added after the
    hand-off reaches a process that can live for days. It was resolved once, at startup.
  - An error introduced by editing `config.toml` while the host is up reaches its log. The host
    re-reads the file every minute and reported nothing, so the setting fell back to its default for
    the rest of a process that can live for days. Each new error is logged once.
  - `host status` reads each store once for the whole snapshot. `jobs.json` was read four times, so a
    tick landing in between could have `enabled` counted against one version of the file and `total`
    against another — a status line contradicting itself.
- **The browser front end.**
  - **Ctrl-C in the terminal that started the session now ends it the way `/quit` does, hand-off
    included.** pi handles SIGTERM and SIGHUP and has no handler for SIGINT, and a terminal's Ctrl-C
    goes to every process in the foreground group — so pi died of that SIGINT instantly, before the
    front end could ask it to quit: no headless host, no line saying so, automation simply off, by the
    most ordinary way there is to stop a program. pi is started in a process group of its own now, so
    the only signal it gets is the SIGTERM the front end sends it, and the front end waits (up to 15
    seconds) for pi to finish quitting — which is what puts "handed the clock to a background host" in
    front of the person who pressed the key.
  - **And that line now actually reaches the terminal.** pi-loops announces the hand-off through
    `ctx.ui.notify`, and `ctx.hasUI` is true in rpc mode — pi binds a real UI context there whose
    `notify` is an event on stdout — so the note was addressed to the page, and the page's server is
    the process on its way out. pi did hand the clock over, `host status` showed the host, and the
    terminal said `pi exited (143)` and nothing else: automation running somewhere the person who
    stopped the session was never told about. A notification arriving while pi quits is relayed to the
    terminal, and when none does (rpc mode does not flush stdout on SIGTERM) the loops directory is
    read the way `pi-loops host status` reads it: `automation handed to a background host (pid N);
    pi-loops host status | stop`, or `no background host started; automation is not running — see
    <loops dir>/host.log`, or `[host] auto = false: automation stops with this pi` — and nothing at
    all when there was no loop or rule for a host to keep running.
  - A slash command that takes no argument runs on one Enter. Typing `/inbox` and pressing Enter
    accepted the completion it was already equal to, added a space, and sent nothing; a second Enter
    was needed, where a terminal runs it on the first. Enter now sends when there is nothing left to
    complete, and still completes a prefix that is genuinely shorter. Tab only ever inserts.
  - The model picker shows the model in use even when pi's catalog does not have it. pi lists only
    providers you have credentials for, and a session can be running on one you do not —
    `--model deepseek` resolving to a gateway that will not authenticate — so nothing matched and
    the picker was blank beside a panel naming the model, which reads as "no model". It is listed
    under its own provider, marked as not in the catalog.
  - **Going back to a session puts it back on the model it was last using.** A `--model` on the launch
    command line — yours, or the one the launcher adds from the model you last chose — lasts as long
    as the process, not the session: pi re-resolves it every time the session inside the process is
    replaced. So resuming a conversation had with one model landed it on a different one, which is
    what a fresh `pi --resume` would never do. A model whose credentials have since gone is reported
    in the terminal rather than forced.
  - A clear or a resume logged `session start:` twice, three milliseconds apart — and ran the whole
    start twice: two MCP source starts, two hook loads, two attempts to take the clock back from the
    headless host. pi rebinds the extensions to a replaced session twice in rpc mode and re-emits the
    session's start event on each bind; a start is now a start until its shutdown, which pi emits
    once.
  - `/rpc` is the escape hatch for what has no route, and it now refuses the commands that do have
    one. Posting `switch_session` through it skipped the mid-turn refusal, the same-session check, the
    "one of this project's sessions" allowlist, and the epoch, backlog and pending-dialog reset a swap
    owes every attached browser. `cycle_model` and `cycle_thinking_level` are refused for the same
    reason (`/model` and `/thinking` refresh the catalog and remember the choice), and `new_session`
    and `clone` outright: both replace the session every browser is watching, with no route to do any
    of that resetting and nothing on the page to notice it. The routes that only read — `/state`,
    `/history`, `/stats` — answer GET and nothing else.
  - pi's dying words are redacted and *then* cut to their last 4000 characters before they are
    broadcast. A provider that refuses to authenticate prints the key it was refused with, so the one
    event whose whole purpose is to explain a failure was the one that could carry a credential — and
    cutting first meant a key straddling the boundary lost the prefix its pattern starts at, so
    nothing matched and the rest of it went out.
  - Everything the panel draws from disk or from pi goes through `plain()` as well as escaping — a
    job's name, schedule and error, a rule's condition and action, an MCP server's name, state and
    last error, a dialog's title, the goal and meta lines, a detail list. Escaping does nothing about
    a bidi override, which makes one line read as another.
  - A pairing guess spends one of twenty tries, so a browser that is already signed in is recognised
    as signed in first: reloading a bookmark that still carried an old `?pair=` burned a try the phone
    across the room needed, and spent the one-shot launcher key the same way.
  - Undo goes through `resync`, the one path that empties the feed. Its own copy left the sequence
    number and the epoch pointing at a transcript it had just replaced, dropped whatever arrived while
    it was reading, and never showed the empty state — so undoing the only message in a session left
    one grey sentence on a blank screen.
  - Unanswered dialogs are bounded at 50 and only one is on the screen at a time; an abandoned one was
    offered again to every browser that attached, every eight seconds, for as long as the process lived.
  - A failed request always yields a value: `api()` catches, so the fire-and-forget callers read
    `success` and `error` whether the request failed at the server or never left the browser.
  - The panel counts jobs and rules apart, each line naming the command that lists them (`/cron all`,
    `/triggers rules --all`). They were added together, and one number covering both agreed with
    neither command — in a line whose whole job is to send someone to the command.
  - `/CLEAR` from a stale tab is recognised as the command the page implements and answered with
    "reload", instead of being told it is not a command at all.
  - An image the page cannot render is refused, with the same visible notice the ten-image cap uses,
    rather than relabelled: a pasted SVG or TIFF went out as `image/png` — bytes claiming to be
    something they are not — and the only sign of it was a broken thumbnail. PNG, JPEG, GIF, WebP and
    AVIF, the same five however the image arrived.
  - Three caps say what they cut, through one helper: a tool result, an extension's message and pi's
    stderr reported it three different ways, and one not at all — a result that stopped at 8000
    characters looked like a result that ended there.
  - `--port` is refused out loud when it is not a number from 0 to 65535, and when it has no value at
    all; `--port 41773x` and a bare `--port` both served 4173 instead, so the address in the terminal
    was not the one asked for. `--allow-host` is listed in
    `--help`: a flag that relaxes a security check and is not documented cannot be audited.
- The project this session is open in is trusted for unattended runs, and so is what is inside it —
  never what is outside it. The test was symmetric, and blocked only `/` and `$HOME`, so an *ancestor*
  counted as the same project: `cron_create` takes a model-chosen `cwd` with no confirmation, and
  `cwd: ".."` would have had the parent directory's `.pi/extensions` and `.pi/mcp.toml` loaded in a
  run nobody was watching. Scoping a list is a separate question and still answers symmetrically:
  showing a job is not running one.
- `/session-share`'s header count and the count in the confirmation you approve are the same number —
  the rendered one. They differed exactly when the transcript held a message of a shape the renderer
  skips.
- `/triggers status` counted this process's two local sources as connected on a pi that is on
  standby, in the same breath as the enumeration below it calling them `standby`.

### Changed
- **The scheduler says which of its diagnostics are routine.** `log` takes a level, and only the
  scheduler knows whether taking the timer over is bookkeeping or a job being disabled is a problem.
  The extension was recovering that with a regex over the wording of the lines themselves, so
  rewording one silently changed how loudly it was reported. No level means `warning`: a line that
  does not say it is routine is not.
- `onInject` hands over the run id it minted, rather than leaving the caller to read it back out of
  the `[Trigger …]` prefix it had just formatted.
- Five things that existed twice now exist once: `backoffWaitMs` (`src/schedule.ts`), shared by loop
  runs and trigger checks because docs/triggers.md promises they are the same numbers; `hostFileTag`,
  the hostname as one filename component; `rotateInPlace`, so the headless host's log follows the
  same "halve it at 2 MB" rule as every other log instead of carrying its own copy; `jobTextOf`,
  which knows the two prompt literals the transcript view was matching on its own; and `realpathish`.
- Two decisions moved out of the extension entry file, which nothing can import and nothing can test:
  which loops count as failing and the badge line that says so (`src/job-health.ts`), and what change
  deserves a permanent snapshot entry in the session (`src/snapshot.ts`). Both have tests now.
- `envFlag` reads the current name and nothing else: `1` or `true`, either case, anything else off.

### Documented
- **The sentences that stopped mid-thought are whole.** `docs/mcp.md` opened with one that ended at
  "that is"; `docs/loops.md` had four (the prompt-shape sentence, the sub-agent ownership one, a
  budget paragraph still comparing this project with another, and `/cron gc` explained twice); and
  `docs/triggers.md` two (the cycle-suppression bound and the shape a promotion is inserted in).
- **The values that were wrong.** Check transcripts live in `sessions/triggers-<project>/`, one
  directory per project, 40 kept each. An MCP server is reconnected up to 20 times and then left to
  the next pi (the Chinese README said the retry was unlimited). A trigger check draws on
  `[cron] max_concurrent_runs`, shared with loop runs, not a cap of its own. An archive is
  `pi-session-<first 16 characters of the id>.pisession`. There are two pipelines and a goal
  evaluator sharing one sub-agent pool, not three or four. `daily` means 09:00 local and `@daily`
  means midnight — in `docs/loops.md` and in the skill, which is what writes the job. A job whose
  checkout is gone is marked at once and disabled half an hour later, because a mount can be late at
  boot. The inbox drops its oldest already-triaged entries past 1 MB and never anything still new.
  The prompt quoted in the Chinese README is the one the code composes. `/goal`'s statuses include
  `cleared`. The panel always draws `Hooks` and `Runtime` while its other sections hide when empty.
  And both READMEs list `pi-loops sessions` and `pi-loops inspect`, which they did not mention.
  `/cron run` does not leave a schedule untouched, and no longer claims to: a `once` job is fired and
  removed, an `every` job's interval restarts from now, a `cron` job's next run is unchanged, and a
  disabled plain job is refused. One dynamic check evaluates every rule of a project, so it runs under
  one model — the first rule that recorded one, paired with that rule's thinking level — rather than
  each rule under its own, which `docs/triggers.md` had implied. And the Chinese README's `reconnect`
  sample says which number is the example (10) and which is the default (20).
- **What had drifted into the wrong section moved back.** `docs/loops.md` gains a section for
  stopping, removing and jobs that keep failing, holding the three paragraphs that had settled into
  the budget and timeout sections. `docs/hooks.md`'s host trust requirement is its own bullet rather
  than a tail on the one about draining. `docs/mcp.md`'s repeated-`[[server]]` rule is no longer
  inside the paragraph about which process evaluates a push. `README.zh-CN.md`'s `/goal` lines sit
  with `/goal` instead of in the middle of `/cron`'s. `examples/README.md` drops a note announcing a
  file move that happened releases ago.
- **`docs/web-ui-parity.md` describes the boundary the code actually keeps.** A preview is anchored
  in the session's directory *and* in `$HOME`, for the types one only looks at, which is where an
  agent leaves something it made for a person; and "image bytes never appear in any event" was never
  true — a message's own image blocks travel with it and the page renders them, and what needed
  redacting was the stderr tail. New lines for `--allow-host`, `--port`, `/rpc` keeping every route's
  guards, the read-only routes, the order the pairing check runs in, the bounded dialog list, the
  three caps and the empty state after an undo, each naming the test that holds it.
- `docs/troubleshooting.md`: a second front end on `--port <n>` does not sign the browser out. The
  token is the one file both read, and a cookie is not scoped to a port — `localhost:4173` and
  `localhost:4180` are one site to a browser, which is the fact the `Sec-Fetch-Site` check is built
  around.
- `AGENTS.md` and `README.zh-CN.md` list `src/job-health.ts`, `src/paths.ts` and `src/snapshot.ts`;
  `docs/configuration.md` documents `--loop` and `--inject`, which `/cron add` has always accepted.
- A doc comment sitting above the wrong declaration, in twenty places across `src/` — the lock's
  synchronous sibling, `parseSchedule`, `computeDue`, `withinProject`, `resolveRuleRef`,
  `createLoopJob`, `mcpToolDefinitions`, `renderHostSnapshot`, `isInsideDir`, the trigger card, the
  tool-call row, the rule for a path written as a code span, and the rest — each moved onto the thing
  it describes, or deleted where what it described has since grown a better one of its own. A comment
  attached to the wrong function is worse than none: it is read as true.

## [0.15.0] - 2026-09-12

### Changed
- **The name a server author has to get right is this project's own.** A custom MCP notification
  needs an idempotency key, and that field was documented as `_meta.pie_dedup_key` with
  `pi_dedup_key` mentioned as an alternative — so the one thing a server must spell correctly
  carried a prefix that is not this package's own, and the message a dropped push produced
  (`missing _meta.pie_dedup_key`) taught it to the next person. `pi_dedup_key` and `pi_summary` are the
  documented names now, are read first, and are what that message quotes. `pie_dedup_key`,
  `pie_summary` and the `_pie_`-prefixed top-level forms are still read, with a test pinning it, so
  a server already sending them keeps being understood.
- **An on/off environment variable is read the same way everywhere.** `PI_ALLOW_PROJECT_HOOKS` was
  accepted as `1` or `true` by the hook loader and only as `1` by the `config.toml` reader — the kind
  of difference that costs somebody an evening. `envFlag()` in `src/config.ts` is the single reader
  now (`1` or `true`, either case; `PI_` first, the older `PIE_` prefix after it), and
  `PI_LOOPS_DEBUG` and `PI_LOOPS_HOST` go through it too, so `=true` works for them as well. The
  current name wins when both are set, so `PI_ALLOW_PROJECT_HOOKS=0` can turn off what a shell
  profile switched on years ago under the older name — a switch you cannot reach is worse than one
  you have to spell correctly — and anything that is not `1` or `true` is off, so a typo fails
  closed.
- **The `.piesession` importer is named after the format it identifies.** `PIESESSION_SCHEMA` and
  `importPiesessionArchive`, and errors that say *the archive's* cron sidecar. The file is the thing
  a person handed over; `ARCHIVE_SCHEMA` beside `PIESESSION_SCHEMA` reads as two formats, which is
  what they are.

### Fixed
- **The leader file is `scheduler.<host>.json`, and four places said `scheduler.json`.** Both
  READMEs' storage tables, `src/store.ts`'s layout comment and `src/scheduler.ts`'s header. It
  carries the hostname on purpose — a shared `$HOME` gets one per machine — so the shorter name is
  the one a person greps for and does not find.
- `src/mcp.ts`'s header said tools are not proxied. They have been since tool registration shipped:
  it is the MCP client, notifications **and** tools.
- The doc comment belonging to `loadMcpConfigFiles` sat above `loadProjectMcpConfig`, describing the
  wrong function.
- Comments the previous editing pass over this project's wording left mid-sentence, each now stating
  its own reason: `src/danger.ts`, `src/subagent-guard.ts`,
  `src/share.ts` (which also still called the command `/share`), `src/redact.ts`,
  `src/hooks.ts`'s `run_start` rationale, `src/presence.ts`, `src/sdk-runner.ts`, and three
  sentences of `README.zh-CN.md` — one of which had lost its subject and one of which leaked an
  internal type name. Every comment that cited, by line number, a source file the reader cannot open
  now says what the code is for instead; the citations into pi's own installed build stay, because a
  reader can open those.

### Documented
- **`README.zh-CN.md` is ordered the way somebody reads it.** It opened with three sections of
  architecture before saying how to install anything. The commands and getting-started come first
  now, then usage, then the mechanisms — the English README's path. Its hook fields said
  `cwd = project|pie|home`, missing `loops`, which is the name (`pie` is only its older one); its
  code-structure table was well short of the tree and is now all of it.
- `AGENTS.md`'s layout listed `src/cli.ts` twice, omitted ten modules and pointed at
  `test/register-pi.mjs`, which lives in `src/`. It is the whole of `src/` now, grouped by what each
  part does.
- `docs/configuration.md`'s environment table gains `PI_LOOPS_DEBUG` and `PI_BIN`. `docs/loops.md`
  says `/crontab` and `/loop` are `/cron` under other names, which until now only the Chinese README
  mentioned.
- Hard-coded test counts are gone from `AGENTS.md` and `README.zh-CN.md`. A number that is wrong one
  commit later is worse than no number, and `npm run ci` prints the real one.

## [0.14.4] - 2026-09-11

### Changed
- **Every doc, comment, test name and user-facing string states its own reason.** The reason a rule
  exists is the rule's own reason, and a person reading `/cron`'s help or a comment in the scheduler
  should find it there, in front of them. All of them were rewritten to say it directly, with the
  reasoning kept, and the README ends with a single line of acknowledgement.

### Added
- `cwd = "loops"` in `hooks.toml` names the pi-loops data directory. `cwd = "pie"` resolves to that
  same directory, an older name for it this project still accepts: the option is written in
  people's config files, and a hook that silently starts running somewhere else is worse than an
  odd name.

### Fixed
- A test asserted that "45 minutes from now" is still today, and so failed every night between
  23:15 and midnight. It uses noon today now.

## [0.14.3] - 2026-09-11

### Documented
- **The Chinese README says which clock, in Chinese.** Everything about time went into
  `docs/loops.md` and the skill, both English, while `README.zh-CN.md` — where a Chinese-reading
  user actually learns what `/cron add` does — said `本地时间` in a parenthesis and stopped. It now
  has what the English docs have: the stamp format and why it carries an offset, the two measured
  daylight-saving edges and `every 24h` as the way round them, what `at 2026-09-08` with no time
  does, that `in`/`at` freeze an instant while `every` is an interval, and the cross-machine loop
  note.
- The English README's `/cron add` row points at that section rather than leaving "5-field cron" to
  imply a clock it never names.

## [0.14.2] - 2026-09-11

### Documented
- **Nothing in the package is written in one machine's timezone any more.** The prompt shape in
  `docs/loops.md` showed `current run started 2026-09-09 09:00 +08:00` — the offset of the machine
  the line was written on, sitting where a reader on any other machine would take it for part of the
  template. The prompt is built from the running machine's clock and always was; the doc now says so
  in the same `<…>` placeholder style as the rest of that block, and the `runs.jsonl` example beside
  it names whose offset it is showing.
- **The skill says what the machine's clock means for a job it creates** (`skills/pi-loops`): that
  `0 9 * * *` is nine in the morning where the machine is, that `at 2026-09-08` with no time is
  midnight **UTC** by JavaScript's rule while `at 2026-09-08T18:00` is local, and that a job which
  must run once a day and never twice is safer as `every 24h` — clocks go back one night a year.
  The model creating the job is the one who would otherwise write the date-only form.

## [0.14.1] - 2026-09-11

### Fixed
Both found by following one question: what happens to a loop that runs on a machine in a different
timezone from the one it last ran on? A job with no `host` runs on any machine sharing the `$HOME`,
and `/cron set <ref> --host -` asks for exactly that, so this is a supported arrangement rather than
a hypothetical one.

- **A loop is now told how to write a time.** The notes it is asked for hold watermarks —
  "everything up to here has been seen" — and a watermark is a time the model writes in whatever
  shape it likes. Run N could write "checked up to 20:00" in Shanghai and run N+1 read it in New
  York. The run time in the prompt carries its offset, and the prompt now asks for the same of
  anything written back. It goes in pi-loops' own line, leaving the protocol block verbatim.
  Notes written before this version do not have it: a loop that crosses timezones and keeps a
  watermark is worth one look at `/cron state <id>`.
- **`next-runs.json` is per host**, like the leader record beside it and for the same reason.
  Leadership is per host, and a cron expression is matched against local time, so two machines
  sharing a `$HOME` were both writing that one file with answers computed in different timezones —
  each overwriting the other, the panel showing whichever wrote last. `next-runs.<host>.json` now.

## [0.14.0] - 2026-09-11

### Changed
- **One clock, and it says which one it is.** Cron expressions were always matched against this
  machine's local time — `0 9 * * *` is nine in the morning where the machine is — but the files
  were written in UTC and `/inbox` printed UTC while `/cron` printed local, neither saying so. Eight
  hours apart, in the same session, with nothing on either to tell them apart.

  Every timestamp pi-loops writes is now this machine's time carrying its offset:
  `2026-09-11T20:37:59.405+08:00`. That is the same instant `12:37:59.405Z` names, and anything that
  parsed one parses the other — earlier versions' files — so nothing needs migrating.
  What changes is that opening `runs.jsonl` shows the hour you were at your desk, and it agrees with
  the `next` on the `/cron` line that sent you there. `/cron` and `/inbox` name the offset in their
  header; a timestamp that travels away from the screen explaining it — into a sub-agent's prompt,
  into a tool result a model reads — carries its own.

  Two exceptions, neither a time anybody reads: the name of a session file, which cannot hold the
  `+` and `:` an offset brings, and pi's own session header, whose format is pi's to decide. A lint
  rule (`utc-stamp`) keeps the rest from drifting back, and takes the reason for an exception from
  the comment above it.

### Fixed
- **`/inbox` timestamps were UTC wearing the shape of a local time.** They were the stored ISO
  string with the `Z` sliced off. Local now, like everything else.
- **The sub-agent prompt said a time without saying which clock.** `docs/loops.md` described it as
  UTC; it was local, unmarked, and a model was being asked to reason about how long ago the last run
  was. It carries its offset now, and the doc says what it actually says.
- **The `/triggers` status line found the last run by sorting timestamps as text.** Correct only
  while every one of them ended in `Z`; by instant now.

### Documented
- **Daylight saving, measured rather than assumed** (`docs/loops.md`). A job at `0 2 * * *` does not
  run on the day the clocks go forward — 02:00 does not exist — and a job at `0 1 * * *` runs twice
  on the day they go back. Vixie cron special-cases both and pi-loops does not; `every 24h` is
  immune, because it counts elapsed time and never consults a calendar.
- **What `at` does with the text you give it**: `at 2026-09-08T18:00` is local, `…T18:00Z` is UTC,
  and `at 2026-09-08` — a date with no time — is midnight **UTC**, which is JavaScript's rule rather
  than ours and the one that surprises people.

## [0.13.6] - 2026-09-11

### Added
- **The panel says when a cron-expression job runs next.** It worked this out itself and understood
  only `every <interval>`, so a job on `0 9 * * *` — the first example in the README — showed no
  next run at all. Writing a second cron parser into a page that has no dependencies was the wrong
  fix, and so was the snapshot: that goes into the session file for good, rate-limited and
  deduplicated on purpose, and a next run changes every time a job fires. The process that owns the
  clock has the evaluator, so it writes the answers to `next-runs.json` beside the store — only when
  one of them changes, which for a nightly job is once a day — and the page reads them like every
  other file pi-loops keeps.

  A time that has already passed is shown as no next run rather than as a past one; a job that is
  disabled or belongs to another machine is not promised one, which is the rule `/cron` follows; and
  a next run that is not today says which day it is, because "15:13" for next January is not a
  shorter way of saying it.

### Fixed
- **A job's name is no longer clipped.** It is what `/cron set <name> --host here` takes, so the one
  thing in that card you might need to copy was the one thing abbreviated to an ellipsis — while the
  schedule beside it wrapped onto two lines. The name wraps now and the schedule stays in one piece.

## [0.13.5] - 2026-09-11

### Fixed
- **The panel's "other host" line now gives a command you can run.** It said `/cron set <n> --host
  here`, copied from the terminal, where `n` is a position in a numbered list — which the panel does
  not have. Telling somebody to use one was telling them to go and find a terminal to count in. It
  names the job now: `/cron set <name-or-id> --host here`.

## [0.13.4] - 2026-09-11

### Fixed
Reported as "my cron job disappeared after I rebooted the machine". Three separate reasons a job
can be there and not be seen, and one reason it can stop running by itself.

- **A directory that has not been mounted yet is waited for, not treated as a deleted project.** A
  stateful job whose `cwd` was missing at the moment it came due was disabled on the spot — and a
  network mount, an external disk or an encrypted volume comes up *after* the first pi does at boot,
  so a nightly job died silently for being twenty seconds early and stayed dead once the mount
  appeared. The slot is owed rather than consumed, the job says `waiting: cwd … is not there yet`,
  and it is disabled only once the directory has been missing for half an hour.
- **The browser panel stops hiding jobs.** It dropped every job stamped with another hostname —
  and a hostname changes on its own: a rebuilt container, a machine renamed by DHCP, a restored
  backup. What you got was a job sitting enabled in `jobs.json`, never running, invisible in the one
  place you would look. It is listed and marked now, as `/cron` has always listed it.
- **And stops dropping other projects silently.** The store is machine-wide and the panel's list is
  not; it now says `+ N in other projects — /cron all`, which the terminal has always said. Without
  that line a job made in another directory is indistinguishable from a job that is gone.
- **The panel and `/cron` now agree about what "this project" is.** The panel compared strings while
  the extension resolved symlinks (`withinProject`), so a project reached through a link — a
  worktree, a `~/code` pointing at a mounted disk — was the same project to `/cron` and a different
  one to the page. `$HOME` is too broad to be a project in both places now, rather than only in one.

### Known gap
- The panel still shows no next run for a job on a cron expression (`0 9 * * *`); it understands
  only `every <interval>` and `once`. See `docs/web-ui-parity.md` — the fix is for the snapshot
  pi-loops already writes to carry the next run, not for a second cron parser to live in the page.

## [0.13.3] - 2026-09-11

### Added
- **Starting over, without going back to a terminal.** The context is finished with far more often
  than the window is, and every way of saying so — a new session, an earlier one — meant Ctrl-C in
  the terminal that launched the page and typing `pi-loops` again. On a phone it meant nothing at
  all. `clear` and `resume` are now buttons beside `compact`, and `/clear`, `/new` and `/resume`
  typed in the composer do the same thing: the habit comes from a terminal and the muscle memory
  arrives with it.

  Both are pi's `switch_session`, which replaces the session inside the process that is already
  running — same model, same MCP connections, same extensions, rebuilt against the new session.
  That is the path pi takes for `/new` and `/resume` in the terminal, and the one pi-loops has
  handled since it was written: the scheduler stops and starts with the session rather than being
  handed to the headless host, and a run the swap aborts gives its slot back and re-fires on the
  next tick. Nothing is deleted by either — the session being left is a file on disk that `resume`
  lists, labelled by what was said in it rather than by a filename.

  Refused while a turn is running, by the server rather than only by the page: the swap aborts the
  turn, and losing a reply you are waiting for is not something to find out afterwards. Refused,
  too, for the session already open — pi answers a switch to the file it is writing by starting an
  empty session pointed at that file, which is two sessions with one file between them.

### Changed
- **Compaction says what it did, and can be told what to keep.** The button reported "context
  compacted" and nothing else, for an operation that costs a model call and throws most of the
  conversation away; pi hands back what the context was and what it became, and that is now on the
  screen with what the summary cost. `/compact keep the API shapes` steers it, the way
  `/compact <instructions>` does in the terminal — the browser had no way to say it at all.

### Fixed
- **A slash command with an argument can be typed again.** Every keystroke asks for completions, and
  the answer to `/compact` arrived *after* the space that closed the list — and put it back. Enter
  then accepted the completion instead of sending the line, so `/compact keep the tests`,
  `/cron add …` and `/goal …` were reachable with a mouse and not by typing. Closing the list now
  counts as newer, so an answer in flight is discarded.
- **An automatic compaction that failed no longer reports success.** `compaction_end` was answered
  with "context compacted" whether it had worked, been aborted, or failed — and said it a second
  time over the top of a manual compaction that had just reported the opposite. The line now says
  what happened, and only for the compaction nobody asked for; the one you asked for is reported by
  the call that asked.

Three more, found the same way — by walking the page as a person would, after the feature above was
already written, reviewed and green:

- **A cron job made in a session started from the browser is no longer parked as an orphan.** pi
  names the sessions it starts after their id — `<timestamp>_<id>.jsonl` — and `sessionExists` read
  that name. A session started from the page is created by asking pi to switch to a path that does
  not exist yet, and the id pi mints for it cannot be known in time to put in the name, so ten
  minutes later the scheduler disabled every inject-and-run job belonging to it as "session no
  longer exists" — and `/cron gc` deletes what it parks. The header decides now, which is what
  `listSessions` always did.
- **That scan cannot be stopped by a fifo.** Reading headers means opening files, and `openSync` on
  a fifo with no writer never returns — on the leader's tick, for ever. Regular files only, the
  same rule the session picker applies.
- **A session name cannot reorder the line it is drawn on.** Terminal escapes were already stripped
  from anything shown; the invisible bidi overrides and isolates were not, so a session named
  `delete\u202e evil red` drew as "deleteder live" — a different conversation from the one that would
  open, in the control that decides which one opens. They are stripped everywhere `plain()` is
  used, which is everywhere text from somewhere else is shown. The marks ordinary
  mixed-direction text uses (U+200E, U+200F) are left alone.

## [0.13.2] - 2026-09-10

### Fixed
- **A path in backticks is a path.** Writing one as `` `~/Downloads/report.html` `` is how a model
  says where it put something, and the renderer was deliberately leaving code spans alone — a rule
  that fired on exactly the case it was meant to serve. A span that is *only* a path is now a link
  (still looking like a path), and one that is only a picture is the picture. A span with anything
  else in it, and anything inside a fenced block, is still a literal string.

## [0.13.1] - 2026-09-10

### Changed
- **An extension speaking in the middle of a stretch of work stays inside it.** A line like
  `karpathy | write x.html | 166 lines` is something a tool just did, but it arrived as a message —
  so it took a row of its own *and* ended the stretch, turning one block into three rows: six steps,
  the note, thirty-five steps. It goes in the block now, and the block stays one row. A message that
  arrives between turns is still a message.

### Note
The steps blocks are collapsed by default — verified with a browser whose storage had been cleared:
the preference reads `closed`, the button says `▸ steps`, and a new block comes up shut. If yours
are open, the header button was pressed at some point; it remembers, and pressing it again puts
them back.

## [0.13.0] - 2026-09-10

### Changed
- **A whole stretch of work is one row.** Thinking and tool calls arrive interleaved — think, read,
  think, run, think — and each one took a row of the conversation, so a long agentic turn was thirty
  rows of plumbing around three sentences of answer. They collect into one block now: while it is
  happening the line says what is happening, and when the answer arrives it closes into
  `6 steps · thinking, read, bash`.
- **One button opens or closes every one of them**, in the header, remembered in that browser.
- **A path written in ordinary prose is something you can open.** "I put it in
  `/home/you/Downloads/report.html`" was a sentence with a dead end in it — only Markdown links were
  turned into previews, and that is not how a model says where it put something. Paths beginning
  `/`, `./` or `~/` and naming a file worth showing become links; image paths become the picture
  itself, in the conversation. Paths inside code spans, ordinary words with slashes, and web
  addresses are left alone.
- **A preview can read your home directory, not only the session's own.** An agent asked to make
  something for a person puts it where a person keeps things, and refusing to show you your own
  `~/Downloads/report.html` because the session started in `~/code` is a rule that serves nobody.
- **A `reload` button**, next to the rest.

### Security
The widening above was reviewed before it shipped, and three things came back:
- **A symlink was a way past the "no dot segments" rule.** Membership was decided after symlinks
  were resolved and the dot rule applied before — so `~/Documents/cfg/creds.json`, where `cfg`
  points into `~/.config`, was served. Both are decided on the resolved path now.
- **Outside the session's own directory, only what one looks at**: pictures, PDFs and pages. A home
  directory holds service-account keys named like ordinary JSON and password exports named like
  ordinary CSV, and the dot heuristic says nothing about either.
- **A preview may not fetch anything**, and scripts run only for the session's own files.
  `~/Downloads` is where a browser puts what the web gave you, and running that under an address
  you trust is not previewing. Both are now in the response's own policy.
- `HOME=/` is not treated as a home directory, which it is in some containers.

## [0.12.4] - 2026-09-10

### Added
- **A page left open across an upgrade says so**, in a bar across the top: which version this window
  is running, which one is installed, and click to reload. A stale tab is indistinguishable from a
  current one otherwise — the panel does show a version, but that is the server's, read live, so
  the one thing on screen that looks like an answer to "how old is this page" answers a different
  question. Three rounds of "no reply appears" were spent on a page that could not have received
  one.

### Note
Refreshing `http://127.0.0.1:4173/` is enough after an upgrade — the token in the URL is only for a
browser that has never been here, and the page is served `no-store`, so a normal reload always
fetches the current one. What is *not* a reload is asking the desktop to open a URL the browser
already has open: it brings that tab forward untouched, which 0.12.3 works around by opening a
distinct address each time.

## [0.12.3] - 2026-09-10

### Fixed
- **Starting the session again handed you back the tab you were already looking at, unchanged.**
  When a server is already on the port, the second launch opens that one's window — at the same
  address, which a browser answers by bringing the existing tab forward *without reloading it*. So
  a page from before an upgrade kept being presented as though it were the new one, which is how
  "no reply appears" survived being fixed twice. The handover opens a distinct address each time,
  and the tab is replaced rather than merely focused.

## [0.12.2] - 2026-09-10

### Fixed
- **A page that stops receiving events now notices by itself.** Everything in the front end reacts
  to events, which is no use at all when the events are what stopped arriving — and they do: a
  server restarted under an open page, a stream the browser dropped while the tab sat in the
  background. The page went on looking alive, drawing what you typed and never showing an answer,
  until somebody thought to reload it. `/state` — which the page polls anyway — now carries the
  same two numbers the stream does, so a page that is behind can see that it is behind and take the
  conversation again. A restart is acted on at once; a stream that has merely gone quiet has to be
  behind on two polls in a row, because one poll can simply overtake an event in flight.
- The reload and the poll no longer call each other: a reload ends by refreshing, and a refresh
  polls.

### Note
This is the fix for "I send a message and no reply appears" after an upgrade. The cause was that
the event stream is numbered per run of the server process, and a page loaded before the upgrade
kept counting against the numbering of the process that had been replaced — skipping everything the
new one sent, for ever, while still polling happily. Reloading fixed it, which is why 0.12.1 said
so; now the page fixes itself.

## [0.12.1] - 2026-09-10

### Fixed
- An event arriving while the conversation was being reloaded was drawn *before* the transcript it
  belongs after, putting the newest message above the conversation. Events that land during a
  reload now wait their turn. (Nothing was lost: the feed is emptied before the wait, not after —
  an earlier note here said otherwise and was wrong.)

### Note
If a tab that was open before an upgrade stops responding, reload it. The server's event numbering
starts fresh with each run of the process, and a page loaded from a version before 0.12.0 has no
way to notice that — it goes on skipping numbers it thinks it has already seen. 0.12.0 and later
detect the restart and reload the conversation by themselves; that fix cannot reach a page that was
already open when it was installed.

## [0.12.0] - 2026-09-10

### Added
- **You can see what the session made.** A reply that says "the chart is in ./out/chart.png" is a
  reply you cannot see the chart in, and a page the model wrote was HTML source in a code block.
  Now: a Markdown image in a reply is an image; a link to a path is something to open — png, jpeg,
  webp, gif, pdf, html, csv, json, txt; an HTML block written into the reply has a **preview**
  button; and an image a tool returned is shown instead of being dropped, which is what happened to
  every screenshot until now.
- **The model and thinking level you chose are remembered**, in `ui.json` beside the loops, and the
  next session starts on them — the terminal window as well as the browser one, since the launcher
  is what applies them. Not when you said which model yourself, and not for `--continue`,
  `--resume` or `--session`, whose session already has the model its conversation was had with.

### Security
Everything a preview serves is anchored inside the session's own directory, restricted to a list of
types worth showing, capped, and sandboxed into an opaque origin — a page the model wrote can be
looked at and cannot act. From the review of that:
- **The token was in the URL of every generated link and preview**, where a page the model wrote
  could read it out of `location.search` and post it anywhere. It is gone: these are same-origin
  requests from this page and the cookie already authenticates them.
- **A request from an opaque origin (`Origin: null`) was treated as same-site.** Nothing on this
  server produced such a document before; the previews do. It is refused now, which is what keeps a
  sandboxed page out of `/rpc` on a browser that sends no `Sec-Fetch-Site`.
- **A path with a dot segment is refused.** A session started in a home directory has
  `.claude/.credentials.json` and `.env` inside it, and `.json` is a type worth showing. Nothing
  anybody wants to *look at* begins with a dot.
- The file is opened once and read through that descriptor, rather than resolved three times;
  `referrer-policy: no-referrer` on both routes, since a served page picks its own otherwise; and
  the MIME type of an image block is pinned to an image type rather than repeated from the tool
  result.
- **Events are numbered per run of the process.** A browser holding number 40 from the process that
  just exited was quietly ignoring the first forty events of the one that replaced it — every
  number looked like one it had already seen. A restart is not a gap, it is a different sequence.
- The notice that says the conversation was reloaded is written after the reload rather than
  before, where it was the first thing the reload removed.

## [0.11.0] - 2026-09-10

### Changed
- **A run of tool calls is one row of the conversation, not one each.** A turn that reads four
  files and runs two commands spent six rows saying so, and the conversation is the thing you are
  reading. Consecutive calls collect into a single line: while they run it says what is running, and
  afterwards it says what ran — `3 tools · read, bash`. Everything is still there, one click in.
  Closed, it is a line of text rather than a box drawn around one line.
- **Thinking says enough about itself to be worth a click.** It was already closed by default and
  has always opened on click; what it lacked was any reason to. The line now carries the first of
  what it says.
- **The model picker is grouped by provider and describes the models**: their own names, how much
  context, and whether they take images — with the ones you have chosen recently at the top of the
  list, remembered in that browser. Thirty-three lines of `provider/id` is a list, not a picker.
  (pi only offers models from providers you have configured, so nothing in there is unusable.)
- **The thinking picker offers the levels this model actually has.** pi maps them per model and the
  map has holes in it; a level a model does not implement did nothing at all.
- **Attaching or pasting an image into a model that cannot see one is refused, with the reason.**
  pi says which models take images and the button was guessing.

## [0.10.0] - 2026-09-10

A third pass against the reference UI. Two of these are things it does that this did not; two are
its lesson applied rather than copied; two are its problems avoided.

### Added
- **A way back to the newest message.** Reading back through a long conversation, an update never
  yanks the page — and until now it never announced itself either, so a reply could arrive with
  nothing on screen to say so. There is a pill above the composer while there is something below
  the fold.
- **Every block says when it happened**, on hover. A long session had no answer to "when was
  that".
- **A gap in the event stream reloads the conversation.** The reference UI streams a whole snapshot
  and re-renders, which is always consistent and costs it a selection, an open tool panel, and a
  mechanism to put both back. This keeps appending — and takes the consistency by noticing when a
  number is missing (a reconnect, a tab the browser suspended) and taking the transcript again
  rather than carrying on with a hole in it.
- **Ten images per message**, and it says so rather than silently building an enormous request.
- **Clicking away from a dialog closes it.** A native `<dialog>` does not do that on its own.

### Fixed
- **A tap on "send" could land on nothing while the keyboard was up.** Tapping a button beside the
  box blurs the box, which dismisses the soft keyboard, which relayouts the page before the click
  is dispatched. The button appears dead. This is invisible in a desktop browser, which has no
  soft keyboard — it came from reading how the reference UI solves it.

## [0.9.2] - 2026-09-10

A second pass through the front end in a real browser, this time clicking everything: completion,
prompt history, model and effort, queueing and stopping, approvals, the panel's counts and its run
buttons, search, undo, copy, image attach, the door page, pairing by typing the code, and pi dying
underneath it.

### Fixed
- **`@src/we` listed the whole of `src/`.** Every keystroke asks for completions and the answers do
  not come back in the order they were asked for — the reply to `@src/` arrived after the reply to
  `@src/we` and overwrote it. Only the newest request may draw now.
- The door page — the first screen a new device sees — had no viewport tag and no colour scheme:
  desktop-width text on a phone, and a white page on a device in dark mode.
- `undo` said "it is back in the composer" whether or not anything came back.

### Verified, not changed
Everything else behaved: slash and `@` completion including Tab and Enter, prompt history on the
arrow keys, switching model and thinking level, queueing a turn while one is running and clearing
it, stop leaving unfinished tool calls marked rather than spinning, a confirmation showing what it
is about to do with the focus on cancel, a question from an extension reaching a browser that
arrived *after* it was asked, a metric tile opening the list behind it when clicked on the number,
running a job from the panel, search across abandoned branches, copy, attaching an image and
removing it again, and pi exiting underneath the page saying so instead of going quiet.

The QR was checked the whole way again — encoded here, drawn as SVG, rendered by Chrome,
screenshotted, and decoded back out of the pixels by OpenCV to the exact pairing URL — and so was
the first-run path: cookies cleared, the door page, six digits typed, signed in, and still signed
in after a reload.

## [0.9.1] - 2026-09-10

Everything here was found by opening the page in a real browser and using it — typing, sending,
expanding, tapping — rather than by reading the code. 0.9.0 shipped without that, and this is what
was wrong with it.

### Fixed
- **A reply could freeze as raw Markdown with its tools stuck on "running".** The page replayed the
  transcript and then joined the live stream, and dropped every `message_end` for the first 300ms
  so the backlog would not double what it had just drawn. That guess also dropped the *live* ones
  whenever the backlog held a turn that was still running — which is to say, whenever you opened or
  reloaded the page while pi was answering. Both the tool results and the end-of-message that turns
  a streamed reply into rendered Markdown are `message_end`. Every event is numbered now and the
  transcript hand-off says which number it was taken at, so the skip is exact.
- **Every code block on the page was rendered with wide letter spacing.** The pairing code claimed
  `class="code"`, which is also what a fenced block gets. It is styled by its id now.
- **A tall block was squeezed instead of scrolling the feed.** The feed is a column flexbox with a
  definite height, so its children shrank to fit: an expanded tool call had its last line cut in
  half.
- **The composer on a phone was about 150px wide**, with three buttons beside it and a scrollbar of
  its own. The box takes the width now and the buttons take a row underneath.
- **The drawer could only be dismissed by tapping the 47px strip it did not cover.** It has a scrim
  now — the whole of "somewhere else" closes it, and what it covers is dimmed, which is also how
  you can tell the panel is on top of the conversation rather than beside it.
- The header on a phone gives up the working directory and the program's own name, which are in the
  session panel and on the home-screen icon respectively.

## [0.9.0] - 2026-09-10

### Changed
- **A tool call and what it returned are one block, and it starts closed.** They used to be two,
  both open: a wall of argument JSON followed by however many thousand characters came back. One
  shell command could push the conversation off the screen, and on a phone it did. The summary line
  is the part that matters — which tool, on what — and it says `running` until the result arrives.
- **You are on the right in a bubble; the model is full-width prose; status lines are small, quiet
  and monospace.** Three kinds of thing were being drawn in one voice, and a long session turned
  into a wall. The shape now says who is speaking before a word of it is read.
- **The conversation has a reading width.** It used to run the full width of the window, which on a
  wide monitor is a line nobody can read.
- **Prose is proportional now, and only what came from a terminal is monospace.** Both stacks name
  CJK faces: the mono one so a box drawn with line characters keeps its corners, the proportional
  one so Chinese reads like text rather than a grid.
- **Light and dark are both designed.** Every surface is a named colour instead of a translucent
  grey over whatever the browser happened to paint, and the stored theme is applied before the
  first paint rather than after it — applied late, a dark page renders light and then blinks.
- **An empty session says what it is.** A blank rectangle is the one thing a front end can show
  that says nothing at all, and it is also the first screen a newly paired phone gets.
- **Counts in the side panel are a row of figures**, each one a target big enough for a finger and
  each one opening the list behind it.
- **The header fits on a phone.** Eleven controls do not. The ones you reach for mid-conversation
  stay; the rest move — not copy — into a sheet behind one button.
- Image thumbnails have a visible ✕. "Click to remove" lived in a tooltip, and a finger cannot
  hover.
- The copy button waits for a hover on a mouse and is simply always there on a touch screen.

### Fixed
- **Two calls to the same tool no longer swap results.** They were paired by name, first in first
  out, which is only correct if results come back in call order — two shells started together
  finish when they finish. They are paired by call id now, with the name as a fallback.
- **A result nobody called for used to break every later pairing for that tool.** The orphan block
  was pushed onto the queue it had just failed to match, and everything after it was off by one for
  the life of the tab.
- A tool call that never returns stops saying it is running when the turn ends.
- `undo` clears the feed; it now also clears what was pointing into it, rather than appending later
  output to nodes that are no longer on the page.
- **The find bar could not be hidden.** A rule that sets `display` beats the browser's own `[hidden]`
  rule, so it was open on every page load and the button did nothing visible.
- A metric tile was only clickable on its 8px padding ring: the click almost always lands on the
  number or the label, and the handler was looking for the key on whatever it hit.
- An action tapped in the phone sheet now closes the sheet before it runs. A modal dialog makes the
  rest of the page inert, so `find` had its focus call ignored and no keyboard came up.

## [0.8.3] - 2026-09-10

### Documentation
- The browser front end's own configuration was not written down anywhere: `--port`, `--host`,
  `--allow-host`, `--no-auth`, `--no-open`, `PI_WEB_TOKEN`, and the `web-token` file — including
  what deleting that file does, which is sign every device out.
- Troubleshooting for the things a person actually hits with it: a browser that has not been here
  before, a phone that cannot reach it at all, a QR that scans to nowhere because it was pressed in
  a window on 127.0.0.1, a port already in use, a pairing code that stopped working, and every
  device signed out at once.
- The design note said reaching a session from another device had no equivalent here. It has a
  different one: `tailscale serve` puts the page on your phone with nothing of yours passing
  through a third party, rather than a hosted broker in the middle. What that does not cover — a
  phone on neither network — is now stated as the gap it is.

## [0.8.2] - 2026-09-10

### Fixed
- **A sub-session could load a second copy of pi-loops on macOS**, which pi refuses to start with
  (`Tool "cron_create" conflicts with …`). `isInsideDir` resolved symlinks only for paths that
  already exist, and fell back to the unresolved path otherwise — so a comparison between
  `/private/var/…` and `/var/…` said "outside" for a file that was plainly inside. On macOS that is
  every path under a temporary directory, since `/var` is a link to `/private/var`; anywhere else
  it is any project reached through a symlink. It now resolves the deepest ancestor that does exist
  and re-attaches the rest.
- CI has been failing on macOS since the pipeline was added, on these two tests, and every release
  since 0.4.0 shipped with it red. One was this bug; the other was a test comparing `piPackageDir`
  (which resolves symlinks, because `pi` is a bin symlink) against a path that had not been
  resolved. Running the suite locally on Linux is not the same as running it, and nothing was
  watching the part that said so.

## [0.8.1] - 2026-09-10

### Changed
- **Adding a device is a button, not a curl command.** 0.8.0 shipped the pairing code with `POST
  /pair` as the way to get another one, which is an instruction for an operator, not a product.
  Press **add device** in a browser that is already signed in: it shows a **QR code** to point the
  phone at — nothing typed at all — with the six digits underneath for when a camera is not what
  you want to use.
- The QR encodes the address *this browser reached the server on*, which under `tailscale serve` is
  the tailnet name and works from anywhere on your tailnet. Pressed in a window that is on
  `127.0.0.1`, there is no address that would work from a phone, so it says that and what to do
  about it instead of showing a QR that cannot work.
- The QR encoder is written here — byte mode, error correction M, versions 1 to 6, about 250 lines
  and no dependency. It was checked by *decoding* its output with a real scanner (OpenCV) at every
  payload length it supports, not by comparing against another encoder. Two bugs turned up that way
  and neither would have failed a self-consistent test, because both produced a well-formed
  picture: a Reed-Solomon generator polynomial built in the wrong direction, and the two copies of
  the format bits transposed. The test in the repo freezes a matrix that a decoder read.

### Security
- **The QR is no longer aimed at whichever address the machine happened to list first.** `internal`
  in Node means loopback and nothing else, so the candidate list also held every virtual bridge on
  the machine — docker0, libvirt, VirtualBox — and those addresses belong to something else on the
  phone's network. Named ones are dropped, the rest are ordered tailnet-first, and when more than
  one survives the dialog asks which rather than guessing: a live pairing code sent toward the
  wrong host is a secret handed to a stranger.
- **A pairing code expires after ten minutes**, and closing the dialog retires it. It used to stay
  armed for the life of the process, which was tolerable when one was minted per launch and is not
  now that a button mints them — a QR bundles the address and the code into one thing a camera
  resolves in a single frame, so one left on screen behind whatever you did next is a complete
  sign-in.
- Minting a code no longer resets the guess budget separately from the code itself, and JSON
  responses say `cache-control: no-store` — one of them now carries a code.

### Fixed
- A block comment opened and never closed had swallowed a hundred lines of the page — valid
  JavaScript, accepted by `node --check`, invisible to the linter, and the page still loaded with a
  hole where the encoder used to be. There is a test now that asks the page which of its own
  helpers it can actually see.

## [0.8.0] - 2026-09-09

### Added
- **The browser front end works from a phone.** It binds loopback, which a phone cannot reach, so
  there are now two ways across. `tailscale serve --bg 4173` is the good one: this server stays on
  127.0.0.1 and the tailnet does TLS and identity, so the request arrives looking local and
  carrying the tailnet name as its `Host` — accepted for that reason, and for no other name.
  `pi-loops --host 0.0.0.0` is the other, for a phone on the same wifi; `--no-auth` is refused
  outright in that mode, since it would put an unauthenticated shell on the network.
- **A six-digit pairing code**, printed at startup. The token is 32 hex characters, which is fine
  to click and miserable to type on a screen keyboard; the door page asks for the code instead, and
  that device stays signed in afterwards. One use, and twenty wrong guesses disable it.
- **The page is installable**: a web app manifest and an icon, so it opens from the home screen
  without browser chrome. No service worker — nothing here is worth caching, and a stale copy of a
  front end whose whole job is to be live is worse than no copy at all.
- **Replies are rendered as Markdown**: headings, lists, quotes, rules, tables, inline and fenced
  code, emphasis, and links that have to be http(s) before they are made into links. A model writes
  Markdown whether or not the front end reads it, and a page that shows the source is showing you
  asterisks where a list was meant. Everything is escaped first: a reply is not trusted input, and
  a tool result quoted inside one is whatever a web page said.
- **A count in the side panel leads to the list behind it.** "24 tools" answers the wrong question;
  which twenty-four is the question people have.
- **A theme switch** (system, light, dark) and a side panel that can be collapsed on a wide screen,
  both remembered in that browser and nowhere else.
- **[docs/web-ui-parity.md](docs/web-ui-parity.md)**: what the browser front end owes you, as a
  gate rather than a wish list. A release either keeps every line or moves one to "held" with the
  reason. Each line names the test that enforces it, where one does.
- **A copy button** on messages, tool calls and results, with a fallback for the plain-http case,
  where the clipboard API is unavailable because the context is not secure.

### Fixed
- **Enter no longer sends half a sentence while an input method is open.** Typing Chinese, Japanese
  or Korean means Enter picks a candidate from the IME's own list; the page was treating it as
  "send", posting the unfinished text and clearing the box. It now stands back while a composition
  is in progress, including on the browsers that end the composition first and hand the same Enter
  to the key handler afterwards.
- **The automation panel is reachable on a narrow screen.** It used to be hidden below 900px, which
  is where "what is my loop doing" is the reason to open this at all. It is a drawer now, behind a
  button in the header, and tapping the conversation puts it away.
- Layout for phones: `dvh` instead of `vh`, so a sliding address bar does not push the composer
  below the fold; safe-area padding for a notch; 16px inputs, because anything smaller makes iOS
  Safari zoom the page and never zoom back; finger-sized buttons where the pointer is coarse.
- **A confirmation shows what is about to run apart from the reasoning about it.** Run together as
  one paragraph they read as prose and get waved through. The focus starts on cancel, so a stray
  Enter cannot approve anything.
- `--host=0.0.0.0` is the same flag as `--host 0.0.0.0`. Written with an equals sign it used to
  parse as no `--host` at all, which bound loopback and skipped the refusal that goes with binding
  anywhere else.

### Security
- **`--no-auth` now means loopback, whatever route the request took.** Refusing it at bind time was
  not enough: a loopback-bound server reached through `tailscale serve` — or `tailscale funnel`,
  which is the open internet — arrives as a local socket carrying a tailnet name, and was served.
- The tailnet allowance is narrowed to connections that actually come from a tailnet: the local
  socket `tailscale serve` produces, or the 100.64/10 range Tailscale hands out. A `.ts.net` name
  from anywhere else is a name someone pointed at this machine.
- **The pairing path is behind the same cross-site lock as everything else.** Without it a page on
  any site could point an iframe at the pairing URL twenty times and burn the code your phone was
  waiting for — and, with a small probability each time, be handed the cookie.
- A pairing guess that is not six digits is a wrong guess, not a 500. It used to throw inside the
  constant-time compare, which told a stranger a code was armed and did it without spending one of
  the twenty tries.
- The pairing code is printed only on a terminal, like the token. It stays live until someone
  pairs, so a log file holding it is a log file holding the way in. `POST /pair` mints another for
  a browser that is already signed in.
- The manifest and the icon are behind the cross-site lock too. Served to anyone, an icon that
  loads is a load/no-load bit: a page could sweep ports and addresses and learn exactly where this
  is running.
- **A content security policy on the page.** It holds a token that outlives the process and it now
  turns model output into DOM; the renderer was reviewed and nothing got through it, but
  `connect-src 'self'` means a mistake there tomorrow still cannot send the token anywhere, and
  `frame-ancestors 'none'` means no other page can reach in.
- A Markdown link whose URL contains a code span is left as text: the address would not have been
  the one the link showed.

## [0.7.3] - 2026-09-09

### Added
- **`pi-loops --no-auth`.** No token, no cookie, nothing to carry: the browser UI is open to
  anything on this machine that can reach the port. The one check that stays is that the request
  did not come from another site, which is what keeps a page on `http://localhost:5173` from
  posting into your session. Right on a machine only you use; wrong on a shared host.

### Fixed
- **Every message you sent appeared twice.** The page draws it the moment you press Enter, and pi
  sends the same message back when it lands — which is how a window opened later learns about it.
  Both are right; showing both was not.
- **Terminal escape codes were shown as text.** An extension's startup banner, a coloured diff,
  anything written to the session for a terminal, arrived in the browser as literal `ESC[38;5;240m`
  around every character. They are stripped now — from the accumulated text, so a sequence split
  across two stream deltas goes too.
- **Chinese text broke every box and column.** Nothing in the font stack could draw CJK, so the
  browser reached for a proportional fallback whose characters are not twice the width of an ASCII
  one — and a box drawn by a terminal came apart on the first Chinese character. The stack now
  names monospace CJK faces; where one is installed, the corners line up.

### Changed
- **The browser front end has one address: `http://127.0.0.1:4173/`.** The port was already fixed;
  the token was not — it was made fresh every launch, so the address in your bookmark was stale by
  the next one. It now lives in `<loops dir>/web-token` at mode 0600, and the first visit leaves a
  `SameSite=Strict` cookie, so after that the bare address works and you never see a token again.
  `PI_WEB_TOKEN` still overrides it.
- There is a check at all because anything that reaches this server gets the whole session, and
  that includes a website open in another tab — it cannot read the answers, but nothing would stop
  it sending your agent instructions. `SameSite=Strict` is the browser's promise not to attach the
  cookie to anything another site started, which is what makes "no token in the URL" safe rather
  than merely convenient.
- **Running `pi-loops` while one is already up opens that window instead of failing.** A fixed port
  means colliding with yourself, and starting a session twice is a normal thing to do. The second
  process recognises the first, opens the browser at it, and leaves — taking its own `pi` with it
  rather than orphaning one behind a server that never bound. A port held by something else still
  says so, and `--port <n>` still moves it.
- A browser that has never been here gets a page that says what to do about it, instead of the
  words `bad or missing token`.

### Security
- **A request that another site started is refused, on every route.** `SameSite=Strict` sounds like
  it covers this and does not: a *site* ignores the port, so every page served from
  `http://localhost:5173` — any dev server on this machine, or anything with an XSS in it — is
  handed the cookie by the browser. The request's own account of where it came from
  (`Sec-Fetch-Site`, and `Origin` for browsers that do not send it) is what actually closes it.
- The second launch that finds the port busy no longer sends its token to whatever is listening
  there. It asks an unauthenticated question instead — an instance of this program answers the
  identifying header on its 403 too — because a secret sent to find out who is on the other end has
  already been sent.
- The token file is checked before it is trusted: a regular file, owned by you, and tightened to
  0600 if it came back from a backup at 0644. A symlink or a directory in its place is now an
  error that says so rather than something to write through.
- The token is printed to the terminal only when there is a terminal. It outlives the process now,
  and stdout redirected to a file would be a credential written to a file.

## [0.7.2] - 2026-09-09

### Fixed
- **The browser front end could not show a reply.** `renderRuntime` called a `num()` that was never
  defined, so the first `refresh()` threw, the startup sequence died with it, and no `EventSource`
  was ever created — you could send a message, pi would answer in full, and the page would show
  nothing but your own text, which it had drawn locally before sending. Present since the front end
  shipped, in every release since.
- What let it through: everything about this file was checked by asking its HTTP routes with curl,
  which never executes a line of the page. `node --check` parses and does not run; the linter reads
  `src/*.ts` and would not look inside a template literal either way. `test/web-page.test.ts` now
  runs the page's own script against a DOM stub and asserts that a streamed reply, a tool call, its
  result and a dead pi all reach the screen. Verified it fails without the fix.
- **One malformed job stopped the whole automation panel from redrawing.** The sidebar is built as
  one string and assigned at the end, so `lastError.slice(...)` on a job whose `lastError` was a
  number threw before anything was assigned — every other job's card went with it. Those files are
  written by earlier versions and by hand; the panel now draws what it is given.
- Counts from those files reach the panel through `num()` like every other one. `inboxNew` and the
  two lengths are computed here rather than read from disk, so nothing could be injected through
  them today — but they were the one place the rule was not being followed.

### Security
- `@mention` expansion and path completion are anchored to the session's own directory, which this
  process reads from pi, instead of to a directory the browser sends. The browser only ever echoed
  back what it was told, but a root supplied by the caller is not a boundary — `"/"` would have
  made the containment check pass for every file on the disk. Reaching those routes still requires
  the token, and the token still means the whole session, so this restores a stated invariant
  rather than closing a way in.
- `PI_WEB_TOKEN` is checked at startup. It is substituted into a JavaScript string literal in the
  page, where a quote would have ended the literal early and turned the rest into code.
- The one-shot browser-launch key is now subject to the same "request came from this machine" check
  as every other route, and the page that carries the token is served `cache-control: no-store`.

## [0.7.1] - 2026-09-09

### Fixed
- An unknown subcommand says which one, and which version this is, before the usage list. The
  likeliest reason a subcommand is unknown is that it was added after the copy you are running —
  `pi-loops upgrade` on 0.6.1 being the first example, since an upgrade command can never be in the
  version that predates it — and a usage list with no message is the wrong answer to that: it looks
  like you typed something wrong rather than that you are a version behind.

## [0.7.0] - 2026-09-09

### Added
- `pi-loops upgrade` installs the newest release from the repository this copy came from, and
  `--check` says whether there is one without doing it. `pi update --extensions` deliberately does
  not move you between versions — it reconciles a git package to the ref you pinned — so taking a
  release meant looking up which tag was newest and retyping it, which is work a command should do.
  It reads `repository.url` from the package's own `package.json`, so a fork upgrades from the
  fork; it compares versions numerically, so `v0.10.0` beats `v0.9.0`; and it ignores release
  candidates and branch-shaped tags, which are not things to move someone onto unasked.
- Both READMEs open with the five commands you actually type, before the explanation of any of them.
- `--port 0` takes any free port, and the URL printed is the one actually bound. A fixed default is
  a fight with whatever else is on the machine, and losing it should not need a second guess.

### Fixed
- A port already in use says so (`cannot listen on port 4173: …`) instead of an unhandled error.

## [0.6.1] - 2026-09-09

### Fixed
- The browser front end no longer dies with the pi it started, and says why that pi died. When pi
  refuses to start — two copies of an extension installed, a provider that will not authenticate —
  it exits before answering anything, and the front end wrote to a stdin that was already closed:
  an unhandled EPIPE that took the server down too, leaving a browser tab pointing at nothing and
  the reason visible only in a terminal you may have opened this window to avoid. pi's stderr is
  now kept, bounded, and shown on the page when it exits.
- `/pi-loops install-launcher` does from inside pi what `pi-loops install-launcher` could not do
  from a shell: put the `pi-loops` command on your `PATH`. The command line's own version needs
  itself to already be on the `PATH` it is about to write to, and 0.6.0's install instructions led
  with it anyway — a first step that cannot be the first step. pi is already on your `PATH` and the
  extension is already loaded there, so that is where the circle breaks. It asks before writing.
- Installing pi-loops twice — a checkout you are working on plus `pi install git:` of the published
  one — makes pi refuse to load the second copy and exit, because both register the same tools. The
  install instructions now say to pick one, and troubleshooting covers the message you get and the
  consequence nobody expects: `install-launcher` writes the path of whichever copy ran it, so
  removing that one leaves `pi-loops` pointing at a package that is no longer loaded.
- The install instructions now name the directory a `pi install git:` package actually lives in
  (`~/.pi/agent/git/<host>/<owner>/<repo>`) instead of saying "the package directory" and leaving
  you to find it.

## [0.6.0] - 2026-09-09

### Added — an onboarding path
- Both READMEs now read as five steps rather than a list of facts: confirm a provider actually
  answers before trusting anything unattended, install, put the command on your PATH, start a
  session, write your first loop, and set a spend cap before leaving it running overnight. The old
  version told you how to install and then dropped you into a `/cron add` example, which is the
  right example and the wrong place to meet it.

### Changed — `pi-loops` is how you start a session
- Bare `pi-loops` starts one, choosing the window: the browser front end at a local
  terminal, pi itself over ssh or with no terminal at all, where a browser on this machine would
  help nobody. `--web` and `--tui` say which when the guess is wrong, and anything the command does
  not recognise goes to pi, so `pi-loops --model anthropic/claude-opus-5 -e .` means what it looks
  like — and `pi-loops --continue` opens the session you were just in, which is what people
  actually mean when they say the browser front end "starts a different session". A bare word is never passed on: `pi-loops exprot` is a typo, and starting a session instead
  of saying so would hide it.
- The front end moved from `examples/pi-web.mjs` to `src/web.mjs`. It was never an example — it was
  the product, filed where you would have to know a path inside a checkout to run it. Getting a copy
  of the repository in order to open a browser window is not an invocation anyone should have to
  learn.
- `pi-loops install-launcher` writes a launcher into a directory already on your `PATH`
  (`~/.local/bin` by default). `pi install` puts this package under pi's managed directory rather
  than on `PATH`, which left the command that is supposed to start your sessions reachable only by
  absolute path. It is a two-line `sh` script naming the node and the package it was written with,
  rather than a symlink, so it survives either of them moving for the other's reason.

### Fixed
- The model and thinking pickers in `examples/pi-web.mjs` were unreadable when open. A `<select>`'s
  dropdown is drawn by the platform rather than by the page, so a transparent background left the
  list painted on system white while the options kept the page's text colour — light text on white
  in a dark theme. They now use `Canvas` / `CanvasText`, which follow `color-scheme` in both
  directions, as the dialog and the completion popup in the same file already did.

## [0.5.0] - 2026-09-09

Everything here came out of one audit run from two opposite directions — one walking daily usage
scenarios from the outside, one inventorying mechanisms from the inside — and the eleven issues it
produced. The two passes converged on exactly one finding, which is the one that leads this list.


### Changed — a scheduled run has its own two hook events
- `run_start` and `run_end` join the hook vocabulary, and both the headless host and an interactive
  pi fire them for every scheduled run (#7). Until now the host fired `agent_start` / `agent_end`
  and an interactive pi fired nothing, so the same `hooks.toml`, the same job, and a notification
  that arrived or did not depending on which process happened to hold the clock. Silence that looks
  like success is worse than no notification at all.
  Reusing `agent_*` in both places would have fixed the asymmetry and broken something quieter: a
  rule you wrote about your own turns would have started firing for automation. These are their own
  events because a scheduled run is not a turn: it happens with no conversation at all, or beside
  one.
  The payload says what the run did: `run_job`, `run_id`, and on `run_end` also `run_ok`,
  `run_findings`, `run_error` and `run_cost_usd`, so "tell me when a loop fails" is
  `[ "$PI_RUN_OK" = false ]` rather than a string match on a summary. `run_*` hooks are always
  queued off the run in both processes, whatever `[hooks] mode` says: a webhook that hangs must not
  hold up the clock, and `sync` is about ordering inside a conversation turn.

### Fixed — three of the six gaps the September audit filed
- The headless host fires `hooks.toml` hooks for the runs it makes (#1). A webhook that told you a
  run finished worked while pi was open and went silent the moment the host took the clock, which
  is the window the host exists for. A run is the agent here, so it fires `agent_start` and
  `agent_end` and nothing else; the outcome rides in `message_kind` (`loop_run_ok` /
  `loop_run_failed`), so `$PI_MESSAGE_KIND` alone answers "did last night's loop fail". Each run
  gets its own runner bound to that job's project, and a project's own `hooks.toml` needs pi's
  trust for exactly that directory — `allow_project_hooks` is a statement about projects you open,
  not about a directory a model-chosen `cron_create` pointed at. `docs/hooks.md` now states
  exactly when hooks fire instead of listing exceptions.
- `/cron set --prompt` and `--schedule` change a job in place (#3). Rewording a loop used to mean
  remove-and-re-add, which minted a new id and abandoned `state/<old id>.md` — months of "what I
  have already reported" gone, so the next run reported all of it again. The schedule is validated
  through the same parser `/cron add` uses, the confirmation prints the new next run, and a cron
  change anchors `lastDueAt` to now so moving a daily job to `*/5` does not fire for slots that
  only exist retroactively. One-shot schedules are refused on an existing job: firing one deletes
  the job, which would destroy the notes this feature exists to protect.
- An MCP push refused while the machine is busy is held and retried instead of dropped (#5). A
  periodic check can be dropped safely — the next poll re-examines the world — but a push happened
  once and no server re-sends it, and both took the same path. Pushes now wait in a bounded list
  (32, about the width of the dedup window that defines a push's identity) and are retried oldest
  event first, carrying their original timestamp so the check knows when the thing actually
  happened. Over budget still drops rather than queues: too busy clears in minutes, a daily cap can
  last until midnight, and acting on the morning's deploy event at 23:59 is worse than not acting.
  A rule whose check keeps failing now backs off like a failing job instead of re-billing every
  poll forever.

### Fixed — the rest of the six gaps the September audit filed
- The daily budget stops a run that is already going, not just the next one to start (#4). A run
  admitted at $4.99 of a $5.00 cap could spend any amount, and three admitted together could each
  spend any amount — a limit consulted only at the entrance is a rate limiter, not a budget. The
  check now runs before setup, before the prompt, and after each completed turn, and it counts what
  this process has in flight as well as what the run log already knows: the runs beside this one,
  and the maker a `--verify` checker is reviewing. A stopped run is recorded as aborted rather than
  failed, so the slot is still owed and the job's failure streak is untouched; the reason says
  plainly that the budget stopped it, because "stopped" and "failed" must not be debugged the same
  way.
- A `/goal` continuation is held when you typed something else while the evaluator was running
  (#6). It used to be delivered as a follow-up on *your* new turn, so the goal quietly took over
  the question you had just asked. "The branch moved" deliberately does not mean "the leaf moved":
  run cards and panel snapshots move the leaf all the time, and treating those as your input would
  have stalled every goal on a busy machine. It means a user message arrived after the point the
  goal was judged at, or that point is gone.
- `/inbox` shows which project each finding came from, and defaults to this project with `--all`
  for every project — the scoping `/cron` and `/triggers` already use. With loops running in
  several projects, `/inbox claim 3` used to run a finding about one repository in another
  repository's directory. Note this scopes `/inbox all` (the history) too.
- A job that has been failing repeatedly says so in the status line and at startup, e.g.
  `2 job(s) failing (check-issues ×7)`. The count was already stored; nothing outside the backoff
  logic read it, so forty consecutive failures looked exactly like a healthy job until you typed
  `/cron`.
- `session_compact_failed` reaches the `compaction` hook with a `compaction_failed` field. A
  session that cannot compact is a session about to hit its context limit, which is the case a
  watcher most wants to hear about.
- Hook command stdout is captured into the per-process log, bounded and redacted, instead of being
  discarded — so the usual debugging move of printing something and looking at it works.

### Fixed — one limit, meaning what it says
- `[cron] max_concurrent_runs` bounds sub-agents, not sub-agents per pipeline (#2). Loop runs and
  trigger checks counted separately against the same number, so `= 3` permitted three of each plus
  a goal evaluator: seven. Both now draw from one pool (`src/slots.ts`), and `/triggers running`
  reports it, because a number that can be exceeded should at least be visible when it is.
  The point was never the arithmetic. Two pipelines each answering "am I under the limit" about
  themselves meant every admission rule had to be written twice, and the second copy drifted —
  which is how the deferred-versus-dropped difference between them came about. There is now one
  place that answers "may something start now", and it decides nothing about what a refusal means:
  the scheduler still leaves the tick owed, and the trigger runtime still queues a push and drops a
  periodic check.
  The `/goal` evaluator and `/cron run` take a slot but are never refused one — they are things you
  asked for directly, and a machine quietly declining to evaluate a goal is indistinguishable from
  a goal that was never set. That is also what makes `4 of 3 slots in use` a state you can reach
  and see.

### Fixed — a free delivery paying rent
- An injected summary arrives even when the day is over budget (#9). `inject_summary` puts the
  push's own text into the chat and runs no model call — its audit row has always recorded
  `cost_usd: 0` — and it was being refused by a cap it does not consume. The day the cap trips is
  the day you still want to be told what is arriving. Deliveries that do spend are still refused,
  and a summary that goes through while the cap is tripped says so in the audit and the log, so
  "everything else stopped today, why did this run" has an answer.

### Fixed — the follow-ups the parallel work left behind
- The headless host writes hook stdout to `host.log` (#11). Capturing it was added to the
  interactive extension by one agent while another was giving the host hooks, and neither could see
  the other's file — so the capture landed everywhere except the process where "what did my
  automation do last night" is actually asked.
- `/cron set --name` applies the rule `/cron add` applies (#10). A rename could store a name with a
  space, or a second `ci`, and a name is how a job is referred to — two of them make every later
  `/cron run ci` resolve to whichever the lookup reached first. The rule now lives in one function
  both paths call, so they cannot drift again. Renaming a job to what it is already called is not a
  collision.

### Fixed — a command of ours that pi already owned
- `/share` is now `/session-share`. pi has a built-in `/share` of its own, and an extension command
  that takes a built-in's name is dropped from autocomplete and shadowed at the prompt — so the
  command did nothing in the terminal while working fine everywhere without built-ins, which is
  where it had been verified. The new name matches `/session-export` and `/session-import`, which
  are about the same object. A test now reads pi's built-in list out of the installed build and
  fails if any of our command names collides, because this is not a mistake worth making twice.
  Worth knowing: pi's own `/share` is not the same command. It exports the raw session JSONL and
  offers it to a hosted gateway first, falling back to a private gist, unredacted and with nothing
  shown to you beforehand.

### Changed — a decision you can test
- `/cron set`'s decisions moved out of the command handler into `src/job-edit.ts` (#8). Nothing can
  import the extension's default export, so everything the handler decided was covered by reading:
  which stamp to anchor when a schedule changes, whether the job is now due at once, whether an
  expression that parses will ever match. `applyJobEdit(job, edit, ctx)` returns a patch, the lines
  worth logging, and when the job runs next; the handler is left with arguments, the store and
  printing. Behaviour is unchanged — the point was to be able to prove that.
  It returns a patch rather than a rebuilt job on purpose: `JobStore.update` re-reads under a lock,
  so a tick that started a run in between has already set `running`, and writing back a whole job
  built from a stale copy would erase it. That is now a property with a test rather than a habit.
  Two things nobody had checked are now checked: turning a job into a one-shot is refused (running
  one deletes the job, taking the loop's notes with it — the opposite of why editing in place
  exists), and an empty prompt is refused the way `/cron add` refuses one.
  This is the first seam; `AGENTS.md` now says where a decision goes, so the next one lands in the
  same shape.

## [0.4.0] - 2026-09-09

### Added — a browser front end, and the state one needs
- `examples/pi-web.mjs`: a browser UI for pi in one dependency-free file. It runs `pi --mode rpc`
  and passes that protocol through to a page — the session is a real pi session, and `pi --resume`
  picks it up afterwards. A second front end cannot replace pi's terminal, so
  this is the same shape through the door pi already provides. Streaming feed, history, queue,
  abort, model/thinking, compact, images, `/` and `@` completion, `@file` expansion, search, undo,
  HTML export, cost, and pi-loops' approval dialogs answered in the browser.
- `pi_loops_snapshot`: a session entry carrying what only this process knows — which MCP servers
  connected and what they exposed, the active tools, hooks, whether this pi owns the clock, the
  last check. The TUI panel had it and nothing else could get at it; a front end that is not a
  terminal now reads it structurally instead of parsing text meant for a person. Written when it
  changes (not per tick — it goes into the session file), and `/cron snapshot` forces one.
- `/share` uploads this session's transcript as a GitHub gist through `gh` —
  but redacted first, and it says what it is about to publish before it does: how many messages and
  tool results, how many secrets the redactor masked, whether the gist is public, and where the
  local copy is so you can read it. Secret by default; `--public` needs its own confirmation.
  Rendering the transcript unredacted and shelling straight out to `gh gist create`, which sits
  badly next to a project that redacts everything else it puts on a screen.
- `/triggers run <id>` checks one rule now, without waiting for its poll slot —
  which existed for cron jobs (`/cron run`) but not for rules. It goes through the same path a
  periodic check takes, so dedup, audit, the sub-agent and promotion all behave identically, and
  it is refused for a rule belonging to another project: enabling one from here is one thing,
  starting a sub-agent there from a session that never listed it is another.

### Added — the checks themselves
- CI (`.github/workflows/ci.yml`): typecheck, lint and the test suite, on Linux and macOS, with
  every provider credential cleared. The suite is offline by construction; clearing the keys is
  what makes that a fact rather than an intention. This repository is installed straight from git,
  so a broken main was previously a broken install with nothing standing in the way.
- `npm run ci` runs exactly what CI runs.
- `scripts/lint.mjs`: two rules, no dependency (TypeScript is borrowed through npx, the way
  `typecheck.mjs` already borrowed `tsc`). **floating-promise** — pi installs no
  `unhandledRejection` handler, so a promise nobody awaits ends the whole session on a rejection;
  `void x()` counts, since that is the shape the bug takes here. **silent-catch** — an empty
  `catch {}` with no comment. It found ten floating promises on its first run.

### Fixed
- Ten promises that could have ended a session, found by the new lint rule. Most were safe by
  careful reasoning rather than by construction — `tick()` catches everything but its own error
  path calls back into hooks and logging; `handle()` is documented not to reject. One was a real
  latent bug: `HookRunner.fire` built its payload *outside* the try, so a throw in `payloadFor`
  rejected the shared queue promise, which every caller deliberately does not await.
- The redactor covers the shapes a secret takes in a *file*, not only in a prompt: Stripe-style
  `sk_live_…` keys, PEM private-key blocks, and `name: value` / `"name": "value"` pairs whose name
  mentions a token, secret, password or key. `/share` uploads whole transcripts, so the gap between
  "what a prompt looks like" and "what a config file looks like" started to matter.
- The headless host's control channel now works from a deeply nested `PI_LOOPS_DIR`. A unix socket
  path is capped at 108 bytes, so `<dir>/host.sock` under a long path failed to listen with EINVAL —
  the host ran on with no control channel and `pi-loops host status|abort|stop` reported a healthy
  host as "not answering". A long path falls back to a short one in the temp directory, named by a
  hash of the loops directory — inside a per-user directory this process owns, verified rather than
  assumed, because that socket accepts `abort` and `stop`: a predictable path loose in a shared
  temp directory is one any local account could bind first, and `host stop` would then report
  success against a forged reply while the real host kept running. `askHost` checks the socket is
  ours before believing it, a channel that cannot be opened no longer takes the host down with it,
  and what a snapshot prints is stripped of control characters like everything else that reaches a
  terminal.

## [0.3.0] - 2026-09-09

### Added — the last of the third audit's list
- `/cron disable --all` pauses every job in this project (`--all-projects` for the machine), and
  `/cron enable --all` resumes. Quitting pi is the *on* switch here — the host takes over — so
  "stop everything" needed to be one command rather than one per job.
- `/cron remove` keeps the loop's notes and transcripts; `--purge` deletes them, and `/cron gc`
  reports orphaned state with `--purge` to clear it. Remove-and-re-add is how a schedule or prompt
  gets changed, and that used to throw away months of accumulated state with no warning.
- `PI_LOOPS_DEBUG=1` traces what a sub-agent did — each tool call, provider retries, compactions —
  into the log file.
- `pi-loops sessions [--all]` lists the session ids `export` accepts, and `pi-loops inspect <file>`
  shows what an archive contains without writing anything.

### Added — being able to tell what happened
- Every pi process writes its diagnostics to `logs/pi-<pid>.log` in the loops directory, rotated at
  2 MB with the newest five processes kept. Until now everything except the headless host went to a
  chat notification, which is never written to the session file — `/new` or a crash erased every
  warning the automation had produced, so a loop that failed at 03:00 left nothing to read at 09:00.
  `/cron scheduler` prints the path.
- Diagnostics that matter (a job disabled, a write that failed, a paused budget) are warnings, not
  info. pi replaces an info status line in place, so several in one tick collapsed to the last one.
- The headless host writes the same cron audit rows the interactive extension does, so
  `/triggers audit` is no longer blank for exactly the hours nobody was watching.
- A session says what it starts with: how many loops and rules are active here and when the next
  one is due, printed on every start.
- `/triggers running` shows how long each run has been going and, for loop runs, the transcript
  being written right now — "is it stuck or is it working" no longer waits for the run to end.
- A deduplicated push says so instead of vanishing into an audit row.
- `pi-loops host status` falls back to the recorded pid and log path when the host does not answer,
  instead of reporting that no host is running; `host stop` escalates to SIGTERM.
- The host's snapshot carries health: the last few runs and their outcomes, jobs currently in error,
  the next due time and today's spend. A host that has failed every run for six hours no longer
  reads exactly like one that succeeded an hour ago.
- `[danger] allow` lets a project permit the exact command prefix an unattended run needs, without
  opening the whole class.

### Fixed
- `jobs.json` is version 2. The constant had been 1 since 0.1.0 while the on-disk shape gained
  `host` (which gates dispatch), `verify`, `timeoutMs` and the failure counter, so an older
  pi-loops sharing a `$HOME` silently rewrote the file without them.
- `polls.json` drops slots nobody has claimed for a day; it only ever grew, one entry per project
  and session, and is read and rewritten on every tick.
- A presence entry from a machine whose clock is ahead ages out. A negative age never exceeded the
  staleness window, so such an entry kept a dead session's jobs from ever being parked.
- A failed atomic write removes its temp file. On a full disk that was one abandoned file per
  process per tick, consuming inodes long after the failure itself was handled.
- Trigger transcripts are kept per project rather than sharing one 40-file budget across the
  machine, which three projects polling every ten minutes exhausted within hours.
- A job that fails three times in a row is retried on a widening gap (5 minutes, doubling, capped at
  six hours) instead of at every due tick. A loop whose sub-agent killed the process re-fired on the
  very next start, in a loop, with nothing counting the failures.
- Quitting no longer claims a hand-off that did not happen: it waits for the host to record itself,
  and says automation is not running if it never does. A host that died during module resolution
  used to be announced as a success.
- A holder that overran the stale window no longer deletes the lock of whoever broke it, which let a
  third caller in and lost writes. Each holder writes a token and only releases its own lock.
- A project MCP tool whose name collides with a built-in is offered as `<server>_<tool>` rather than
  silently dropped, as the interactive path already did.
- A run in an untrusted project says so once, instead of silently losing that project's AGENTS.md,
  skills, extensions and settings.

### Added — what automation costs, and a cap on it
- `[limits] daily_budget_usd` stops dispatching once today's automation has cost that much. Loop
  runs and trigger checks both stop, the job says why in `/cron`, and the slot stays owed rather
  than being skipped, so work resumes when the day rolls over or the cap is raised. There is the
  same primitive and never exposes it, because its loops die with the session; a headless host runs
  for days, so nothing else bounds the bill.
- `/cron cost [today|7d|all]` adds up the run log by job and shows today's spend against the budget.
  Every number was already recorded and nothing added them up.
- The `/goal` evaluator is recorded in the run log like any other model call. It used to be spend
  that appeared nowhere at all.
- Trigger checks and actions share `[cron] max_concurrent_runs`. Spawning every accepted trigger
  concurrently, which a person watching the feed bounds in practice; unattended, a server pushing
  distinct events opened one sub-agent per event with no limit.
- `/cron clear <ref>` releases a `running` marker left by a process that is gone. When its pid has
  been reused, nothing could clear it and the loop was parked for good; hand-editing `jobs.json`
  was the only way out.

### Fixed
- A timestamp from the future no longer wedges the clock. A wrong clock later corrected by NTP, a
  restored VM snapshot or a synced `$HOME` from a machine that was ahead used to leave `lastDueAt`,
  `lastFiredAt`, the poll ledger and the dedup window in a state where every comparison skipped
  forever — the job never fired again while `/cron` still rendered a next run.
- `inbox.jsonl` is rotated past 1 MB, dropping the oldest already-triaged entries and never
  anything still unread. It was the one log with no cap, and `newCount()` re-parses it on every
  badge refresh.
- `host.log` is rotated past 2 MB. It is the file the docs tell users to read, it also carries the
  host's stdout and stderr, and it was unbounded.
- Rules whose project no longer exists are disabled with the reason, like cron jobs already were.
  They used to start a sub-agent in the missing directory every poll interval, forever.

### Fixed — the pre-release security review
- `[danger] allow` means one command, not a prefix. It matched by raw prefix, so
  `allow = ["rm -rf /var/cache/mybuild"]` also permitted `rm -rf /var/cache/mybuild; rm -rf /` —
  arbitrary shell handed to exactly the actor the gate exists to stop, a model that may have been
  prompt-injected by repo content or tool output. Nor could "arguments may follow" be salvaged:
  `rm -rf /var/cache/mybuild /` needs no metacharacter at all, and an allowed wrapper (`ssh host`,
  `docker run`) would carry a whole second program as its arguments. An entry now matches that
  command exactly, or the same command aimed at a path strictly inside the one it names
  (`…/mybuild/tmp`, never `…/mybuild/../..`). The `rm -rf` scan also looks inside `` ` `` and
  `$( )`, so `echo $(rm -rf /)` is no longer invisible to it.
- The daily budget survives log rotation. It was summed from `runs.jsonl`, which is halved once it
  passes 1 MB — so on a busy machine the morning's costs disappeared and the cap read the day as
  cheap and resumed dispatching. Rotation now folds what it drops into a small per-day ledger, and
  `/cron cost` says how much of the total came from there.
- A run whose timestamp will not parse no longer counts toward today forever. `NaN < since` is
  false, so one such record above the cap would have paused every job on the machine permanently.
- The budget also gates plain (non-stateful) jobs. Injecting one makes the parent agent take a
  billed turn, and the check sat after the branch that handles them.
- `/cron gc` collects this project's dead jobs, not the machine's. It deleted other projects' jobs —
  and with `--purge` their loop state — from a session that had never listed them; `--all` is now
  how you ask for that.
- A lock holder whose token file has vanished no longer removes the directory, and neither does one
  that never managed to write a token. That was the same race the token was added to close,
  reopened from the other side: it fired in the window between a new holder's `mkdir` and their
  token write.
- A one-shot that already ran — or whose slot the scheduler declined because catch-up was off —
  stays retired across a clock correction, which used to drop its stamps and make it owe its single
  slot again.
- `pi-loops inspect` and `pi-loops import` strip control characters, newlines and bidi overrides
  from what they print of an archive. The archive is a file someone sent you and `inspect` is what
  you run before trusting it, so escape sequences in a prompt could repaint the listing you were
  reading it for, or forge a row in it.
- A running process's log is never pruned, however old it looks. A headless host that has been up
  for days is exactly the log someone goes looking for.

## [0.2.1] - 2026-09-09

### Fixed — found by the third audit, mostly in 0.2.0's own new code
- `pi-loops import` restored the transcript into a directory pi never reads. It hand-rolled the
  project directory name (`encodeURIComponent`) while pi uses `--home-u-proj--` and `list()` reads
  only that one directory — so the documented "restore on a fresh machine" flow imported a session
  `/resume` could not see. It now asks pi for the name.
- `/goal`'s evaluator judged only the run that had just ended, not the conversation. `agent_end`
  carries that run's messages, so evidence produced in an earlier turn was invisible and a
  satisfied goal kept returning "insufficient evidence" until the continuation budget ran out. It
  now reads the active branch through `sessionManager.buildContextEntries()`, reading its
  transcript snapshot.
- A goal no longer evaluates after a turn the user aborted or the provider failed, so Esc actually
  stops a goal instead of paying for one more evaluator call and being sent back to work; `/goal
  pause|clear` and setting a new condition abort an evaluation already in flight; and a decision
  about a goal the user has since changed is discarded rather than written over the new one.
- A goal continuation is delivered with `deliverAs: "followUp"` when the session is not idle, like
  every other injection site. It used to throw into a swallowed rejection and be lost, after the
  iteration had already been counted.
- `/goal pause|resume|clear` are matched as whole words. `/goal clear all the type errors and get
  CI green` wiped a live goal instead of setting that condition; `/goal start …` is now refused
  with usage rather than becoming a condition named "start …". The evaluator also has its own
  2-minute timeout instead of the 15-minute trigger timeout, and its outcomes reach stderr in
  non-UI modes.
- Run cards, trigger cards and catch-up notices go to the project whose work they report, not to
  whichever window happens to own the timer.
- Every listing now uses the same project predicate as the runtime (realpath + containment), so a
  pi opened in a subdirectory, a worktree or through a symlink no longer shows "(none in this
  project)" while that project's rules fire into its chat. This covers `/cron`, `/triggers rules`,
  `/triggers audit`, the panel, both numeric-ref resolvers and the model-facing `cron_list` /
  `list_triggers`.
- A job or rule stamped with another machine's hostname is marked `[other host: <name>]` and shows
  no next run — it never had one, since the scheduler filters it out. `/cron set <ref> --host here`
  (and `--host -` for any machine) re-homes it, which a renamed machine or a rebuilt container
  needs as much as a second machine does.
- An existing but empty `jobs.json` is treated as damage instead of "no jobs", so the next tick can
  no longer overwrite every job with an empty store; the last content that parsed is kept as
  `jobs.json.bak`; and `writeFileAtomic` fsyncs the file and its directory so a crash cannot leave
  the rename applied and the data missing.
- A corrupt store can no longer kill the session. The badge and panel paths report the file and the
  problem once instead of throwing, the tick has a last-resort catch, and both leadership-hook call
  sites are guarded — pi installs no `unhandledRejection` handler, so any of those was fatal.
- The goal evaluator's transcript is redacted before it is sent and before it is kept as a
  sub-agent transcript — it now carries the whole branch, not one run's messages.
- A damaged store can no longer abort `session_shutdown` half way and strand MCP child processes:
  the hand-off decision is isolated, so the hooks, the MCP pool and the servers are always torn
  down. A tick that fails entirely is reported as a warning (and on stderr without a UI) rather
  than as routine chatter, and the dead-session check joins its guarded neighbours.
- `remove_trigger { all: true }` counts the rules it will actually remove: the approval preview and
  `clear()` now use the same project predicate.
- `jobs.json.bak` is written atomically, so a kill mid-write cannot destroy the backup the error
  message points at.
- Inbox appends wait for their lock instead of spinning on it. A lock directory left by a killed
  process froze the whole process for the full stale window (measured: 10 seconds with zero event
  loop ticks, once per finding); both lock helpers now also wait longer than a lock takes to go
  stale, so a stale lock is broken rather than waited out and then thrown on.

## [0.2.0] - 2026-09-09

### Added — three things that were missing
- **`/goal <condition>`** (`src/goal.ts`): the session is held to a stop condition.
  After every settled turn an evaluator with no tools judges the condition against a bounded
  transcript and either stops with the evidence, sends the agent back to work with what is missing,
  or pauses. At most 8 continuations; an evaluator that cannot decide pauses rather than looping;
  the state is appended to the session so `--resume` picks it up. `/goal pause|resume|clear`.
- **A command line** (`pi-loops export|import`, `src/cli.ts`): archives as
  subcommands that need no pi session, for backups from cron or CI and for restoring on a fresh
  machine. `--session` takes an id or a unique prefix, `--activate-triggers=off|ask|on` says what to do with
  the automation inside, and a `.piesession` archive is accepted for its automation sidecars.
- **A window into the headless host** (`pi-loops host status|abort|stop`, `src/host-control-channel.ts`):
  while no pi is open the host publishes what it is running — loop runs, trigger checks, what is
  enabled, the inbox count, each MCP server's state — over a 0600 unix socket, and one run or check
  can be interrupted. `/cron host` shows the same snapshot. Read-mostly on purpose: a host you
  could prompt would be a second chat.

### Security — found by the pre-release review
- **An unattended run trusts only the exact directory the user trusted** (`src/trust.ts`). pi's own
  trust lookup inherits from ancestors, which is right for a person opening a subdirectory and wrong
  for a job whose cwd a model can choose: `<trusted repo>/node_modules/anything` used to count as
  trusted, so its `.pi/mcp.toml` could have its `command` spawned by the headless host with nobody
  watching.
- **An imported archive's schedule is validated** (`isValidSchedule`). A hand-made `.pisession`
  could carry `{kind:"cron",expr:"nope"}` or `{kind:"every",ms:0}`, and the throw from `computeDue`
  escaped the tick — killing an interactive pi outright (pi installs no `unhandledRejection`
  handler) and stopping the headless host's clock. A job that is somehow still unusable is now
  disabled with the reason instead of taking the tick down.
- The dangerous-command gate is no longer walked past by quoting (`su''do`), extra flags
  (`chmod -R 777 /`), a second pipe (`curl … | tee … | bash`), command substitution
  (`eval "$(curl …)"`), a force refspec (`git push origin +main`), or an unresolved target
  (`X=/; rm -rf $X`).
- The goal's continuation budget cannot be defeated by a `goal_state` entry with a non-numeric
  `iterations` (an archive carries those verbatim), and the evaluator's reason is redacted and
  capped before it is handed back to the agent as a user message.
- The loops directory is created 0700 and the host's control socket is closed rather than left
  reachable if its chmod fails; `listen()` creates it with the process umask, so the directory mode
  is what closes that window.
- `withFileLockSync` waits longer than a lock takes to go stale, so a lock left by a killed process
  is broken instead of waited out and then thrown on.
- Suppressing extension staleness across shared sub-session runs no longer disables pi's event-bus
  unsubscribers, which leaked every subscription a shared extension made in a long-lived host.
- A rule created with `/` or `$HOME` as its project governs only itself, not everything beneath it.

### Changed — multi-project correctness
- A rule belongs to the session that created it: while that session is open, its own window runs
  its checks and receives its promotions. Only when the creating session is gone does the project's
  owner take over. Two windows in one repo no longer answer each other's triggers.
- A project is a realpath, not a string: a pi opened in a subdirectory, through a symlink or in a
  worktree is the same project as the rule or job that names its root, for ownership, promotion
  routing, the audit filter and the listings.
- An MCP push deferred to a window that never claims it is taken back by the process that received
  it, instead of being lost with a `deferred` audit row.
- A promoted result carries a default template (`<source> fired <event>.\nResult: …`), and the
  trigger audit records the idempotency key, the replacement policy and the arrival time, so a
  dedup window can be reconstructed afterwards.
- A check killed by the run timeout still disarms the fire-once rules whose action already ran, so
  an action with external side effects is not repeated on the next poll.
- A sub-agent resolves its model through the parent's runtime, so `pi --api-key`, `/login` and a
  rotated credential reach loop runs. A pinned model that stops resolving (or loses its credential)
  falls back to the session's model with a warning on the run record instead of failing daily.
- Extension instances are loaded once per project and reused across runs, and a run no longer emits
  `session_shutdown` to them — a `-e` extension that opens a browser is no longer re-opened per run
  and no longer torn down under the interactive session.
- The run deadline and abort now cover setup, so a stalled `npm`/`git clone` in a project's package
  resolution cannot hold a job's claim and a concurrency slot forever.
- Run records keep cache tokens and record provider retries and context compactions, and `/cron`
  shows them: a run that silently retried five times no longer looks identical to a clean one.
- `jobs.json` is only written when something changed, and an idle machine no
  longer creates it at all. A `version` newer than this build understands is refused, not rewritten.
- The run log rotates under its own lock, so records appended during a rotation are not dropped.
- A deferred run (concurrency cap) says so in `/cron` instead of looking like it never ran.
- A failed one-shot job is retried once and then removed, instead of sitting enabled forever with
  no next run.
- Importing an archive is idempotent: the same archive imported twice adds nothing the second time.
  An export carries the automation the exporting session created, not every session's in the
  project. A transcript with duplicate ids or dangling parents is refused instead of silently
  truncating history when the session is opened.

### Security — what an unattended run may do
- Loop, checker and trigger sub-agents run under the dangerous-command policy
  (`src/danger.ts`): sudo, `curl … | sh`, `dd` to a block device,
  `mkfs`, `chmod 777 /`, shutdown/reboot, `git push --force` on main/master, pipes into `eval`,
  the fork bomb, and `rm -r -f` aimed at `/`, an absolute path or `$HOME` are refused before they
  run, with the reason handed back to the model. Cloning the parent's tool-call hook into
  every sub-agent; pi has no built-in denylist, so the gate is injected into each sub-session
  (`src/subagent-guard.ts`).
- `/triggers remove --all` and `remove_trigger{all:true}` clear only the current project.
  `/triggers remove --all-projects` is the new opt-in for the machine-wide sweep.
- `cron_list` and `list_triggers` show the calling project's automation; `all_projects: true`
  asks for the rest. Another project's prompts no longer reach a model that never asked for them.
- `cron_remove` goes through the same confirmation gate as the other control-plane tools, so a
  sub-agent can no longer delete a job (with its loop state and transcripts) unapproved, and a
  job outside the current project needs its exact id.
- An MCP config file can only name an environment variable prefixed `PI_MCP_TOKEN_` as a bearer
  credential; pi's credential store is unchanged. A project file naming `ANTHROPIC_API_KEY` no
  longer sends it to that server's endpoint, and the error no longer echoes the ref.

### Changed — a run belongs to its project, not to the window that happens to run it
- A sub-agent inherits the parent session's active tools (`pi.getActiveTools()`), which hands
  its sub-agent the parent's live tool list. It used to fall back to pi's four-tool default, which
  both dropped what the session had (grep, find, web_fetch…) and restored what `-xt` had taken
  away. A job's `--tools` still narrows that set and can no longer widen it.
- A run in another project gets that project's own MCP servers (`src/mcp-pool.ts`), connected on
  demand and only when the user has trusted that project. The interactive process used to lend
  every run its own project's servers, and the headless host had none at all, so the same loop
  behaved differently depending on who owned the clock.
- The automation tools a sub-agent calls act in that run's project and model. A loop for project B
  that scheduled a follow-up used to pin it to whichever project the running pi was open in; the
  headless host already did this correctly.
- A run interrupted by quitting, a session swap (`/new`, `/resume`, `/reload`, `/fork`) or
  `/cron abort` hands its slot back instead of counting as a run, so the next tick re-fires it
  rather than skipping to the next due time. pi rebuilds the extension on a session swap, so the
  scheduler still stops there — but the tick is no longer lost.

### Fixed
- A `--verify` loop is no longer re-fired while its checker is still running. The run id now
  covers both sub-agents, so the overlap guard, `/triggers running`, the concurrency cap and
  abort all cover the checker phase (findings were entering the inbox twice, billed twice).
- A run interrupted by a crash is recovered by more than its pid: a marker written before the
  last boot is treated as dead (a recycled pid used to park the job forever), and a marker from
  another machine on a shared `$HOME` is left to that machine for a day instead of being cleared
  or trusted. `RunningMarker` records its host.
- `Inbox.append` takes the inbox lock, so a finding written while `/inbox dismiss|clear` rewrites
  the file is no longer lost. With machine-global loops the concurrent case is the normal one.
- A promoted trigger result keeps its line structure (`capRedacted`): diffs, file contents and
  test output arrive in the chat and in the audit as themselves, not collapsed onto one line.
  The one-line TUI previews still collapse, as before.
- An imported archive is re-stamped with this machine's hostname, so restored automation runs
  instead of sitting enabled and silent on the machine it was imported to.
- A streamable-HTTP server that answers `405`/`404` on the optional GET stream stays usable: tool
  calls keep working and the source no longer re-handshakes in a hot loop (the spec makes the
  server→client stream optional, and POST stays independent of it).
- The reconnect budget is refunded only after a connection has lasted 30 seconds, so a server that
  answers `initialize` and then exits is retried a bounded number of times instead of forever.
- A `Mcp-Session-Id` the server rejected (`404`/`400`) is dropped before the next attempt, so a
  restarted remote server recovers; a plain reconnect still resumes the stream with `Last-Event-ID`.
- Only a real `401`/`403` marks a server `auth_failed`. A command path containing "auth"
  (`authbind`, `/opt/oauth-mcp/…`) used to disable the server for the life of the process.
- A stdio MCP server that ignores SIGTERM is SIGKILLed after two seconds instead of being leaked.
- A source parked on a server with no push stream reconnects when that server rejects its session,
  instead of looking connected while every tool call fails.
- `Last-Event-ID` is recorded only from the server→client stream, not from POST response streams
  whose ids belong to a different space.
- MCP sources are restarted when a session swap changes the config or the project's trust; they
  used to keep running while the panel described the new configuration.
- Project MCP servers lent to another project's run are re-checked against that project's trust on
  every run, disconnected when trust is revoked, and the pool is bounded (8 projects, least
  recently used dropped).
- `PI_MCP_TOKEN_` is enforced where the environment is actually read, in both the interactive
  extension and the headless host. The restriction was previously bypassed by their own resolver.
- A project's MCP tool can no longer shadow a pi built-in in the headless host (`read`, `bash`,
  `grep`… are reserved everywhere, not just where a pi session could be asked).
- The model-facing tools take an id, prefix or name, never a bare ordinal: the list a model sees is
  not the one the user is looking at.
- Sub-agents cannot request the machine-wide listing (`all_projects` is ignored above hop 0), and
  disabling another project's job or rule needs the same approval enabling does.
- A run whose bookkeeping throws releases its run id instead of parking the job forever.
- `withFileLockSync` honours its deadline on every path, so an unreadable lock directory cannot
  spin with the event loop blocked.
- `rm -r -f /` is refused even when `HOME` is unset (only the `~`/`$HOME` rules need it).

## [0.1.3] - 2026-09-09

### Added — nobody around: a headless host keeps the clock
- When the last interactive pi on the machine quits with loops, rules or MCP servers configured,
  it starts a headless host (`src/host.ts`: same stores, same in-process runner, its own MCP
  clients) that keeps running everything except chat-bound inject jobs; chat-bound results go to
  the inbox. The first pi to open takes the clock back (an interactive scheduler preempts a `host`
  leader) and the host exits. `/cron host [start|stop]`, `[host] auto`, `host.json` / `host.log`.
  `scripts/pi-loops-host.sh` is gone. Tools a host-run sub-agent uses act in that run's project and
  model, and its control-plane operations are audited into `triggers-audit.jsonl`
  (`cron_control_plane`); a host record whose process is gone is reported as a crash by the next
  pi, never signalled (pid-recycling, boot-time and exact entry-path guards). The host takes the
  handing-off pi's model and thinking level for unpinned work, writes its record under a lock so
  two pis quitting together leave exactly one host, and evaluates an MCP push once per project
  that has rules, in that project. `/cron host start|stop` override `[host] auto` for that pi.
- A scheduler tick no longer waits for the run it starts: heartbeats, leadership, presence and
  trigger checks keep going during long runs, `/cron run` returns at once, and `stop()` waits
  (bounded) for aborted runs to write their records.

### Changed — sub-agents run in-process
- Loop runs, maker/checker runs and trigger checks/actions are no longer `pi -p` child processes.
  Each is an `AgentSession` opened inside the interactive pi through pi's SDK (`src/sdk-runner.ts`):
  fresh context and its own transcript file, but the parent's live MCP client instances (a browser
  tab or database session opened in the chat is the one the loop sees), its `-e` extensions,
  system-prompt and skill flags, its model unless the job pins one, and the project's trust when
  the run is in the same project. Nothing is re-spawned per run; the cold-start cost is gone.
  `PI_LOOPS_CHILD`, `PI_LOOPS_HOP`, `PI_LOOPS_PARENT_*` and `PI_LOOPS_PI_BIN` no longer exist.
- Sub-sessions get the automation tools at hop 1 as custom tools (`cron_create`, `cron_remove`,
  listing, disabling); Prompt-class operations stay denied there, and a sub-session never loads a
  second copy of this extension or runs the trigger runtime. The parent's extensions receive
  `session_start` and `session_shutdown` in each sub-session, like pi's own headless modes.
- Project-local resources of a sub-session's cwd are loaded only when that project is trusted —
  by this session, or by a decision pi saved earlier — never by default.

### Changed — the scenarios the old "by design" choices had closed
- A project's dynamic checks and push evaluations now run in a pi that is open in that project
  (preferring the session that created the rules; `presence/` registry), so `promote_to_chat`
  lands in the right chat. The machine leader covers only
  projects with no pi open (results to the inbox). The poll interval is enforced machine-wide.
- A plain cron job created by a sub-agent binds to the session the sub-agent acts for, not to
  the sub-agent's own throwaway session.
- MCP pushes: injected pushes reach every window that has the server (per-process dedup), rule
  evaluation happens once per project by its owner; no more first-window-wins.
- Model, thinking level and timeout of a job or rule are editable: `/cron set`, `/triggers set`
  (`--model -` follows the running session). Trigger checks/actions are capped by
  `[triggers] run_timeout_secs` (900) or the rule's `--timeout` instead of a fixed 15 minutes.
- Sub-agents inherit the parent pi's runtime flags (`-e`, `--append-system-prompt`,
  `--system-prompt`, `--skill`, `--no-skills`, …) and the project's trust when the parent trusted
  the same project.
- Plain jobs whose session no longer exists are parked as disabled by the leader; `/cron gc`
  removes them. `/triggers rules` marks rules created by another session.
- Trigger audit rows also become session custom entries (`trigger`, `trigger_result`,
  `trigger_promotion`) with the project's `cwd`; `/triggers audit [N] [--all]` shows this
  project's rows by default.
- Hooks are awaited inline (`[hooks] mode = "async"` for the old queued behavior).
- `PI_LOOPS_HOST=1` lets a `pi -p` run host the timer for as long as it lives.
- `[cron] catch_up = false` switches start-up catch-up off for every job (the global switch wins
  over `--catchup`); `[cron] max_concurrent_runs` bounds the burst.
- Jobs and rules record their `host`; other hosts sharing `$HOME` ignore them, leader election is
  per host (`scheduler.<host>.json`), and orphan detection never disables another host's loop.
- A promotion while the agent is busy goes to the follow-up queue and runs a turn after the
  current one.

### Changed — the small things, fixed
- Ids are `cron-<32 hex>`; `inbox.jsonl` keeps a stable record shape on disk
  (`created_at`, `trace_id`, `session_id`, …) and still reads lines written by earlier versions.
- Cron control-plane audit entries use the custom type `cron_control_plane` and carry an
  `audit_entry_id`, which `cron_create` / `cron_remove` / `set_cron_job_state` return in `details`;
  `cron_create` answers with three lines and `cron_list` details include `next_run` and
  `last_due_at`; `verify = true` implies `stateful` on the tool path as on the slash path.
- `/inbox` lists the full finding with a `created_at[..16]` timestamp; `/cron` shows a
  `last fired:` line; `/cron`, `/triggers` and `/new-trigger` have fixed usage and error wording;
  `/triggers enable|disable` prints condition/action/fire-once; `/triggers sources` lists MCP
  servers, the cron hook and the dynamic checker in registration order and `/triggers status` adds
  a `sources: N total, M connected, K require attention` line.
- Tool confirmations show an approval card (Action / Tool / value-free Reason /
  args hash / redacted Preview) and log `approval required` / `approved` / `denied` feed lines;
  `new_trigger` requires `condition` and `action` and rejects unknown fields.
- Promotions and injected summaries are `[Trigger <trace>] <text>`
  (the `<source> fired <event>. Result:` wrapper is gone); running-trigger previews are 80 chars of
  the action prompt; inject-and-run turns announce `running triggered turn (trace …)`.
- Side panel: a Polling entry (source / event, trace, summary — shown whenever a check ran),
  MCP aggregate (`servers N · tools M · notification hooks N`), and Hooks / Runtime sections.
- Hooks: every payload field is present (`null` when absent), custom messages report their
  `customType` as `message_kind`, failures reach stderr when there is no UI, `<project>/.pie/hooks.toml`
  is read when `.pi/hooks.toml` is absent (same for `mcp.toml`).
- MCP: a repeated server name replaces the earlier entry with a diagnostic; a successful
  push clears `last error`; stdio stderr is reported separately as `stderr:`; dedup audit records
  the first arrival's replacement policy; idempotency keys hash any Unicode control character;
  the SSE frame cap counts bytes; stdio-server validation no longer says `streamable_http`.
- Session archives: a sensitivity warning is printed first and on failure; the imported header
  drops the source machine's parent-session pointer.
- Redaction masks browser-login and loopback-callback URLs; an invalid poll interval
  (config or `--trigger-poll-secs`) is diagnosed instead of silently ignored; the loop prompt's
  `[loop-state]` line is worded once and kept; User-Agent / MCP clientInfo carry the real version.
- `examples/mcp-notify-server.mjs`: a dependency-free MCP push server.

## [0.1.2] - 2026-09-09

### Fixed
- streamable_http MCP sources: the idle timeout was a deadline on the whole GET stream, so a busy
  stream was cut every `sse_idle_timeout_ms` (60 s), failing in-flight calls and re-handshaking.
  It now bounds only the wait for the response headers and for each chunk.
- Sub-agent processes (`pi -p` loop runs and trigger checks) consumed MCP pushes and could spawn
  nested trigger sub-agents with no ceiling. Sub-agents keep the MCP tools but ignore
  pushes, and the trigger runtime audits anything reaching hop ≥ 1 as `cycle_suppressed`.
- `/session-export --exclude-triggers` still bundled cron jobs and loop state; it drops
  every automation sidecar. `/session-import` validates all sidecars before writing the session
  file and rolls back store writes on failure, so a rejected archive leaves nothing behind.
- A failing audit or dedup write inside trigger handling became an unhandled rejection. Audit
  writes are best-effort (`lastPersistenceError`, logged once per distinct
  error), `TriggerRuntime.handle()` never rejects, and scheduler hook failures cannot strand a run.
- Prompt-class control-plane tools (`new_trigger`, `remove_trigger`, re-enabling a trigger or a
  cron job) were auto-approved in sub-agents; they are denied fail-closed there.

### Security
- `/session-import` rejects cron job and trigger rule ids that are not plain tokens: ids become
  file and directory names (`state/<id>.md`, `sessions/<id>/`), so an archive could otherwise
  reach outside the store through `/cron remove` or the import rollback.
- streamable_http MCP: `stop()` during the handshake now aborts it (the connection controller is
  held from the first POST) instead of leaving an unowned event stream.

## [0.1.1] - 2026-09-08

### Fixed
- `promote_to_chat` results and `inject_*` MCP feeds no longer land in another project's chat:
  they are promoted only into a chat in the rule's `cwd`, otherwise routed to the inbox (`redirected` in audit).
- Project-level MCP servers' notifications were dropped in processes that did not own the timer.
  Every process now consumes what it receives; a machine-wide dedup window (`dedup.json`) keeps it to once per push.
- Loops and trigger checks ran with the timer owner's model; jobs and rules now record the creating
  session's model/thinking and run with those.
- A run that died with its process was skipped until the next slot; it is retried on the next tick.
- Stdio MCP reconnects no longer notify on every attempt; each distinct error once, 20 attempts by default.
- Queued lifecycle hooks are drained (≤3 s) on shutdown instead of being lost.

### Changed
- Plain (inject) jobs no longer catch up missed ticks by default; `--catchup` opts in. Loops still do.
- Sub-agents keep the cron/trigger tools while `PI_LOOPS_HOP < 2` (hop-bounded cycle suppression) instead of never having them.
- `/cron` marks plain jobs whose session is not open as `[dormant …]`; loops whose `cwd` vanished are auto-disabled and marked `[orphan]`.
- `/cron status` means list; the scheduler view is `/cron scheduler`.

## [0.1.0] - 2026-09-08

First release. A whole automation layer, as a pure pi extension.

### Added
- `/cron add [--stateful] [--verify] "<schedule>" <prompt>` with list/enable/disable/remove
  surface, schedule aliases (`hourly`, `daily`, `每小时`, …), `every 30m`, `in 10m`, `at <ISO>`.
- Stateful loops: fresh `pi -p` sub-agent per run, ≤2000-char notes carried between runs
  (`<loop-state>`), findings routed to the inbox (`<inbox>`), transcripts kept (`/cron trace`).
- Maker/checker (`--verify`): an adversarial second sub-agent keeps or drops each
  finding before it enters the inbox; fail-open on checker failure.
- `/inbox` triage with fixed list formats and `new → claimed/dismissed` lifecycle;
  `/inbox claim` starts a real agent turn.
- Dynamic triggers: `/new-trigger`, `/triggers status|rules|sources|enable|disable|remove|running|audit|abort`,
  `new_trigger` / `list_triggers` / `remove_trigger` / `set_trigger_state` tools, periodic sub-agent
  evaluation, fire-once, `promote_to_chat`, `[Trigger <trace>]` prefix, 5-minute dedup window.
- MCP: notification sources (stdio + streamable HTTP) with an `mcp.toml` schema, dedup keys,
  redacted summaries, `inject_summary` / `inject_and_run`; server tools registered with the agent.
- Lifecycle hooks (`hooks.toml`): events, payload, `PI_*` and `PIE_*` env, command + webhook,
  sequential execution, process-tree kill on timeout, project hooks gated.
- Session archives: `/session-export` / `/session-import` (`.pisession`; a `.piesession`
  layout plus `loops/<id>.md` state files).
- A side panel above the editor (`/cron panel on|off`), `Inbox: N new · running: …`
  status badge, run cards in the transcript.
- Machine-global job store with leader election across pi processes, one-shot catch-up of missed
  ticks (`--no-catchup` to opt out), per-job transcripts, run log, redaction everywhere.

### Deliberate design choices
- Jobs and rules are machine-global with a `cwd`, not session-scoped; `/cron` and `/triggers rules`
  list the current project by default.
- Missed ticks are caught up once by default, collapsed rather than replayed.
- Prompts may be up to 8 KB.
- MCP notifications are consumed by the single process that owns the timer; every process still
  connects for tools.
