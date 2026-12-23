# What the browser front end owes you

`pi-loops` opens a browser window instead of a terminal one when you are at a local terminal. That
makes the page an alternative to the TUI, not a lesser chat box bolted onto the side of it — and the
difference between those two things is a list, kept here, of what a person can still do after the
window changed.

This is a gate, not a wish list. Anything below is either implemented, or marked as held with the
reason. A release that drops one of these silently is the failure this file exists to prevent.

Where a line is enforced by a test, the test is named. The rest are checked by reading, which is
weaker, and worth converting whenever one of them breaks.

## Sending, and what happens while it runs

- [x] Enter sends. Shift+Enter inserts a newline.
- [x] Enter does nothing while an input method is composing — typing Chinese, Japanese or Korean
      means Enter picks a candidate, not "send". `test/web-page.test.ts`: *Enter while an input
      method is mid-word does not send*.
- [x] Submitting while a turn is running queues instead of racing it, the way the TUI does — and a
      slash command typed into it runs while the turn runs, as it does in the terminal.
      `test/web.test.ts`: *a command typed while a turn is running reaches pi as one it can run*.
- [x] The queue is visible and can be cleared. `test/web-page.test.ts`: *the queue badge shows what is
      queued and clears it*.
- [x] "queued N ✕" clears all N: every row it counts, pi-loops' included, is cancelled as its own ✕
      would cancel it, and pi's own queue is emptied, as 0.22.8's clear emptied pi's whole queue.
      `test/web.test.ts`: *clear cancels every row the badge counts, pi-loops' included, and empties
      pi's own queue*.
- [x] The chat queue includes messages and result notifications. A scheduled or manual run belongs to
      **Automation queue**, including while its conversation is busy. Clearing chat leaves these runs alone.
      A chat message is a request row in `requests/<session>.jsonl`, the file the pi holding the
      session drains; the page reads the file for the list and the count. What pi itself still holds
      (a slash command typed while busy) is listed after them as "pi", counted with them, and cleared
      with them. `test/web-page.test.ts`: *the queue lists requests from every source, in order*;
      `test/web.test.ts`: *the chat queue keeps message labels and leaves scheduled and manual turns in automation*.
- [x] A message you sent survives pi stopping and is offered, never sent on its own, by the next
      page: "not sent before pi stopped", with Send and Discard. `test/web.test.ts`: *a message typed
      before pi exits is offered, not sent, by the next page*.
- [x] A send pi refuses (compaction in progress, no credentials) comes back to the composer with the
      error, images included. The Not sent line says pi's own reason, redacted, with its `/login`
      hint when no model or no credentials are set up. `test/web.test.ts`: *a send pi refuses comes
      back to the composer with the error*; *a send pi refuses with no model or no credentials comes
      back with pi's own reason, redacted*.
- [x] A session also open in a terminal is answered by that terminal, and the page says so: "open in
      a terminal: answered there", with no pid. `test/web.test.ts`: *a page's message for
      a session a terminal holds is answered there*; `test/web-page.test.ts`: *a send answered
      elsewhere says so, and one pi refused comes back to the composer with the error*.
- [x] It says so before you send, too: "Your terminal has this conversation. What you send here is
      answered there." above the composer, and the composer's placeholder says where the answer
      goes. Read from `/state`'s `holder`, which follows the rule `/prompt` uses for the line after a
      send, so the two never disagree, and which does not depend on the list. Not shown for a
      terminal that stands aside or a `pi -p` run, which do not answer. `test/web-page.test.ts`: *a
      conversation a terminal holds shows the held line above the composer; one that stands aside,
      or this page's own, does not*, *the held line comes from /state, so a list that fails still
      shows it, and the chat still works*; `test/page-server.test.ts`: */state says who holds the
      conversation, by the rule /prompt follows*.
- [x] The line promises only what happens. A message reaches the terminal only from a page pi with
      pi-loops in it; one without (its launch did not load pi-loops) answers the message itself, and
      the line then says so: answered here, beside the terminal. A conversation opened from the list
      starts with the pi arguments its project's latest conversation was opened with, so a launch
      that loads pi-loops with `-e` loads it there too; they are never taken from the request. A
      row's `terminal` tag has a title only when that terminal answers nothing sent to it: the one
      holder tag with a title, because its label cannot say that.
      `test/web-page.test.ts`: *a terminal's conversation in a page whose pi has no pi-loops says it
      is answered here, not there*, *a terminal that answers nothing is not said to answer, and that
      is the one holder tag with a title*;
      `test/page-server.test.ts`: */state says whether this page's pi has pi-loops, which is what
      sends a message to the terminal*, *a conversation opened with no arguments of its own starts
      with those of its project's latest conversation*.
- [x] A terminal that holds the session and cannot answer (its window stands aside, because its copy
      of the conversation is behind the file; a one-shot `pi -p` run) is passed over: it says so on
      its lease, the page's own pi answers your message, and the page does not call it "answered
      there". `test/person-rows.test.ts`: *a browser message for a conversation whose terminal stands
      aside, or runs pi -p, is answered once, by the page's own pi*; `test/web.test.ts`: *a message
      nobody took says why after fifteen seconds, and can be sent here instead*.
- [x] A message of yours nobody took in fifteen seconds while pi is idle says so on its queue row,
      "not taken (why)", and offers "Send it here instead": the row leaves the queue, under
      its lock and only while no holder has stamped it, and the text goes to the page's pi over rpc,
      as every message went before 0.24; a message pi already has is refused, never answered twice.
      When the page's own pi is the one standing aside there is no send-here, since anything written
      then branches the conversation; the row and the send both say /resume. A terminal that holds
      the session and delivers is not called unanswering: "another pi holds this conversation and has not
      taken it yet (it may be busy)", and its offer reads "Answer here instead (a branch the other pi will not
      see)". `test/web.test.ts`: *a message nobody took says why after fifteen seconds, and can be
      sent here instead*, *a page whose own pi stands aside says so and does not offer to send around
      it*, *a holder that delivers but has not taken the message is not called unanswering, and the
      offer says it forks*; `test/web-page.test.ts`: *a message nobody took says why and offers to send
      it here, unless this page's pi is the one standing aside*, *a send into a page whose own pi
      stands aside says so, and that pi reads it again*; `test/engine.test.ts`: *a row removed between
      the drain's read and its hand-over is not handed over*. A page's own pi that stands aside (it
      took the conversation back from a terminal that wrote after it read the file) reads the
      conversation again from disk once it is idle, so its messages are answered without a /resume:
      `test/page-server.test.ts`: *a page's pi that took its conversation back standing aside reads
      it again from disk, once per wait*.
- [x] A page whose pi has no pi-loops in it still chats: the text goes to pi over rpc, no row is
      written, and the queue shown is pi's own. The command list this is decided on is asked for
      again after every slash command and when it is older than thirty seconds, so `/reload` is seen.
      `test/web.test.ts`: *without pi-loops in the page's pi, chat goes over rpc as before, and no row
      is written*, *a command list that changes is asked for again before a message is routed on it*.
- [x] Abort stops the current turn. **stop** takes the place of **send** while a turn runs, and
      Enter still queues. `test/web-page.test.ts`: *the stop button asks the server to abort
      the turn*; *an empty conversation offers no undo, compact or resume, and stop takes send's
      place while a turn runs*; `test/web.test.ts`: *the run button sends pi the job's run command, and refuses an id
      it cannot use* (which also posts the abort route).
- [x] Busy, queued count, and "pi exited" are all visible without opening a terminal.
      `test/web-page.test.ts`: *a tool call and a dead pi both reach the page*. A pi that stopped
      with nothing on its stderr says "it stopped without saying why", and names no terminal.
      `test/web-page.test.ts`: *a pi that stopped by itself says so without naming a terminal*.
- [x] A reply whose model call failed is an error row with pi's reason ("Connection error."), as it
      happens and after a reload. pi tries a failed call again; each try that fails with the same
      reason counts on the same row ("Connection error. (tried 4 times)"), and a different reason,
      or a failure after another message, is a row of its own. After a reload the row shows as many
      tries as pi keeps on the conversation's branch. An error row is set in the page's own font with
      a red rule and a sentence-case label (*Error*, *pi exited (code 1)*); only what pi printed on
      its way out is monospace. `test/web-page.test.ts`: *a reply the model
      call failed on is one error row with the reason, live and from the transcript, and its
      retries count on that row*.
- [x] While pi-loops does not answer (it stopped, or the connection dropped), one line above the
      composer says "pi-loops stopped or cannot be reached. Reconnecting…", and the status bar says
      "reconnecting…". The header's status chip says nothing about it, so ⋯ stays in a phone's
      header. The loops, the cards and the conversation list stay as
      they were. Send, a card's buttons, a loop row's buttons and a starter's Add are off, and
      Enter sends nothing and keeps the text. When pi-loops answers again, the line goes and
      everything is on again, with no reload. A pi that pi-loops itself stopped is not an error row
      in the conversation. `test/web-page.test.ts`: *while pi-loops does not answer the page says so
      once, keeps what it had and turns off what posts to it; it comes back without a reload*;
      `test/page-children.test.ts`: *a pi that pi-loops stops tells its page the stop was asked
      for*.
- [x] A send takes the conversation to its end, wherever it was scrolled to. A dialog's yes does
      the same: an approve follows what becomes of it, while a no or an Esc leaves the page where
      the reading was. `test/web-page.test.ts`: *a send takes the conversation to its end, wherever it was scrolled
      to*, *approving a dialog follows its outcome to the bottom; declining it leaves the page where
      it was*.
- [x] An inbox card answered here keeps its receipt in view: the answer's own refresh moves the
      card into Handled, below the news, and in a long inbox the press would read as nothing
      happened. While the move settles each draw follows the receipt; after that the page is the
      reader's again. `test/web-page.test.ts`: *an answered decision's receipt is scrolled into
      view, so the press cannot read as nothing happened*.
- [x] Prompt history: ArrowUp and ArrowDown, but only while the caret is on the first or last line,
      so they still navigate a multi-line draft. `test/web-page.test.ts`: *prompt history recalls what
      was sent, and steps aside on a middle line*.

## Composing

- [x] `/` completes slash commands; `@` completes paths, and the mention is expanded before the
      prompt is sent — the expansion is anchored to the session's directory, not to anything the
      browser supplies. `test/web.test.ts`: *an @ mention is expanded from the session's directory,
      and one outside it is skipped*.
- [x] A command with an argument can be typed straight through. The completion list closes on the
      space, and an answer still in flight does not put it back — which it did, so Enter accepted
      the completion instead of sending the line and anything taking an argument was mouse-only.
      `test/web-page.test.ts`: *a completion answer in flight does not reopen a list the space just
      closed*.
- [x] A command that takes no argument runs on one Enter, the way it does in a terminal. When what
      you have typed is already the whole of the highlighted completion there is nothing left to
      accept, so Enter sends the line; a shorter prefix still gets completed, and Tab only ever
      inserts. `test/web-page.test.ts`: *Enter on a command already typed in full sends it instead of
      completing it again*.
- [x] Images: attach, paste, and a strip showing what is attached, each with a visible way to take
      it off again. An image-only prompt is valid; ten per message is the cap, and it says so. PNG,
      JPEG, GIF, WebP and AVIF, the same set however it arrived — anything else is refused with the
      same visible notice rather than sent under a type it is not.
      `test/web-page.test.ts`: *a message carries at most ten images*, *an image type the page cannot
      render is refused rather than sent as a broken PNG*.
- [x] A tap on a composer button lands on that button, even with a soft keyboard open — tapping it
      blurs the box, which dismisses the keyboard, which moves everything.
      `test/web-page.test.ts`: *a phone's soft keyboard cannot steal the tap on send*.
- [x] What is in the composer survives a reload, and belongs to the tab that typed it: the header's
      reload button, the stale-page banner and a phone that discards a backgrounded tab all come
      back to the same text, and a second tab of the same address keeps its own. A draft belongs to
      its conversation too: a row of the list loads another one in the same tab, and the box there
      starts empty; `/new` starts with an empty box, and the draft waits in the conversation it was
      typed in (+ New conversation goes to another conversation, where the box is that conversation's own).
      `test/web-page.test.ts`: *a reload keeps what is in the composer, in that tab only*, *a draft
      typed in another conversation of this tab stays with that conversation*, */new starts with an
      empty, focused composer; the draft stays with the conversation it was typed in*.
- [x] The composer grows with what is typed into it, up to the ceiling the stylesheet declares, and
      comes back down when the text goes or is sent — a multi-line prompt is written and read at its
      own height rather than through a one-line slot. `test/web-page.test.ts`: *the composer grows
      with a multi-line prompt, and shrinks again*.

## What the feed shows

- [x] A conversation a terminal holds shows what the terminal wrote. The page reads it from the
      file, never by switching its own pi to it. The terminal says on its lease when a turn starts
      and ends, and the held line says "answering since 12:03" meanwhile; when the turn is over and
      the file holds a new message, the page reads it again once, with "your terminal answered" as
      the reason. A reload that starts while another one replays what it held draws each message
      once. The run cards saved in the conversation are drawn where they were written, after a
      reload too. A file over 32 MB is not read by the page; the page's pi answers it.
      `test/page-server.test.ts`: *a terminal-held conversation is read from its file, never
      by switching the page's pi, and read again once when the terminal's turn ends*; *a
      terminal-held conversation's run cards come back with its messages, in file order*; *a held
      conversation's file over 32 MB is not read in the always-on process*; *what a terminal added
      is found to hold a message when a large result comes after the message line starts*; *a
      pi-loops view is redacted and capped on the server before the page sees it*; *the page's pi's
      conversation comes back with its run cards in place, asked fresh each time*; *the page's pi's
      conversation over 32 MB is answered with its messages alone*. `test/web-page.test.ts`:
      *a held conversation read again shows its three run cards, and a card saved while the page
      looks is drawn as it lands*; *a run card in the transcript and replayed as it landed is drawn
      once, by its entry id*.
      `test/web-page.test.ts`: *a reload that starts while another replays what it held draws each
      message once, in order*; *the terminal's answer arrives as one numbered reread*; *while the
      terminal answers, the held line says since when*. `test/lease.test.ts`: *shouldReadAgain*.

- [x] Assistant text, thinking, tool calls, tool results, errors, and the end of a turn.
- [x] The conversation is what the conversation is for. A whole stretch of work — thinking and tool
      calls, interleaved as they arrive — is **one** row, closed: what is happening while it happens,
      what happened afterwards. The reply that follows it shares the row — its label and copy
      button sit in the summary, so "ASSISTANT" and "6 steps · thinking, bash" are one line, not
      two — and the stretch continues past the reply rather than being cut in two. One button in
      the header opens or closes every one of them. On a touch screen a message's copy button is
      44 px each way, taken from its margins, so its row is as tall as it was.
      `test/web-page.test.ts`: *a stretch of work is one row, and one button opens every one of
      them*, *a reply without work keeps its own label row*, *on a touch screen a message's copy
      button is 44 px each way, taken from its margins and not from the row*, *the work row's live line is cut in
      characters, not the units a string is counted in*.
- [x] Replies render as Markdown — headings, lists, quotes, rules, tables, inline code, fenced
      code, and http(s) links. Headings come in three levels, none smaller or fainter than body
      text, and an indented list item nests under the one above it.
      `test/web-page.test.ts`: *a reply's headings come in three levels and its indented list items
      nest*. Everything is escaped first: a reply is not trusted input, and a
      tool result quoted inside one is whatever some web page said. `test/web-page.test.ts`: *a
      reply is rendered as Markdown, and cannot smuggle markup through it*.
- [x] Terminal escape sequences are stripped rather than shown. Plenty of what reaches a session
      was written for a terminal. `test/web-page.test.ts`: *terminal escape codes do not reach the
      screen as text*.
- [x] Your own message appears once, whether the page drew it or pi echoed it back.
      `test/web-page.test.ts`: *your own message is drawn once*.
- [x] Text selection works, and is never destroyed by an update: the feed is appended to, never
      rebuilt. The cost of appending is that a missed event leaves a hole, so events are numbered
      and a gap reloads the transcript rather than drawing on top of one. A page that stops being
      told anything at all notices that from its own polling, rather than sitting there looking
      alive. `test/web-page.test.ts`: *a page that stops receiving events notices by itself*.
      `test/web-page.test.ts`: *a gap in the event stream reloads the conversation*.
- [x] While you are reading back through the conversation, an update never yanks the page — and
      never arrives silently either: there is a way back to the newest.
      `test/web-page.test.ts`: *an update while you are reading back does not yank the page, and the
      pill is the way back*.
- [x] Every block says when it happened: in a tooltip on a mouse, and written under the block on a
      touch screen, which has no hover to show a tooltip with. `test/web-page.test.ts`: *every block
      keeps its time where a touch screen can show it, not only in a tooltip* checks the time data and the CSS
      that puts it on its own line and right-aligns it for your messages.
- [x] Every message, tool call and result can be copied, including over plain http where the
      clipboard API is unavailable. The button waits for a hover on a mouse and is simply always
      there on a touch screen, which has no hover to wait for.
- [x] Tool results, an extension's messages and pi's dying words are capped, and every cap says how
      much was dropped — one helper for the three of them, because they used to report it three
      different ways and one of them not at all, so a result that stopped at 8000 characters looked
      like a result that ended there. The count and the cut are characters, not UTF-16 code units, so
      an astral character is counted once and a cut cannot end on half of one. `test/web-page.test.ts`:
      *a capped result counts characters, not the units a string is counted in*; `test/web.test.ts`:
      *pi's dying words are cut by characters, and the cut says how much it dropped*.
- [x] **You can see what the session made, not only read about it.** A picture in a reply is a
      picture — including one named in ordinary prose rather than as a link; a path is something to
      open; a page written into the reply has a preview; an image a tool returned is shown rather
      than dropped. `test/web-page.test.ts`: *a path written in prose becomes something to open*.
      Everything served that way is anchored inside the session's directory — and inside `$HOME`,
      because an agent asked to make something for a person leaves it where a person keeps things,
      but there only for the types one *looks* at, so a service-account key named like ordinary JSON
      is not previewed. Both roots exclude every dot segment and the directory holding the token.
      Restricted to file types worth showing, and sandboxed into an opaque origin — a page the model
      wrote can be looked at and cannot act.
      `test/web.test.ts`: *a file the session made can be looked at, and nothing else can*.
      `test/web-page.test.ts`: *a reply can show a picture*, *an image that came back from a tool*.
- [x] A tool call and what it returned are one block, and it starts closed. A tool that prints two
      hundred lines must not push the conversation off the screen to do it.
      `test/web-page.test.ts`: *a run of tool calls is one row, and the reply shares it*.
- [x] You are on the right in a bubble and the model is full-width prose: the shape says who is
      speaking before a word is read. Status lines are small, monospace and quiet — context, not
      conversation.
- [x] The conversation has a reading width. A line the width of a 27-inch monitor is not readable.
- [x] An empty conversation is a blank feed above a focused composer, whose placeholder says what
      to type; the first message is its first row. The composer has the focus on load (not on a
      phone, where it would open the keyboard), after + New conversation, and after a switch. An empty
      conversation offers no undo, compact or resume: there is nothing to act on yet.
      `test/web-page.test.ts`: *an empty conversation is a blank feed, and the first message is its
      first row*.

## Automation, which is the reason this project exists

- [x] **After an upgrade, the pause and its way out.** While the upgrade's pause holds, the line above
      the conversation says so in the words `pi-loops status` uses, with the pid of each older pi-loops it
      sees, and the pause ends by itself; a Resume pi-loops button ends it at once as `pi-loops resume`
      does, and a refusal (an older pi-loops still runs here) is said beside the button.
      `test/web-page.test.ts`: *[upgrade-hold] while the upgrade's pause holds, the page says so above the
      conversation with a Resume pi-loops button that posts /resume*; `test/page-server.test.ts`: *[upgrade-hold] the page's
      state says the upgrade's pause with the pids it sees, and only reads it; POST /resume refuses
      while pi-loops 0.22 still runs here, then ends it*.
- [x] Jobs, loops and rules: what they are, whether they are enabled, and what the last error was.
      A disabled card says `disabled` in words, as `/cron` does, as well as being drawn faint.
      `test/web-page.test.ts`: *a disabled job or rule says so in words, not only by being faint*.
- [x] A loop that failed three or more times in a row says `failing ×N` beside its schedule. Its
      repeated failures stay visible in the job status and do not appear under **Needs you**. The
      inbox says it at its top, above **Needs you**, with the loop's last error and **Open the loop**,
      and lights the Inbox dot and the tab title's dot, so an inbox with no card does not read as all
      clear. It goes with the next run that works (#464). The note and the counts of other projects are
      those of the project shown. `test/web-page.test.ts`: *[failing-note]*;
      J6 checks it at 390 px. The
      server decides which loops count, with the rule `/cron` and the Background view use
      (`src/job-health.ts`); the page only draws it. `test/web-page.test.ts`: *a failing loop stays
      visible in job status and is not listed under Needs you*;
      `test/page-server.test.ts`: *a loop's failure streak stays on its job status and is not
      included in GET /inbox*.
- [x] An inbox with no card, proposal, failing note or paused note says so in one line where its
      cards would be: *Nothing needs you. daily-digest is watching · next tomorrow 09:00.* One loop is
      named; more are counted, such as *2 loops and 1 rule are watching*, with the soonest next run. A
      project whose loops are all off says *Nothing needs you, and no loop here is on.* A project with
      none says *Nothing is watching yet. Use + Watch for… to start a loop.*, unless the starters show.
      The line is the project shown's, lights no dot, and goes when anything needs you (#484).
      `test/web-page.test.ts`: *[all-clear]*; J16 checks it at 1400 px and 390 px.
- [x] **What this project has is what this project has, and the rest is counted rather than
      dropped.** The store is machine-wide and this list is not, so a job made in another directory
      says so as a count — without it, a job somewhere else is indistinguishable from a job that is
      gone. Loops and rules are counted and labelled apart, each line counted as its command counts
      it: one number covering both agrees with neither command. The project picker above is the
      way there, and the rail then names the project it shows when that is not the conversation's
      (`web · not this conversation's project`), and hides this conversation's runtime and last
      check; the terminal's `/cron all` and `/triggers rules --all` list them. The Inbox shows
      "New in other projects" only when the project picker offers another project with open Inbox
      findings. The note appears below **Needs you** and before **News**. The Inbox dot also signals
      these findings when the local Inbox is quiet. The native project picker labels another project
      with an open finding `project · Open findings`. The selected option displays the project name.
      A project's name is its last folder, split on `\` as well as `/`, so a Windows path shows
      its folder too; two projects with one name add the folder above, as `web (a)`, and each
      option's tooltip is the whole path (#456).
      What counts as "this project" is what the extension says it is — symlinks resolved, `$HOME`
      too broad to be one — because a panel that disagrees with the command is worse than either.
      `test/web.test.ts`: *the panel and /cron agree about what this project is*.
      `test/web-page.test.ts`: *what the machine has that this project does not is counted, apart*;
      *[other-project attention] a raw outside count needs a selectable foreign finding*; *[project-name]
      the project picker names a project by its last folder on Windows and POSIX, and by its parent
      too when two share it (#456)*.
- [x] **A project known only by a new Inbox finding is offered, not dropped.** A loop removed or a
      session file gone leaves the finding's cwd as the project's only trace; the picker then lists
      it with no conversations, the same `· Open findings` label, and the **New in other projects**
      note reaches it. Its Inbox, **Mark project seen** and **Project actions** apply to it, and its conversation
      list is empty: a finding's cwd is a project, and nothing more is looked up. The whole
      machine's Inbox (no project resolves) offers no bulk dismissal: a clear with no project to name is
      the terminal's `/inbox clear --all`, and a press there failed with a message that named no
      project. `test/page-server.test.ts`: *GET /conversations identifies projects with open Inbox
      findings*;
      `test/web-page.test.ts`: *[clear] bulk dismissal lives in Project actions*.
- [x] **When each job runs next, whatever its schedule.** The page used to work this out itself and
      understood only `every <interval>`, so a job on `0 9 * * *` — the first example in the
      README — showed nothing. A second cron parser in a page with no dependencies was the wrong
      fix: pi-loops has the evaluator, and the page's server asks it for each job when the page asks
      for its state, so no file is in between. Another
      conversation's plain job is marked as `/cron` marks it, from the same function: open in a
      terminal, in the page, in the background, or resume it to run. A time that has already passed is
      shown as no next run rather than as a past one, a job that is disabled or belongs to another
      machine is not promised one, and a next run that is not today says which day it is.
      `test/schedule.test.ts`: *nextRunStamp finds the next cron time strictly after now*.
      `test/web.test.ts`: *the panel shows each job's next run from the job itself, with no file between*.
      `test/web-page.test.ts`: *a next run in April does not render as a time of day*.
- [x] The name of a job is never abbreviated: it is what `/cron set <name> …` takes, so a clipped
      one is a name you cannot act on. It wraps; the schedule beside it does not break in half.
- [x] **The whole prompt, condition and action are one click away, and a last error is one line
      when closed and whole when open.** They used to be cut — a job's prompt at ninety characters,
      a rule's condition and action at eighty, the error at one hundred and twenty — with no way to
      see the rest, which made the panel a place where things looked shorter than they were. Each
      card is a `<details>` now: closed, a two-line preview and, for a failing job, a one-line error
      hint; open, the whole text and the fields the terminal's `/cron` line has. What is shown in
      full is masked with the same secret patterns as the stderr tail, and a card keeps its open or
      closed state across the panel's eight-second redraw. The redraw mints new elements for every
      card, and the focus crosses over with them: the keyboard on a card's verb or its summary is
      on the replacement element after the redraw, not dropped to the page.
      `test/web-page.test.ts`: *a job's whole prompt is one click away, and stays open across a
      redraw*; *a rule's condition and action are shown in full*; *a job with a last error says so
      before it is opened*; *the focus on a loop card's button survives the panel's redraw, on the
      replacement element*.
      `test/web.test.ts`: *a key in a job's prompt does not reach the page*.
- [x] Run a job now. `test/web.test.ts`: *the run button sends pi the job's run command, and refuses an
      id it cannot use*.
- [x] **Stop this run** on a loop row that is running, with an inline confirm in the row (*Stop this
      run of pr-watch? Its notes are not updated. The next run happens on schedule.*, or *It will not
      run again by itself.* for a one-shot) and two buttons, **Stop it** and **Keep running**.
      When the same loop also has a waiting run, both stop controls say *The waiting run stays in the queue.*
      The waiting row explains why it cannot start even when other jobs can run. No
      dialog and no key handler: closing the confirm by any means sends nothing (Keep running, or a
      click anywhere outside the row), and the 8-second redraw keeps it open. Stop this run is shown
      only for a run pi-loops in the background holds. Stop it posts the run's whole id to
      `POST /loops/stop`, which starts no pi; the row says *stopping…*, then *Stopped by you.* when
      the run's record says a person stopped it, *The run ended.* when it ended some other way first,
      *stopping is taking longer than usual* after 8 seconds, or *It finished before the stop reached
      it.*; a run that ends while the confirm is open says *This run has finished.* The waiting
      page's Stop it takes the same path. At 390 px the buttons stack at full width.
      `test/web-page.test.ts`: *a running loop row has Stop this run; the confirm opens inline,
      survives a redraw, and Keep running closes it with nothing sent*; *Stop it posts the whole run id
      to /loops/stop; the row says stopping, then stopped by you once the run is gone*; *a run that
      ends while its confirm is open says so; a stop that came too late says the run finished first*;
      *the loop row's confirm is built around clicks only, and at 390 px its buttons stack at full
      width and at least 32 px tall*; *a click anywhere outside the loop row closes its confirm and sends
      nothing; a running row says running once*; `test/page-server.test.ts`: *POST /loops/stop: the whole run id
      goes to pi-loops, which answers at once; a run that already ended says finished*; *the waiting page's Stop it goes through the same stop as a loop row's, as
      the page's*; *a loop row carries its run, its signal and one suggestion; apply writes one patch
      and a cron_control_plane row, Keep only the kept key, a stale key is 409* (Stop only for a run
      pi-loops holds); *the loop
      routes take the checks every POST takes, a 1 KB body, exactly their fields, and whole ids;
      nothing refused writes or starts a pi*. *Stop it posts the whole run id to /loops/stop…* also
      checks *The run ended.* when the record does not say a person stopped it.
- [x] A loop row shows its worth when it is not zero, only the parts that are not (*6 findings in 30
      days · 6 dismissed · no findings in the last 12 runs*, in words and not `/cron`'s *quiet ×12*
      mark, #459), and at
      most one suggestion, **Run hourly instead** or **Pause**, with **Keep**. Nothing applies itself.
      Applying posts the loop's id and the suggestion's key to `POST /loops/tune`; the server works
      the suggestion out again and refuses a key it would not suggest now, and applying writes a
      `cron_control_plane` audit row. Keep changes nothing but the loop's memory of the answer, and the
      suggestion stays dismissed. `test/web-page.test.ts`: *a loop row shows its 30-day signal and
      one suggestion; Keep and the suggestion post only the job, the key and the choice*; *right
      after Apply the row's next run and the note say one time, in one format, and the note is set
      apart from the signal*; *a loop row's next run is the one in its state: a suggestion's answer
      does not stand in for it*; *a
      suggestion that changed under the page says so instead of acting; nothing applies itself*;
      `test/page-server.test.ts`: *a loop row carries its run, its signal and one suggestion; apply
      writes one patch and a cron_control_plane row, Keep only the kept key, a stale key is 409*; *a
      loop whose findings were all dismissed is offered Pause, and applying it turns the loop off*;
      `test/job-tune.test.ts`.
- [x] A loop that is on has **Pause** in its open card; a loop a person turned off has **Resume** on
      its row and **Run once** in its open card; a proposal has neither, nor **Run**: its row has
      **Answer**, which goes to its card (#443, #465). Resume and Pause post `POST /loops/state`, which does
      what `/cron disable` and `/cron enable` do and writes a `cron_control_plane` row.
      `test/web-page.test.ts`: *a loop card offers Pause or Resume except for a proposal; each posts
      its enabled state*; *[loop-verbs] a loop row's verb follows its state: run when it is on,
      Resume first with Run once in its body when a person turned it off, and Answer for a proposal
      nobody said yes to (#443, #465)*; `test/page-server.test.ts`: *[page-pause] POST /loops/state {jobId,
      enabled} pauses and resumes a loop as /cron disable and /cron enable do, behind the token*;
      `test/job-tune.test.ts`.
- [x] Deleting a loop is the terminal's, and the card's body says so: *Delete it from your terminal:
      `/cron remove <name>`*, the loop's own name in the command — the web deletes nothing, and the
      signpost is the same pattern the starter cards use when a terminal holds the conversation.
      `test/web-page.test.ts`: *a loop card's body says where deleting it lives, with its own name in
      the command*.
- [x] A rule that waits for a path says so on its row: *waits for ~/build.done · next look 09:22 · no
      model call until the file exists*. `test/web-page.test.ts`: *a rule that waits for a path says
      what it waits for and when it looks next*; `test/page-server.test.ts`: *a rule that waits for a
      path says so on its row, with the next look from the process that checks rules*.
- [x] A rule's row carries the one management a rule has: **Pause** when it is on, **Resume** when a
      person turned it off, **Answer** for a proposal — as a loop's verb follows its state (#443),
      since the web deletes nothing. Pause and Resume post `POST /rules/state`, which does what
      `/triggers disable` and `/triggers enable` do. The result, or why the press was refused, shows
      on the row, where a closed card still shows it.
      `test/web-page.test.ts`: *a rule card offers Pause or Resume except for a proposal; each posts
      its enabled state to /rules/state*; *a refused Pause on a rule row says why in the row itself,
      where a closed card still shows it*; `test/page-server.test.ts`: *[rule-pause] POST /rules/state
      {ruleId, enabled} pauses and resumes a rule as /triggers disable and /triggers enable do,
      behind the token*.
- [x] The inbox as cards above the conversations, read as one block: decisions under **Needs you**, each with
      **Waiting on** and **If you don't** when the loop said them, then news under **News**, then
      **Handled**; the conversations come after the inbox, and the starters last (while they are not in
      the first run, below). The Inbox, conversation rows, the Loops rail and its actions, Today, the
      failing-loop and paused notes, and home's Loops line follow the selected project. Starters show only
      for the open conversation's project. Opening a conversation, or its Chat, moves the picker to its
      project (#473). Switching projects clears the prior view at once. The page uses responses from the current
      selection. A local receipt stays in the Inbox where you acted on it.
      `test/web-page.test.ts`: *switching Inbox projects clears old cards and ignores delayed list responses*,
      *switching Inbox projects keeps a local receipt in its response project*; the *[one-scope]* tests;
      journey J15. Needs you and News read
      the newest first, as a feed does: a thread by its
      latest listed card, so a new reply brings its thread up, and a thread's replies stay under its
      root, the oldest first. Handled also shows the newest cards first by the time they were filed. The terminal and `pi-loops inbox list` keep the oldest first, the newest
      next to the prompt. A card has a line of where it came from (its loop or rule) only when the list holds more than one loop's findings; no card says who acts on a yes. **Open the run** is there only when the finding has a run this page can read
      (`test/page-server.test.ts`: *See the run is offered only for a transcript the server would read*), and a card keeps it after it is
      answered: reading the run is not an answer, and the handled card is where the person looks for what became of it
      (`test/web-page.test.ts`: *a handled card keeps its Open the run: reading the transcript is not an answer*).
      Every card carries its finding's whole id; no button names a position. Past fifty, the oldest
      cards are left out and **+ N older** says how many, at the end of News (`test/inbox-card.test.ts`: *newestCards
      keeps decisions first and leaves out the oldest of each group*). `test/web-page.test.ts`:
      *the inbox shows decisions before news, each row only with a value, and a card names where it came
      from only when there is more than one loop, and no card says who acts on a yes*. `test/page-server.test.ts`: *GET /inbox: one project's cards, decisions first,
      fifty at most, a torn line left out, and starts no pi*; `test/web-page.test.ts`: *the list reads
      the inbox as one block, what needs you, then news and what was handled, then the conversations,
      and the starters last*.
- [x] Every group label of the list is a heading: **Needs you**, **News**, **Handled**,
      **Conversations** and **Start with a loop** are level 3, **Today** and **Earlier** level 4, so a
      screen reader moves between them. **Start with a loop** is drawn only while the starters are in
      the list; in the first run the section's own level-2 heading replaces it. Section headings
      use the larger heading size. Date headings stay small. `test/web-page.test.ts`: *every
      group label of the list is a heading: Needs you, News, Handled and Start with a loop are h3,
      with the same words*; *the list shows this project's conversations under a Conversations
      heading, grouped Today and Earlier when both are there, with the open one marked, and each row
      is its address*.
- [x] A news card whose text is longer than 180 characters shows a three-line preview, except at
      home on a wider window, where it has the conversation's measure and is read whole (#442). A native
      **Read more** control appears only when the preview clips; **Show less** closes it. The open
      state and focus survive a list redraw, and a resize that hides the control moves focus to the
      card. The paragraph stays selectable and is not a keyboard stop. A decision's rows and a
      question's command are never cut.
      `test/web-page.test.ts`: *a clipped news preview has a measured reading disclosure that keeps
      its state and focus*.
- [x] **Yes, do it** on a decision and **Ask pi to investigate** on news are a person's yes, on the card,
      sent at the press (see Confirmations):
      the run that reported the finding picks it up in the background, and the card says so in the
      terminal's words — "issue-triage picks this up in the run that reported it, in the background." —
      because the lane drains answers on its tick and a yes is not running yet when the line arrives
      (or that the run's transcript is gone, so the loop starts from the finding's text). A yes on a finding with no lane says why nothing runs:
      "Not run (the loop was removed)". A second yes, from this page, another page, a terminal or a
      shell, is refused with what it found. `test/web-page.test.ts`: *Yes posts the finding's id and
      this conversation, nothing else, and says it runs in the background*. `test/page-server.test.ts`:
      *a yes from the page queues one answer row in the loop's lane and says who picks it up,
      in the run that reported it; a second yes from any surface is refused with the
      state it found*; *a yes on a finding with no lane is not run: its answer says why and a news
      finding says so, in the same rewrite, and no row is queued*.
- [x] A loop row's 30-day line and the loop's one-time notes under it are sentences, 13 px. Times,
      tags and labels stay 11 px. `test/web-page.test.ts`: *sentences on a card and a loop row are
      13 px, and marks stay 11 px*.
- [x] The Loops pane lists loops, rules and the shared automation queue. the list's cards say what is in the
      inbox. The desktop rail and the phone's tab bar call the list **Inbox**, with the same tray
      icon. `test/web-page.test.ts`: *the Loops pane lists loops: no inbox count and no summary
      line, and its rail button says Inbox for the list*.
- [x] **Run** on a waiting loop keeps its place and run ID. Its position line confirms one result
      in Chat for the conversation that asked. Further clicks refresh the position without another
      chat notice. `/cron run` also joins the wait and prints the position.
      `test/web-page.test.ts` checks *the waiting line only promises a card for this chat and this request*.
      `test/journey/journeys/j09-stop.mjs` checks repeated clicks and cancellation.
- [x] The Loops rail shows **Automation queue** beside the conversation queue, with separate running
      and waiting counts, source, age, position, shortened run id and cancel controls for waiting
      automation. **Stop this run** uses the same confirmation and route as the loop card. The queue
      stays visible even when a project has no loops. Clearing the conversation skips automation.
      The Background view and `/background.json` expose the same machine-wide state.
      `test/journey/journeys/j09-stop.mjs` checks reload, keyboard use, phone width and cancellation.
      `test/page-server.test.ts`: *the Background view names the automation queue separately from
      conversation activity*; `test/page-server.test.ts`: *automation listing exposes the shared
      RunQueue and its cancel route only removes waiting work*.
- [x] A dot, never a count (PRODUCT.md principle 6), shared by the rail's and the tab bar's **Inbox**,
      is drawn in amber. The accessible name follows the first matching state in this order.
      A local decision, a failing loop, or loops and checks that cannot run (the upgrade's pause, or
      pi-loops not running) says "Inbox, needs attention". A local **New since you last
      looked** line says "Inbox, something new". An open finding in another project that the project picker
      offers says "Inbox, new in other projects". With all three quiet, it says "Inbox" and hides the dot.
      **Mark project seen** removes the local new line. The rail's **Inbox** starts at the top. If there is
      inbox content, the next Tab
      reaches the first available action in the list. With an empty inbox, the control focuses the
      open conversation row without scrolling to it. `test/web-page.test.ts`: *the rail's and the tab bar's Inbox
      carry a dot, not a count, while Needs you has a card or a New since you last looked line shows,
      and say so to a screen reader*; *[other-project attention] the shared Inbox dot follows local
      priority and the cue leads News*; *the rail's Inbox puts the keyboard on the rows and shows the list
      from its top, where the inbox is*; *the rail's Inbox focuses its list when it contains cards*.
- [x] A secondary button's label is its own ink (`--btn-ink`), 7:1 or more on a card and on the
      paper in both themes, so a control does not read as a caption. `test/web-page.test.ts`: *a
      secondary button's label reads at 7:1 on a card and on the paper in both themes, darker than
      label text*.
- [x] Every loop row is ▸, its name and schedule, and its verb (**Run**, or **Resume** for a loop
      turned off) on its first line; a long name moves the schedule under it, never ▸ or the verb
      onto a line of their own. In a pane of loops, the plain
      job is the one marked: its schedule ends `· in its conversation`.
      `test/web-page.test.ts`: *a loop row is its name, schedule and run on one line; the 30-day
      line only when it is not zero*.
- [x] **No…** on a decision and **Dismiss…** on news open a form on the card: the reasons as buttons, of which one or
       none is pressed (a decision's **No…** offers `Wrong call`, `Not now`, `I'll do it myself`,
       `Not needed`; a finding's **Dismiss…** and a question's **No…** offer `Not a bug`,
       `Already fixed`, `Duplicate`, `Too noisy`, `Not now`), a **Comment** box shown from the start,
       **Submit** and **Cancel**. Both are optional: Submit with neither is a silent dismiss. An
       option and a comment go as one reason, `<option>: <comment>`, and the comment holds what fits
       beside the longest option in 500 characters. The button that opens the form says whether it
       is open (`aria-expanded`). The focus goes to the first reason; Enter in the comment submits
       (not while an input method is composing, by the composer's rule); Esc or **Cancel** closes the
       form, sends nothing and gives the focus back to the button that opened it. The answer is sent
       at Submit, and the card then says who hears it. `test/web-page.test.ts`: *[form] Dismiss… and
       No… open one form: the reasons, a comment box, Submit and Cancel, shown at once, with the
       focus on the first reason*; *[form] Submit with nothing chosen and nothing typed dismisses with
       no reason, at the press*; *[form] one reason at a time: pressing another moves the choice,
       pressing the chosen one clears it, and nothing is sent before Submit*; *[form] a reason and a
       comment go as one reason, the reason, a colon and the comment; a comment alone goes as typed;
       the comment holds what fits beside the longest reason in 500 characters*; *[form] Enter in the
       comment box submits, but not the Enter an input method is still using; Esc or Cancel closes the
       form, sends nothing, and gives the focus back to Dismiss… or No…*; *a decision's No… offers the
       decision's reasons, not a finding's; Wrong call is posted at Submit and says it goes to the
       loop's next run*. `test/page-server.test.ts`: *a dismiss from the page stores the reason for
       the loop's next run and says so; past 500 characters it is refused*; *GET /inbox: one project's
       cards, decisions first, fifty at most, a torn line left out, and starts no pi*.
       `test/inbox-card.test.ts`: *a dismiss tells the loop's next run, nobody, or says nothing*.
- [x] What came since anyone looked at this project, in the terminal or here, is marked where you
      meet it: a thin **New since you last looked** line above the new cards at the top of
      Needs you and of News, never in Handled, and no count. New uses the same window as the
      terminal's session-start line: filed after the project's cursor and not after the answer's
      time, or in the last day with no cursor. A thread is new when its root or a listed reply is.
      Failing loops follow the decisions and remain outside the line. Only the first line carries
      **Mark project seen**. A closed News folds only cards seen before, the oldest, under **Show N
      older** at its end. The new cards always show. **Show N older** moves focus to the first
      card it reveals and keeps focus there across redraws. An automatic refresh restores focus
      on the same control without scrolling, including on **Show N older** and a news card's
      **Read more** or **Show less** button. If the **Show N older** button disappears, focus moves to the Inbox list. While you read
      a scrolled list, refresh keeps the first visible card that still exists in place. At the top,
      the newest result appears first.
      The list stays at the top on load when it has a decision, a failing loop, a new line or the
      "New in other projects" note. The open conversation row can scroll into view after the Inbox
      response settles if there is no such item, the person has not scrolled and no row has the
      focus.
      J6 checks this at 390 px in *the new line on a phone*. `test/web-page.test.ts`: *[new line]
      a card filed after the cursor*; *[new line] a listed reply filed since the cursor*; *[new
      line] under a closed News*; *[new line] the line's style*; *[new line] the conversation row
      waits for inbox attention*.
      `test/away-agree.test.ts`: *the terminal's helper and the page's GET /inbox give the same away
      summary from the same files*. `test/page-server.test.ts`: *GET /inbox carries the project's
      away summary, counted as the terminal counts it*.
- [x] **Mark project seen** at the first line's end moves that project's cursor to the answer's time and
      clears the terminal's next session-start line too. Each project tracks its own request and
      any refusal. After switching projects, a late reply updates the project that sent it.
      The findings stay open (not handled) and the cards stay. It says Marking… while it is out, and
      a refused mark keeps the line and says why under it. On this page, visible News stays expanded
      and News already under Show older stays folded. The focus stays on Mark project seen while it is out,
      and stays in the list after. `test/web-page.test.ts`: *[new line] Mark project seen posts*; *[new
      line] a refused Mark project seen*; *[new line] Mark project seen belongs to its project*.
      `test/page-server.test.ts`: *POST /inbox/seen takes the checks every POST takes, a 512-byte
      body, a known project and a time not in the future, and writes only seen.json*.
- [x] **Project actions** beside the project picker offers **Dismiss open findings in this project**.
      It dismisses the selected project's new findings, including folded cards. Tool approvals stay
      open. The action shows the result or the reason for a refusal. The reading list has no bulk
      dismissal button. See the project dismissal checks in `test/web-page.test.ts` and
      *POST /inbox/clear dismisses the shown project's new findings* in `test/page-server.test.ts`.
- [x] A project with no loop and no rule offers three starters (daily-digest, pr-watch,
      changelog-draft), each its name, its recipe's `line`
      (one sentence of at most twelve words; its summary when it has none), whole, and **Add**, a
      secondary button. Only for the open conversation's project, since Add installs there.
      `test/web-page.test.ts`: *a starter's line shows whole, never cut, and a starter that costs
      nothing shows no cost*; *[first run] an empty conversation in a project with no loop shows what
      a loop is, the starters and Describe your own…, in the conversation's place*. `test/recipe.test.ts`: *every packaged recipe says what it does in one
      sentence of at most twelve words*; *a starter carries its line whole, and a recipe without one
      carries its summary*. `test/page-server.test.ts`: *GET /inbox offers three starters, in the design's
      order, only for the open conversation's project and only while it has no loop and no rule*.
- [x] **Add** sends `/recipe add <name> --level report` to this conversation's pi, exactly what a
      person may type in the composer, and the wizard's questions are this page's dialogs. The
      prompt's return is the queueing, not the install: the wizard then runs for minutes, so Add
      stays inert for the page session once the prompt is accepted, with the line that the install's
      questions are in the conversation — a second press would send the whole handoff again (#782).
      Closing a dialog installs nothing, and the retry is the reload. A refusal says why and frees
      Add at once, since nothing was queued. In a conversation a terminal
      holds, Add is replaced by the terminal command, with **Copy**. `test/web-page.test.ts`: *an
      empty project shows three starters, each its name, one line and Add, and Add runs the wizard
      with the constant command*; *a starter the pi refuses says why; a terminal-held conversation shows
      the terminal command instead of Add*.
- [x] The first run: while the open conversation has no message and the starters are offered, the
      conversation's place shows **Loops work while you are away**, one sentence on what a loop is,
      the starters in a grid (one column on a phone, up to three across), and a secondary
      **Describe your own…** that opens the Watch for… box. The starters are one element with two
      homes: here, and otherwise last in the list. The first message, from this page or any other
      window, hides it and puts the starters back in the list; an error or a notice of the page's
      own (a message pi refused, a model it could not switch to) is not a message and leaves it. `test/web-page.test.ts`: *[first run]
      an empty conversation in a project with no loop shows what a loop is, the starters and Describe
      your own…, in the conversation's place*; *[first run] the first message, a conversation with
      messages or no starter hides the first run, and the starters go back to the end of the list;
      an error row does not*.
- [x] In the list, where the starters are a new project's whole inbox, they carry the feed's mental
      model in one line — *When your loops find something or need you, it lands here.* — since nothing
      else says what the inbox is for while there are no loops to show it. The first run's own
      paragraph says it in the conversation, so the line is the list's only.
      `test/web-page.test.ts`: *[first run] at home the starters are in the list, where home shows
      them, and they go back to the conversation's place in Chat*.
- [x] An open form keeps its chosen reason, its comment, the comment's selection and the focus when
       the list is drawn again (the poll, or an action on another card), and closing it with **Cancel**,
       Esc or **No…** keeps them for when it is opened again. `test/web-page.test.ts`: *an open form keeps its reason, comment and selection across redraws; focus follows the card's answer*.
- [x] A finding another page or a terminal handled first says so, and a post that failed keeps its
      buttons. `test/web-page.test.ts`: *a finding another page already handled says so; a failed
      post keeps the buttons*.
- [x] A finding's text is shown as text: HTML in it makes no element. `test/web-page.test.ts`: *a
      finding's HTML is shown as text and creates no element*.
- [x] **Open the run** opens the run's transcript read-only, folded and redacted, and its close
      button closes it.
      `test/web-page.test.ts`: *Open the run opens the run's lines read-only, as text*.
      `test/page-server.test.ts`: *See the run reads a run's transcript under sessions/ and nothing
      else*.
- [x] On a phone, inbox buttons, a form's reasons and its comment box are at least 32 px tall (40 px
       on a touch screen), and a card wraps rather than scroll sideways. J3 measures the open form in
       the inbox pane on a phone and checks the comment font is 18 px; `test/web-page.test.ts` pins
       the rules: *inbox card buttons, reasons and the comment box are at least 32 px tall (40 on a
       touch screen), and the card wraps rather than scroll sideways*. On a touch screen the Loops
       pane's summaries, ⋯, the watch examples, a today row that opens a card and the status bar's link
       are at least 44 px (40 for the row). `test/web-page.test.ts`: *on a touch screen the summaries,
       ⋯, the watch examples, a today row that opens a card and the status link are thumb-sized*.
- [x] A yes's card follows the server under **Handled**: the line of its answer's state (design
      6.1: "Waiting to run", with why when its lane is blocked; "Running"; "Done · <the run's
      summary>"; "Started and did not finish (<why>)."; "Not run (<why>)"; "Cancelled. The question
      is open again"), for every answer that is open and every one that ended within a day; the
      list's and the panel's counts are asked for again with it. A disabled button looks disabled
      and does not change on hover. `test/web-page.test.ts`: *a yes's card follows the server: the
      line of its answer's state, as it moves; the counts are asked for again at once*; *a disabled
      card button looks disabled, and a disabled button does not change on hover*.
      `test/page-server.test.ts`: *GET /inbox lists the project's answers with design 6.1's line,
      and Cancel only while one waits*.
- [x] **Handled** is closed when the page loads: its heading is a button (`aria-expanded`), and a
      settled card is out of sight until it is pressed. A card that is still live stays in sight: a
      yes that can be cancelled, a card acted on in this page in the last minute, and a card whose
      thread has an open card. Open stays open across the list's redraw, and the toggle keeps the
      focus when it is pressed and when the list is drawn again. `test/web-page.test.ts`:
      *Handled is closed on load: a settled card hides, a yes that can be cancelled stays, and the
      toggle shows the rest across a redraw*; *under a closed Handled, a card acted on in this page
      stays for a minute, then folds away*; *under a closed Handled, a card acted on here and not
      drawn above stays for a minute, then folds away, or is gone when the server lists it nowhere*;
      *under a closed Handled, a thread whose reply is still new stays in sight, and a settled thread
      folds*; *the Handled toggle keeps the focus when it is pressed and when the list is drawn
      again*.
- [x] **Cancel** on a yes that waits to run takes it back, and the same card is open
      again with its Yes and No. Opening **No…** hides the cancellation message while the form is
      open. A new error from **Submit** still appears. The page gives a reason if the answer started
      or ended ("It has already started: stop it instead.", "It has already ended."). A running answer is stopped with Stop, as
      any run is. The form's own **Cancel** closes the form and sends nothing; the two are never on one
      card at once.
      `test/web-page.test.ts`: *Cancel on a yes that waits posts the finding's id; the
      same card is open again with its buttons; one too late says why*. `test/page-server.test.ts`: *a cancel from the
      page opens the question again; one that started or ended is refused in design 6.2's words*.
- [x] **No…** on a question says that the run is told and the command is refused for 14 days ("You
      said no. <loop> is told on its next run, and the same command is refused for 14 days."), and a
      question from a conversation is told by a row in it, which names the command and the reason the
      person gave (design 6.4). `test/page-server.test.ts`: *a no to a question from a conversation
      dismisses it with its reason, tells the conversation by its row, and says so*;
      `test/ask-pure.test.ts`: *[6.4] the no a conversation reads names the command and the person's
      reason, as design 6.4 writes it*.
- [x] **Yes, run it once** on a question that a conversation's scheduled turn asked says "Approved.
      It runs in this conversation after the current turn." (design 6.4) while a window has that
      conversation open; otherwise it says "Waiting to run". The card then follows the server under
      **Handled**. `test/inbox-card.test.ts`: *[6.4] a yes from the page to a question a
      conversation's turn asked says it runs in that conversation after the current turn, only while
      a window has the conversation open*; `test/page-server.test.ts`: *GET /inbox says a yes to a
      conversation's question runs after the current turn only while a window has that conversation
      open*.
- [x] A tool approval that waits is marked before its text is read: a **Risky command** label
      beside its headline, a red edge, and "Yes runs this command once, as written." It is listed
      before the other decisions under **Needs you**, newest first among them. **Yes, run it once**
      stays one click. A call with no command, such as `cron_remove`, is a **Risky action** instead:
      "Yes allows this action once, as written." and **Yes, allow it once** (#477).
      `test/web-page.test.ts`: *[risky] a tool approval that waits is marked Risky
      command and listed before newer ordinary decisions; Yes stays one click (#466)*; *[risky-action]
      a control-plane approval with no command is a Risky action that Yes allows once; a command keeps
      Risky command and run (#477)*.
- [x] A question, its answer and its news are one thread: a news finding with `re` (a `not-run` or
      an `outcome`) is drawn right under its root's card, in the root's group, and not in **News**
      too; one whose root is not listed is a card of its own. The reply is indented 16 px from
      its root. `test/web-page.test.ts`: *[thread] a news finding with re is drawn right under its
      root's card, in the root's group, once; one whose root is not listed is a card of its own*.
- [x] A question's card is drawn from the question's own fields, never cut from its text: the
      headline names who asks ("nightly asks to run a command"), the command is under it, whole and
      as written in the page's monospace face, in a field of its own with no label, then **Why it
      asks** and “The run continued without this action.” The card offers **Yes, run it once**, **No…** and
      **Open the run** (design 6.1). A command that holds `· waits:` cannot make the headline another
      command. `test/web-page.test.ts`: *a question's card shows its command whole, as written, in a
      field of its own, and its headline names who asks*; *[6.1] a question's card reads as design
      6.1: who asks, the command under it with no label, Why it asks, and Yes, run it once, No… and
      Open the run*; `test/page-server.test.ts`: *GET /inbox draws a
      question's card from its ask: the command whole in its own field, and the headline names who
      asks*; `test/inbox-card.test.ts`: *a question's card is drawn from its ask: the command whole in
      its own field and on its own line, and the headline names who asks*.
- [x] The today line lives in the Loops pane. It says what today cost and whether each loop's and
      rule's latest run is ok: "Today: $0.35 · all ok", or "Today: $0.35 · issue-triage failed" in
      red while issue-triage's latest run failed; a loop that ran fine since is not named: the line
      says "all ok now", and its failed run stays a red row of the opened list. The line counts nothing: the runs are rows of
      the opened list. Today is the project shown's (#473). When the answer omits some of today's
      items, the spend carries a `+`. When
      nothing ran, it says "Nothing ran today yet." Failures are named newest first, as text, up to
      three names, then "+1 more". While today's spend has reached `[limits] daily_budget_usd`
      (`attention.budget` of `GET /activity`), the line says "dispatching is paused until tomorrow"
      in red in place of "all ok", after any failures. An opened row of a run that was stopped with a
      reason gives the reason, so a budget stop names the cap; a bare abort says "stopped".
      `test/web-page.test.ts`: *[budget] a day the daily budget paused says so on the today line,
      and its stopped row says why*. The full summary wraps naturally at narrow widths; opening with the
      keyboard keeps focus on the disclosure, and refresh keeps the focused activity link and list
      scroll position, returning focus to the disclosure if that row disappears. The line appears when the project has a stateful loop or rule;
      activity from a removed loop still shows its line. Open it for each loop run and matched or
      failed rule check from the last day, newest first, at most 100. Consecutive failures of one loop
      with the same displayed error summary share one row with a count and each run's time and details.
      Summaries are redacted, reduced to one line and limited to 160 characters. Runs with an Inbox
      link keep their own row. `test/web-page.test.ts`: *Today groups adjacent failures without hiding
      run details or Inbox links*. A run carded in this
      conversation says `in chat`, whatever project is shown; a removed loop says `(removed)`; rule
      rows name their condition
      and point to their card. An activity row opens an available finding in its project and
      unfolds its card when needed, including a handled reply under folded older News. The picker
      stays on the project shown.
      `test/web-page.test.ts`: *the Loops activity row unfolds an older News finding and focuses its
      exact card*; *the Loops activity row reveals a handled reply under folded News*; *the Loops
      activity row reveals its card in closed Handled*; *the Loops activity row opens its finding in
      the project shown and focuses that card*;
      *the Loops activity row drops a delayed result after a newer project selection*. The row
      reads the Inbox once if it has not received the result yet. `test/web-page.test.ts`:
      *the Loops activity row refreshes an Inbox that has not seen its finding*. Pinned-model
      fallbacks are shown in the row. The rule rows come from
      the last 256 KB of the trigger audit, which can hold less than a day when checks write long
      summaries. All text is drawn as text. `test/web-page.test.ts`: *the Loops pane's today line
      opens to list every run and rule result as text*; *the Loops pane's today line says what today
      cost and whether each loop's latest run is ok*; *the Loops pane's today line names each loop
      whose latest run failed, newest first, and not one that ran fine since*; *removed-loop activity
      still has a today line with no current loop or rule*; *a project with no loop, rule or activity
      has no today line*; *the strip draws 96 items open within 200 ms*; *the strip says in chat only for a carded run of
      the conversation on the screen*; *[run-warning-visible] a strip row says the run fell back from
      its pinned model*. `test/page-server.test.ts`: *GET /activity: one project's runs and rule
      results*. `test/activity.test.ts`: *five runs of a loop are five items*.
- [x] On a phone the today line wraps as needed and the open rows scroll vertically without
      sideways scrolling. On a touch screen its head is at least 44 px and grows when its words wrap;
      the Loops pane scrolls as one page. A row's whole text wraps on the desk too; nothing is cut.
      A row that leads to a card is in the Tab order and opens it on Enter. `test/web-page.test.ts`:
      *the Loops pane's today line wraps and its rows do not scroll sideways on a phone*; *a today row
      that leads to a card takes the focus and opens the Inbox on Enter*. J4 checks at least 44 px on a coarse pointer;
      on a fine pointer it checks that the head is visible and the page does not scroll sideways.
- [x] The tab title has a dot while the project shown has a new decision or other new
      finding, and no number: `• pi-loops`, else `pi-loops`. A finding with no project marks every
      project, as the inbox lists it; a conversation in no project known is marked by nothing and gets
      no today rows. An installed page shows a badge with no number at the same time, and clears it
      with the dot. `test/web-page.test.ts`: *the tab title has a dot while this project has a new
      decision or news, and the app badge is a flag, never a count*. `test/activity.test.ts`: *a
      finding with no cwd is counted in the title of every project, as the inbox lists it*; *a
      conversation in no project known is told nothing of any project*.
- [x] Notifications, off until switched on in the session menu, fire only while the tab is hidden:
      a new pending decision anywhere on the machine. Never for runs, news, a rule result, repeated
      failures or the daily budget; never in a visible tab or for what was there when the page loaded.
      Each fires once. Permission is asked only from the switch. Clicking a notification
      opens its project in the Inbox and focuses the card. If the project is unavailable, the current
      project stays selected. If the card is unavailable, the Inbox list receives focus. On plain http
      (a phone over a tailnet without
      https) the switch says it needs https or localhost. The page asks on its eight-second poll, which
      a browser slows to about once a minute in a hidden tab, so a notification can be up to a minute late.
      `test/web-page.test.ts`: *notifications fire only for new decisions while the tab is hidden and
      switched on*; *a decision
      notification opens its project's exact Inbox finding*; *a decision notification refreshes stale
      project choices before routing*; *a decision notification for a removed project leaves Inbox
      on the current project*; *a decision notification arriving late does not
      take focus after the person changes pane*; *on plain http the notification switch says it needs
      https or localhost and does nothing*.
- [x] A rule result's card names the rule's condition on its origin line, and its headline is what
      the check said after its `matched <rule-id>`. `test/web-page.test.ts`: *a rule result's card
      names its rule's condition on the origin line*. `test/inbox-card.test.ts`: *a rule result's
      card names the rule's condition, redacted and clipped*; *a rule result's headline is what the
      check said after its `matched <rule-id>` token*.
- [x] While nothing runs loops, a loop's card promises no next run and says `paused: <why>`, and
      the status bar names the reason. `test/web.test.ts`: *with nothing running loops, the panel
      promises no next run, says paused, and still shows the last check*.
- [x] Every time on the page is in one format, the terminal's 24-hour words ("15:05", "yesterday
      15:05", "tomorrow 09:00", "Apr 3 2027 09:00"), the same as the terminal's.
      `test/web-page.test.ts`: *every time on the page is in one format, the terminal's 24-hour
      words, ahead as well as behind*; *the page's since words are src/seen.ts's, across midnight,
      in two time zones*.
- [x] Runtime: MCP servers and their state, hook count and events, tool count, last poll, snapshot
      age and version, while the project has a loop or a rule and is the conversation's own. A
      project with neither has no Loops
      rail, no rail button for it and no phone Loops tab (#434): the list's **+ Watch for…** and the
      starters are the ways to add one, and an address that names the Loops pane opens Inbox — unless
      a goal is on, whose box lives in that rail, so a goal keeps the rail loop or no loop. Whether
      pi-loops is running is the status bar's. On a phone such a project is one column at the
      window's width (#438); journey J7 measures it at 390 px. `test/web-page.test.ts`: *[no-loops] a project with no
      loop has no Loops rail, rail button or phone tab, and the list's + Watch for… is the one way to
      add one (#434)*; *[no-loops] an active goal keeps the Loops rail in a project with no loop*.
- [x] A count leads to the list behind it — "24 tools" answers the wrong question on its own.
      A loop row's line that counts its findings (*2 findings in 30 days*) goes home to that loop's
      findings in the inbox, under *pr-watch's findings in this inbox* and **Show all**; leaving
      home ends that view (#442). Journey J6 follows it.
      `test/web-page.test.ts`: *a count in the panel leads to the list behind it*; *[loop-findings]
      a loop row's findings count leads home to that loop's findings in the inbox, and Show all puts
      the rest back (#442)*.
- [x] Goal state when a goal is set, and pi-loops for the runtime, each one click open.
      `test/web-page.test.ts`: *the Loops pane shows Goal only while a goal is set, and has no This
      conversation section*.
- [x] An active goal's state is present in the conversation it holds, above the composer, where a
      waiting goal is answered: the condition and what to do, in the terminal's words. The bar is
      read-only — a pause typed as `/goal pause` is queued behind a busy turn like any slash
      command, so no button pretends it would act at once.
      `test/web-page.test.ts`: *an active goal says its state above the composer, where it is
      answered*.
- [x] The rail's rows come from `GET /automation`, a file read for the project shown that opens no
      pi. Its run, Pause, Resume, tuning, wake and Stop this run act on the loop of the row, in any
      project; **Run** on another project's loop runs it, and its card comes to this conversation, as
      `/cron run` does. A confirm or a row note does not follow the rail into another project.
      `test/web-page.test.ts`: *run, Pause and Stop this run on another project's row act on that
      project's loop*; *a Stop this run confirm does not follow the rail into another project*;
      `test/page-server.test.ts`: *GET /automation gives the asked project's loops and rules,
      counts the conversation's as in other projects, and starts no pi [one-scope]*.
- [x] A malformed job in a store file does not blank the panel. `test/web-page.test.ts`: *a job
      with the wrong types in it does not blank the sidebar*.
- [x] The panel is the loops rail, and it never disappears: what a loop is doing is the reason to
      open this on a phone. Wide, it is a column beside the conversation, which the rail's Loops
      button gives back to the conversation, remembered; up to 1100 px it is a drawer from that
      button; shut, it takes no Tab stop and casts no shadow; on a phone (760 px and less) it is the
      Loops tab. `test/web-page.test.ts`: *between 761 and 1100 px a shut drawer takes no Tab stop and
      casts no shadow*.
- [x] At home on a wider window the rail starts put away, so the inbox is what is read (#467). One
      line under + Watch for… and + New conversation counts the loops and rules and the failing loops (*3 loops ·
      1 failing ▸*); a click on it, the rail's Loops button or **Open the loop** opens the rail, and
      home remembers that apart from the conversation's choice. Up to 1100 px the line and **Open the
      loop** open the drawer, **Open the loop** at its card with the focus on it, and the rail's Loops
      button says the drawer is open only while it is (#474); a phone has the Loops tab and no line.
      In the drawer range the line is a toggle and says whether the drawer is open. Opening the
      drawer moves the focus into it. Escape, or the line again, shuts it and gives the focus back to
      the control that opened it (#485).
      Journey J6 opens and closes it, opens a failing loop at 1024 px, and at 1024 px opens the drawer
      from the line with Enter and shuts it with Escape.
      `test/web-page.test.ts`: *[home-rail] at home the Loops rail starts put away behind one line
      that counts the loops and the failing ones; the line or the rail button opens it, remembered
      apart from the conversation's (#467)*; *[narrow-open-loop] between 761 and 1100 px Open the loop
      opens the drawer, and the rail button says the drawer is open only while it is (#474)*;
      *[narrow-drawer-dismiss] in the drawer range the Loops line is a toggle and Escape gives the
      focus back (#485)*.
- [x] The header stays on one row. The title gives way with an ellipsis; it wraps only when it can
      give up no more width. ⋯ holds exactly what the header leaves out, moved and not copied. The
      header keeps the title, **Steps**, **Find** and the status (#434). The model and thinking
      pickers, Reload, Undo, Save, Share, Compact and Resume (**Conversation**) and Theme,
      Notifications and Add a device (**Settings**) are behind ⋯ at every width, and below 1000 px
      of conversation the cost joins them. ⋯ opens a dropdown under
      it. Esc or a click outside closes it and returns focus to ⋯. On a phone (760 px and less), ⋯
      opens a sheet from the bottom with the pickers, the cost and every action. **Steps** keeps
      its label at every width, a phone included, and the title gives way to it (#446). Journey J7
      checks the phone's header: one row, Steps named, nothing past the window. The title's tooltip has the whole
      title and the id. The header has the page's paper, so the feed scrolls out under its edge.
      `test/web-page.test.ts`: *[header] one row: the title gives way first, the header wraps only
      when it cannot*; *[header] the header keeps the title, steps, Find and the status; the
      pickers, Undo, Compact, Resume and the rest are behind ⋯ at every width (#434)*; *[header] on a desk ⋯ holds only what the header leaves out, and gives it back
      in order*; *[header] on a phone ⋯ is a sheet with the pickers, the cost and every action*;
      *[header] on a desk the dropdown hangs under ⋯, right-aligned to it*; *[header] the menu is a popover: Esc and a click outside close it, and no id line or close button is left*;
      *[header] the title's tooltip is the whole title and the id; untitled, the id alone*;
      *the header is opaque, and on a phone it is one row*.
      A page that is still loading shows no title, no status word, no empty pickers and no stop,
      undo, compact or resume: they come with the conversation's state. `test/web-page.test.ts`: *a page still
      loading shows no title, no pickers and no turn buttons; the state brings the pickers*.
      Undo, Compact and Resume each have a title that says what they do: Undo takes back your last
      message and puts it in the composer, Compact summarizes the conversation to free context, and
      Resume goes back to an earlier conversation of this project. A screen reader hears the header's
      Undo as "Undo the last message".
      `test/web-page.test.ts`: *the header's Undo, Compact and Resume each say what they do*.

- [x] **A watch from one sentence.** `+ Watch for…` beside `+ New conversation` opens the box *Watch for…*: one
      sentence field, named for a screen reader, and three example sentences (English and Chinese);
      an example fills the box. Once a proposal's card shows in the box, the examples hide and the
      card's first option is the one primary button. `Read it` sends the
      sentence as the ordinary chat message `Watch for: <sentence>`, queued and cancellable like
      any other; `cron_create` and `new_trigger` answer it with a proposal: the watch, written and
      waiting for the person, which runs only after they set it up.
      `test/web-page.test.ts`: *the Watch for… box opens with three examples and no caption, and an
      example fills it*.
- [x] Under the sentence field, before the examples, one dim line says where the sentence goes and
      names the conversation's project: "pi reads this in this conversation, in api, and shows you
      the watch it would set up. Nothing runs until you say yes." The field names it with
      `aria-describedby`. It hides with the examples while a proposal's card shows in the box.
      `test/web-page.test.ts`: *the Watch for… box says the sentence goes into this conversation and
      nothing runs before a yes*.
- [x] `+ Watch for…` and *Describe your own…* follow the project the list shows, as + New conversation does. In
      the open conversation's project they open the box in place. In another project they start a
      conversation there through `POST /conversations/new`, with the same *starting a new
      conversation in …* line and the same refusal, and go to it at `#watch`. A page opened at
      `#watch` opens the box once it knows its project and puts `#chat` in the address. A watch is
      set up in the project of the pi that reads the sentence, so the box never sends a sentence to
      another project's conversation (#490). `test/web-page.test.ts`: *[watch-scope] + Watch for…
      and Describe your own… open the box here when the picker shows this conversation's project,
      and the box names it*; *[watch-scope] both watch buttons open a conversation in the picked project*;
      *[watch-scope] a page opened at #watch opens the box once it knows its project, and its
      address says the pane it shows*; journey J15.
- [x] A sentence with no time word and nothing to wait for gets the card "This reads like something
      to do now, not something to watch." from the page itself: nothing is sent and no model is
      called. `test/web-page.test.ts`: *a sentence with no time and nothing to wait for gets the now
      card, and nothing is sent*.
- [x] A proposal of this conversation is one card, drawn from its record (`GET /watch`): in the box
      when it appeared while the box reads the sentence that made it, else in the transcript. A
      proposal of another conversation is not drawn in this transcript. The card has the inbox question's
      grammar: the ⚑ flag, the headline *Set up this watch?*, its age, and the rows the terminal
      shows without its Command line: when it runs or what it waits for, and how often the
      background looks; what it does; and the policy's reason when the action is one the
      unattended guard would refuse. One primary button carries the first option, which is the
      model's own choice (*Set it up in the background*); *Other…* shows the other options, each
      with one dim line that says where results appear, whether a checker reviews them, and whether
      a rule acts once or every time; *Cancel* is last. A schedule with a fixed time shows its next
      run in the page's clock words. Every select, one titled like the terminal's watch question
      too, stays a dialog: its title is the terminal's, so it says the next run as
      `YYYY-MM-DD HH:MM` and has no consequence lines. Nothing runs until the person answers.
      `test/web-page.test.ts`: *a proposal of the open conversation is drawn in the transcript as
      the question card*, *a select titled as the terminal's watch question is a dialog like any
      other*; `test/page-server.test.ts`: *GET /watch lists each proposal with its rows and options,
      and no job or rule that is set up*; `test/watch-plan.test.ts`: *proposalCard is the page's
      card of a proposal*; `test/proposal.test.ts`: *[already-answered] the terminal's selector asks
      the card's question*; `test/web-page.test.ts`: *[watch-words] each choice under Other… has its
      one consequence line*, *[watch-words] the card's next run is in the page's clock words*.
- [x] Each button posts its option to `POST /watch/answer`, behind the token and the checks of the
      inbox's actions, and the server takes only an option of that proposal or *Cancel*; one answer
      per card. Set it up applies the option and turns the watch on; Cancel removes the proposal
      from `jobs.json` or `triggers.json`, and nothing ran. Each writes one receipt into the
      conversation, which the agent reads at its next turn. The first answer from any surface
      lands; a later one changes nothing. A card drawn before an update posts the options' old words,
      which mean their new option.
      `test/web-page.test.ts`: *a click posts the option to /watch/answer once*;
      `test/page-server.test.ts`: *POST /watch/answer takes the checks /inbox/claim takes*, */ui-response
      carries a select's chosen option to pi, and no watch route is under /c/<session>/*;
      `test/proposal.test.ts`: *[P3] Cancel removes the record only while proposed is set*;
      `test/page-server.test.ts`: *[watch-words] POST /watch/answer takes a card from before
      the update in its new words*.
- [x] A proposal of another conversation in the inbox's project waits under **Needs you** as the
      same card, with *Proposed in another conversation* under its headline, and lights the Inbox
      dot. `GET /watch?session=…&cwd=…`, scoped as `GET /inbox` is, says of each card whether its
      watch is in that project (`here`). This conversation's proposals stay in its transcript only,
      so no proposal has two cards that wait. Its answer is the same `POST /watch/answer`, and its
      receipt goes to the conversation that proposed it. An answered card stays a minute as its
      receipt, in **Handled** as a card acted on here is, visible while the rest folds away: nothing
      answered is a need, so **Needs you** neither counts it nor keeps it. A proposed loop or rule in Loops has **Answer**, which goes to its card: in the
      transcript for this conversation's, in the inbox for another's (#465).
      `test/web-page.test.ts`: *[inbox-proposals]*; `test/page-server.test.ts`: *GET /watch lists
      each proposal*; J8 answers the terminal's proposal from the page's inbox at 1280 and 390 px.
- [x] After an answer the card is its receipt: the rows as text, no buttons, and one status line:
      *Set up in the background* (the server's receipt words), *Cancelled. Nothing runs.*, or, when another
      surface answered first, *already answered: set up* or *already answered: cancelled*. A card
      that still waits and that another surface answered leaves the transcript; a receipt answered
      here stays until the page is loaded again, and the record no longer shows a card then.
      `test/web-page.test.ts`: *a click posts the option to /watch/answer once, and the receipt or
      the already-answered line replaces the buttons*, *a proposal answered on another surface
      leaves the transcript; a receipt answered here stays*; J8 in
      `test/journey/journeys/j08-watch.mjs`.
- [x] A card in the box that is answered closes the box, the way its close button does, and gives
      the focus back to the composer; the card, now its receipt, goes into the transcript. An answer
      that failed keeps the box open, with the reason on the card. A watch that is set up refreshes
      the page's state and the inbox at once, so the starters and the inbox count do not wait for
      the next timer. `test/web-page.test.ts`: *a proposal the turn wrote is drawn in the box while
      it reads the sentence; Set it up closes the box, gives the composer back and refreshes the
      state and the inbox*.
- [x] The card shows the whole action and condition, redacted, never cut; an action's further lines
      stay in its own row. `test/watch-plan.test.ts`: *the card shows the whole action and
      condition, redacted, and says when a loop is checked*, *askTitle indents a value's further
      lines, so no line of an action can pass for a row of its own*.
- [x] On a short screen the box's body scrolls, Read it stays in the box's own menu, a card's
      buttons stick to the bottom of what is in view, and a card is scrolled to the top of the box
      when it is drawn; the *pi needs more* card is scrolled the same way. Closing the box moves a
      waiting card into the conversation, where it can still be answered, and the box reopens
      empty. `test/web-page.test.ts`: *closing the box moves a waiting card into the conversation,
      where it can still be answered*, *a turn that ends with no plan shows pi's reply and keeps
      the box*.
- [x] The now-check knows weekdays (plural too), *nightly*, *noon*, *midnight*, *daily*, *weekly*,
      *at 9am*, *in an hour*, *twice a day*, *weeknights*, *later today* and the Chinese time
      words, and a sentence queued behind a busy turn waits for its own turn's plan.
      `test/web-page.test.ts`: *a sentence with no time and nothing to wait for gets the now card,
      and nothing is sent*, *a sentence queued behind a busy turn waits for its own turn's plan,
      not the earlier turn's reply*.
- [x] A proposal waits for its answer as long as it takes: the turn's end does not answer it, and it
      has no timeout. One still waiting when a tab opens is drawn once, below the conversation; a
      create tool's result read back from the transcript fetches nothing, and a card drawn before
      is drawn again once. A dialog a tool asked whose run ended is not offered again, and one a
      slash command opened during the run (`/session-share`) still is. `test/web-page.test.ts`: *a
      proposal still waiting when the page opens is drawn once, after the transcript*, *a proposal
      read back from the transcript fetches nothing*; `test/page-children.test.ts`: *a dialog a
      tool asked is dropped when the run ends: pi answered it already, and a later tab is not
      offered it*.
- [x] A turn that ends with no proposal shows pi's reply in the box (a question of pi's own, for
      instance) and keeps the sentence for editing; ninety seconds with neither a card nor the end
      of the turn says pi did not answer. `test/web-page.test.ts`: *a turn that ends with no plan
      shows pi's reply and keeps the box*.
- [x] A conversation a terminal holds is answered there (owner decision O2): both tools ask in that
      terminal before they set anything up, and the box says so.
      `test/web-page.test.ts`: *a terminal that holds the conversation answers the sentence there*.
- [x] **The terminal asks the same question.** In a terminal, `/cron enable <name>` and
      `/triggers enable <id>` on a proposed watch show pi's selector with the card's rows as its
      title and the same options, the model's choice first; `new_trigger` asks no confirm, so there
      is one question, never two. Esc leaves the watch proposed. A sub-agent has no `new_trigger`,
      and a scheduled turn's `cron_create` creates at once. `test/proposal.test.ts`: *[already-answered]
      the terminal's selector asks the card's question*; `test/scoping.test.ts`: *a proposal's first
      option is the model's*, *a sub-agent has no new_trigger; in a scheduled turn new_trigger
      proposes and cron_create creates*.
- [x] At 390 px the box and the card fit: nothing scrolls sideways, the buttons wrap, and
      every button is at least 32 px tall (J8 in `test/journey/journeys/j08-watch.mjs`).

## How it looks

- [x] Light and dark are both designed: every surface is a named colour, not a translucent grey
      over whatever the browser paints, so the page looks the same on a machine whose default
      background is not white. The colours are Inspire's, in both schemes: three paper levels
      instead of borders (light `#f2f2f7`, `#ffffff`, `#efeff4`; dark `#000000`, `#1c1c1e`,
      `#2c2c2e`), one amber for what you can act on (`#9a5500` light, `#ffb340` dark), and colour
      for state only: amber marks what can be acted on, and red stays for a fault. No colour is
      written outside the token block, except the QR code's black on white, which a scanner needs.
      The Background view is
      drawn from the same block: its colours, its four type sizes, its amber focus ring, and red for
      a failed run. A run that spent nothing shows no cost there either, and when nothing runs, the
      next run is on the same line, as `pi-loops status` writes it. `test/web-page.test.ts`: *the
      stylesheet carries Inspire's paper and amber in both schemes, and no colour outside its
      tokens*; `test/page-server.test.ts`: *the Background view is drawn in the page's palette, both
      schemes, and links back to the page*; *the Background view is drawn in the page's four sizes,
      with its amber focus ring and red for a failure*; *Recent runs shows a cost only when one was
      spent, and Running says the next run on its line*.
- [x] Focus is visible wherever the keyboard puts it: an amber ring on `:focus-visible`, and no
      rule hides it. `test/web-page.test.ts`: *the stylesheet carries Inspire's paper and amber in
      both schemes, and no colour outside its tokens*.
- [x] A paused loop or rule is set in the dim colour, at 4.5:1 or more on its card in both schemes,
      not faded with opacity. The slash list's row that the arrow keys are on is amber-tinted with an
      amber edge, so it is never mistaken for the row under the pointer. `test/web-page.test.ts`: *a
      paused loop and the slash row the keys are on read at 4.5:1 or more in both themes, and the
      selected row is not the hover row*.
- [x] On a touch screen, the copy buttons that are always there (a message's label row, a stretch
      of work, a tool call, a loop card) are set in the dim colour at full opacity, so they read at
      4.5:1 or more, not faded with opacity. A loop row's buttons (run, Pause and the rest) are
      40 px tall, as every other button there is, and a loop card's copy button is 44 px each way
      without making the card taller. `test/web-page.test.ts`: *on a touch screen the copy buttons
      are drawn in full and a loop row's buttons are thumb-sized*.
- [x] The stored theme is applied before the first paint. Applied later, a dark page renders light
      and then blinks. `test/web-page.test.ts`: *the stored theme is applied before the first
      paint*.
- [x] Prose is proportional and anything from a terminal is monospace — with CJK faces named in
      both stacks, because the default fallback is neither the right shape for reading nor the
      right width for a box someone drew with line characters.

## Confirmations

- [x] Anything an extension asks — select, confirm, input, editor, notify — is answerable in the
      browser. A session whose only question is on a terminal you closed is a stuck session. One
      asked while no browser was attached is held for a browser that turns up, and the list of those
      is bounded the way the event backlog is: an abandoned dialog was otherwise re-offered every
      eight seconds for as long as the process lived. `test/web.test.ts`: *dialogs held for a browser
      that turns up are bounded, oldest first*. A select's choices are rows, each its whole text —
      a native select sized to the longest one overflowed the dialog, the rest invisible until the
      dropdown opened — the first row the standing answer, as the select's first option was.
      `test/web-page.test.ts`: *a select's choices are rows the whole text fits in, the first
      checked; the answer is the checked row*. An ask with no message draws no empty body box:
      the wizard's level question is all in the title, and the frame still rendered, empty.
      `test/web-page.test.ts`: *an ask with no message draws no empty body box*.
- [x] A confirmation shows what is about to happen apart from the reasoning about it, so it cannot
      be read as prose and waved through. `test/web-page.test.ts`: *a confirmation shows what is
      about to run*.
- [x] A question with a countdown (a dialog that pi or another extension asks with a timeout; pi-loops
      asks none since 0.24.3: its questions are in the inbox) closes when
      its time is up and says `timed out with no answer: refused`, since pi refuses it then and tells
      the page nothing; an approve after that is neither sent nor reported as approved, and the next
      question gets the dialog. A browser that attaches later is not offered it, and one offered again
      carries only the time it has left. `test/web-page.test.ts`: *a question pi times out closes
      itself, says it was refused, and a late approve is not reported*; `test/web.test.ts`: *a dialog
      pi times out is not offered again, and one replayed carries the time it has left*.
- [x] Enter does not approve: the focus starts on cancel, which is written before approve so the
      first menu button is the one Enter hits. `test/web-page.test.ts`: *Enter in a confirmation
      dialog hits cancel, not approve*.
- [x] **A tab in the background does not hold one of the browser's six connections.** Every tab
      used to keep an event stream open for as long as it existed, so the sixth tab — or a few
      forgotten behind the first — left nothing for the request that sends what you typed, and the
      message sat drawn and unsent (#14). A tab closes its stream fifteen seconds after going into the
      background and says `paused in background`; looked at again, it subscribes anew and polls, and
      the seq/epoch check reloads what it missed. The pi behind the page runs, and its jobs run, either
      way. `test/web-page.test.ts`: *a tab in the background gives its connection back, and takes a
      new one when looked at again*.
- [x] **A send that goes nowhere says so.** Six seconds without an answer to `/prompt` and the
      status line reads `still sending — if it never lands, close the other tabs of this address`;
      the request is not abandoned, and the line goes when it settles. `test/web-page.test.ts`: *a
      send that goes nowhere says so instead of looking alive*.
- [x] A slash command that waits in a dialog is not reported as timed out while the person reads:
      the browser waits up to fifteen minutes for a `/…` prompt, sixty seconds for anything else.
- [x] Clicking away from any dialog closes it. `test/web-page.test.ts`: *clicking outside a dialog
      closes it*.
- [x] An inbox card sends what is pressed when it is pressed: nothing on the page counts down and no
       card has Undo (owner decision, 2026-12-02). The press is the confirmation. While the post is
       out, the card's controls are off, across the list's redraw. Once the server answers, the card
       says so and the focus is on that line. A yes that waits to run is taken back with **Cancel**; a dismissal is final. A post that fails says "Not sent: … Try again." on the card for
       a minute, with its buttons and its form as they were, and the focus goes back to what was
       pressed. `test/web-page.test.ts`: *[no countdown] Yes, do it, Ask pi to investigate and Yes, run it once
       post at the press, stay off while the post is out, and no card counts down or offers Undo*;
       *[form] a Submit that fails keeps the form as it was, says Not sent on the card across a redraw,
       and gives the focus back to Submit*; *a finding another page already handled says so; a failed
       post keeps the buttons*.

## Session

- [x] Model and thinking level, switchable, with the failure reported when credentials are missing,
      and **remembered**: the next session starts on the model you last chose.
      `test/cli.test.ts`: *the model you chose last time starts the next session*.
      The picker is grouped by provider and says what decides the choice — the model's own name, its
      context window, whether it takes images — with the ones you have used recently at the top. pi
      only offers models from providers you have configured, so everything in it is usable.
- [x] The model in use is in the picker even when pi's catalog has never heard of it. A session can
      be running on a provider this machine has no credentials for, and pi lists only the ones it
      does — so the picker had nothing to select and showed an empty control beside a panel naming
      the model, which reads as "no model". It is offered under its own provider, marked as not in
      the catalog so the reason is on the screen.
      `test/web-page.test.ts`: *the model in use is in the picker even when the catalog has never
      heard of it*.
- [x] The thinking levels offered are the ones this model has — asked for per model rather than
      drawn from one fixed list, because picking a level a model does not implement does nothing at
      all. When the per-model list is unknown, the picker offers the whole menu pi accepts rather
      than a list of its own. Each level shows as *Thinking: off*, *Thinking: high* and so on, and
      the picker's accessible name is *Thinking level*, because behind ⋯ and on a phone a bare
      *off* does not say what it sets (#441).
      `test/web-page.test.ts`: *the thinking-level picker offers every level pi knows, not a list of its own*;
      *[thinking-label] the thinking picker names what it sets in each option and in a fixed
      accessible name, as the model picker does (#441)*.
- [x] Attaching an image is refused, with the reason, by a model that cannot see one. On a screen
      900px wide or less the disabled attach button is not drawn, so send takes the row; a pasted
      image is still refused with the reason.
      `test/web-page.test.ts`: *a model that cannot see images has attach disabled and a pasted image
      refused*.
- [x] Cost and token counts, once something real is spent: 1000 tokens, or $0.0005. Under 1000
      tokens the count reads `<1k`. Before that the badge takes no room at any width, rather than
      showing "$0.000 · 0k". `test/web-page.test.ts`: *the cost badge takes no room until something
      is spent, at every width*; *the cost badge waits for a cost, and the composer says only Message
      pi*.
- [x] Compact, undo (fork from your last message), find across the whole session including
      abandoned branches, export to HTML, and share as a redacted gist. Undo reloads the
      conversation through the one path every other thing that empties the feed uses, so an undone
      session is as empty as a new one. The withdrawn text is in the composer of the conversation
      pi forked into, and is not kept as a draft of the one it was sent in. pi gives back the text
      only, so an image of that message is not put back. `test/web-page.test.ts`: *undoing the only
      message empties the conversation and puts the message back in the composer*; *undo puts the
      withdrawn message in the composer of the conversation pi forked into, and leaves no draft in
      the one it left*. Save's row says where the file went, in words, and the words open the
      artifact — pi's answer is the bare filename it wrote, resolved against the session's cwd on
      the server, so the feedback is not a machine name for an invisible place.
      `test/web.test.ts`: *save's answer carries where the file went, in words a person reads*;
      `test/web-page.test.ts`: *save's row says where the file went and the words open it*.
- [x] Find shows the results of one search at a time in the feed: a new search replaces the last
      one's, and closing the bar, with the Find button or Escape, takes them away. The count says
      when it shows fewer hits than it found: `50+ hits, first 20 shown` (the server stops at 50).
      A hit is not a link to its message: Find also searches abandoned branches, which the feed
      does not show. `test/web-page.test.ts`: *[find-results] a new search replaces the last one's
      results, the count says what is shown, and Escape closes the bar (#431)*.
- [x] Compaction says what it did — what the context was and what it became, and what the summary
      cost — and what it keeps can be steered: `/compact keep the API shapes`, as in the terminal.
      A line that reports neither is a line asking to be taken on faith.
      `test/web.test.ts`: *the compact button can steer what the summary keeps*.
      `test/web-page.test.ts`: *clear, resume and compact are typed as well as clicked*.
- [x] **This project's conversations are listed beside the conversation, and reading the list starts
      no pi.** Each row is the conversation's title (its `/name`, else the first thing said), when it
      last changed, and who holds it: `terminal`, `open` (the page), `pi-loops` (in the background), or
      no tag; `· open here` when the page also has it. Grouped Today and Earlier when both are there,
      the open one marked. The header names a new conversation by its first message the moment it
      is sent, and the list is asked again then, when the turn ends and when + New conversation moves the page,
      not at the next poll. `test/web-page.test.ts`: *the first message names the conversation at
      once, and the list is asked again at once*.
      A row loads that conversation's own page, so Back, a new tab and a bookmark work as links do.
      Conversations from before 0.23, or from a pi without pi-loops, are listed and open too: pi's
      own session files are what is read. The list is headed **Conversations**, in the style of
      **Needs you** and **News** above it, on a phone too. `test/web-page.test.ts`: *the list shows this project's
      conversations under a Conversations heading, grouped Today and Earlier when both are there, with the open one marked, and
      each row is its address*, *a row says who holds it: terminal, open, pi-loops, or nothing at all*, *showing the
      list asks for no other conversation, and rides on the page's own poll at most every fifteen
      seconds*, *a title cannot carry markup or reorder its line*; `test/page-server.test.ts`: *GET
      /conversations lists a project's conversations from pi's files, behind the token, and starts no
      pi*, *a conversation no lease names opens from pi's own session file, and a made-up id is still
      404*; `test/conversation-rows.test.ts`.
- [x] A row says what needs you (`⚑` with no number, named "needs you": a loop it made is waiting
      on a decision) and has a dot when
      it changed since this browser last looked; a terminal's conversation never has the dot. The
      conversation on the screen is read as of each poll, so the one you watched never gets it back.
      `test/web-page.test.ts`: *the list has no tabs: every row is shown, the dot marks what changed
      since this browser last looked*, *the conversation on the screen is read as of now, not as of
      the list's last draw*.
- [x] A row shows `goal: waiting on you` when its goal needs an answer in that conversation.
      `test/web-page.test.ts`: *a conversation row marks a waiting goal separately from an inbox decision*.
- [x] Another project is one choice away: the switcher lists every project pi has conversations in,
      and those with only a loop or a lease, each by its folder's name with the whole path as its
      title. The page also names the project in the Loops rail's scope line when it is not the
      conversation's, and in the notice *starting a new conversation in …*. `test/web-page.test.ts`: *choosing
      another project asks for that project's list by its cwd*.
- [x] Action labels use sentence case. The composer shows Attach, Send and Stop.
      `test/web-page.test.ts`: *creation and composer buttons name their actions in sentence case*.
- [x] + New conversation always starts a conversation with its own pi in the project the list shows, including
      the open conversation's project, through `POST /conversations/new`, then goes to it or says
      why not. Other tabs stay on their conversations. `/clear` and `/new` typed start a new
      conversation in place. `+ Watch for…` follows the same project (#490). `test/web-page.test.ts`:
      *New conversation opens the listed project in a separate session*; `test/page-server.test.ts`:
      *POST /conversations/new starts one pi in a project the page lists, with that project's
      arguments, and refuses any other cwd without starting one*. A project with no arguments of its
      own still gets pi-loops when the launch loaded it with `-e`, and nothing else of another
      project's: *a new conversation in a project with no arguments of its own loads pi-loops with
      the -e another page's pi was given, and nothing else of it*.
- [x] The list, the composer and send are reachable by keyboard: one row is in the Tab order, the
      arrow keys, Home and End move between rows, Enter opens one, and focus is shown.
      `test/web-page.test.ts`: *the keyboard moves through the list one row at a time, and Enter opens
      the row*.
- [x] A recipe's hand-over in the conversation (`/recipe add` asking for a tracker description,
      `/recipe update` asking about a merge) is folded to its first sentence; a click opens the
      whole brief, and copy takes all of it (#434). A goal's continuation is the same shape — a
      machine-written brief for the agent — and folds the same way; the one line of it a person
      reads, what is missing, is already held in the goalbar while the goal runs. Other pi-loops
      turns show whole.
      `test/web-page.test.ts`: *[recipe-brief] a recipe's hand-over is folded to its first sentence
      and opens on a click; another pi-loops turn is shown whole (#434)*; *[goal-brief] a goal's
      continuation is folded to its first sentence, as a recipe's hand-over is*.
- [x] When loops and checks cannot run, the inbox says so at its top, in a sentence and in the
      ink of the text, and lights the Inbox dot, so Chat shows it too (#437). The upgrade's pause
      says its line with **Resume pi-loops**. pi-loops not running while a loop or rule in this
      project is on says *Loops and checks are paused:* and the reason, which names the way back
      (*/pi-loops start*), or *Start it with pi-loops start in a terminal.* The status bar, Chat's
      line and Loops keep the detail. While the page cannot reach pi-loops, the same place says
      *pi-loops stopped or cannot be reached. Reconnecting… Actions are off until it answers.*,
      beside the card buttons it turns off, and the line goes when pi-loops answers (#455).
      Journey J7 opens a phone during the upgrade's pause, then stops pi-loops under it.
      `test/web-page.test.ts`: *[paused-note] loops that cannot run are said at the top of the
      inbox and light its dot, on a phone too; nothing is said with no loop on or with pi-loops
      running (#437)*; *while pi-loops does not answer the page says so once, keeps what it had
      and turns off what posts to it; it comes back without a reload*.
- [x] A wider window has the same Inbox and Chat panes, side by side with the rail and the Loops
      rail (#434). Inbox is home: the list takes the conversation's place, at the conversation's
      measure, with Needs you and News first and their cards at the conversation's text size. In
      Chat the list column holds the conversations only, and the rail's Inbox dot says that
      something waits at home. The rail's **Inbox** goes home and is lit there only. The rail's
      **Conversation**, under it, goes back to this conversation in one click, even one with no row
      yet, and is lit in Chat (#452). A page opened with no pane in its address starts in the
      conversation and stays there: the page never moves by itself, and the rail's Inbox dot says
      that something new waits (#452). A row, + New conversation and redirects open on Chat.
      Journey J6 follows the rail both ways. `test/web-page.test.ts`: *[home] a wider window opens
      on the conversation and stays there when the inbox has something new; the rail's Inbox goes
      home and a row comes back (#434, #452)*; *[desk-chat] the rail's Conversation goes back to
      this conversation from home, and the page never moves by itself (#452)*.
- [x] A phone shows one pane at a time, Inbox (the list), Chat and Loops, from tabs at the bottom;
      the pane is in the address, so Back returns to the one before. An address with no pane opens
      the conversation, where a first run shows the starters, and stays there when the inbox has
      something new; the Inbox tab's dot says it, as on a wider window (#435, #452).
      A row, + New conversation and redirects open on Chat. Moving conversations preserves the
      pane hash. Returning to Inbox follows the first surviving visible card, including findings that
      arrived while away. Tapping the active Inbox tab goes to the top without adding another history
      entry. The Inbox tab carries the rail's dot (above), the one
      sign of the inbox in Loops; Chat also has the line below. Chat shown after another pane fits
      the composer to its draft
      and, unless you had scrolled up, shows the newest message. `test/web-page.test.ts`: *on a phone
      one pane shows at a time, picked by the Inbox, Chat and Loops tabs, and a row opens on Chat*;
      *[phone-home] a phone with no pane in its address opens on the conversation, where a first
      run's starters are, and stays there when the inbox has something new: the dot says it (#435,
      #452)*;
      *on a phone, Chat shown after the page loaded on another pane fits the composer to its draft and
      follows the feed's bottom*.
- [x] At every width, Chat has one line at its top, above the conversation and clear of the composer,
      while the inbox has something that needs the person (#479). The line names the strongest item and
      no count: *A risky command waits in Inbox ›* (or *A risky action*), then *A decision waits in
      Inbox ›*, then *A proposal waits in Inbox ›* for a watch of another conversation, then
      *<loop> is failing — Inbox ›*. News alone leaves the Inbox tab's dot as the only sign. A tap
      goes to the Inbox as the tab does, and the line goes when nothing needs the person. The page
      does not move by itself (#452). The full failure note stays in the Inbox.
      Journey J13 opens the bare page at 390 and 1280 px with a risky approval waiting, reads the line and
      taps it. `test/web-page.test.ts`: *[chat-attention] Chat names what needs you, risky
      first, no count; a tap opens Inbox (#479)*; *[chat-attention] the line goes when nothing needs you any
      more, with no click (#479)*.
- [x] The status bar says whether pi-loops is running in the background (or why loops and checks
      are paused). It is the one place that says pi-loops runs, and its link to the Background view.
      `test/web-page.test.ts`: *the status bar follows the host file the server reads, not the
      snapshot the session last wrote, and the Loops pane does not repeat it*, *the status bar says
      whether pi-loops runs*.
- [x] **Starting over does not mean going back to a terminal.** The context is finished with far
      more often than the window is: + New conversation starts a conversation with its own pi in the listed
      project and goes to it. `/clear` and `/new` typed in the composer start a new conversation in
      place. `/resume` typed, or the header's Resume, opens **Earlier conversations**, the same word
      the rail uses; the one you are in says "this conversation". Neither action deletes anything:
      the conversation being left is a file that `/resume` lists, labelled by what was said in it
      rather than by a filename.
      `test/web.test.ts`: *a new session is a path pi has not written yet, and going back is one it
      has*. `test/web-page.test.ts`: *the session you are in is not offered as one to go back to*.
- [x] Going back to a conversation that is already open in the page, in another tab, goes to it:
      the server answers with that conversation's address and the page opens it, as 0.22.8
      switched to it. `test/web-page.test.ts`: *resuming a conversation that is already open in the
      page goes to it*.
- [x] **The session commands are two words here.** `/sessions` prints this project's sessions into
      the feed — short id, when, what was first said — and `/session export [path]` / `/session
      import <path>` are the archive commands, sent as `/session-export` / `/session-import`. pi's
      own `/session` is a terminal command that does not exist over rpc, which is why the extension
      had to hyphenate its names in the terminal and why the page is free to spell them plainly.
      `test/web-page.test.ts`: */sessions and /session export are typed here*.
- [x] A session an extension switches to inside pi is followed: `/inbox open` (a finding's run,
      forked into a new conversation) and `/session import <path> --resume` reload the page onto
      it, as a switch made with the buttons does. A rule's result, or a finding from another
      project, is refused with the reason. `test/web.test.ts`: *a session an extension switched to
      inside pi is followed: the page is told to reload*.
- [x] A session started here is a session pi-loops recognises. pi names the sessions it starts after
      their id and the front end cannot know that id in time, so anything identifying a session by
      its file name is wrong about this one — which parked every inject-and-run cron job made in a
      session started from the page. `test/store.test.ts`: *sessionExists scans pi's sessions root*.
- [x] Nothing read off the disk can make a line say something other than what it is: terminal
      escapes and the bidi overrides that reorder text are stripped from every name and message
      shown, and the picker is where that matters most.
      `test/web-page.test.ts`: *a name cannot reorder the line it is drawn on*.
- [x] A session is not swapped out from under a turn that is running — the swap would abort it, and
      losing a reply you are waiting for is not something to find out afterwards. The refusal is on
      the server, so a tab left open across an upgrade cannot skip it.
      `test/web.test.ts`: *a session is not swapped out from under a turn that is running*.
- [x] Going back to a session puts it back on the model it was last using. A `--model` on the launch
      command line — yours, or the remembered one the launcher adds — lasts as long as the process
      rather than the session, so pi re-applies it on every swap and a resumed conversation landed on
      a model it was never had with. A model whose credentials are gone is reported rather than
      forced. `test/web.test.ts`: *going back to an earlier session puts it back on the model it was
      last using*.
- [x] `--continue` and `--session <id|prefix>` open that conversation in the page, so a session
      moves between the two windows. `--resume` is pi's picker, which the page has as **resume**;
      `pi-loops --resume` says so rather than open a picker nobody can see.
      `test/cli.test.ts`: *--continue and --session name a conversation pi already has, and leave
      pi's other arguments*, *the page's address flags are refused with the config.toml lines that
      replace them*.
- [x] **The page outlives the terminal.** pi-loops in the background serves it, and `pi-loops`
      opens it and exits 0, so closing that terminal ends nothing: the page still answers a message,
      and `pi-loops status` counts it as an open conversation. `test/journey/journeys/j01-close-terminal.mjs`
      (J1); `test/cli.test.ts`: *pi-loops asks the running pi-loops to open the conversation, prints
      its page and exits 0*.
- [x] **One pi per conversation.** Each conversation open in the page has its own `pi --mode rpc`,
      and two opens of one share one start. A conversation with no tab, no turn, no question waiting
      and nothing unsent stops after 15 minutes; at most six are open, and opening a seventh stops the
      least recently used idle one, or says, on a page with a way back, that none is idle.
      `test/page-children.test.ts`: *two opens of one conversation share one start*, *an idle child is
      stopped after the idle time, and one somebody needs never is*, *opening one more than the cap
      stops the least recently used idle child, and none idle is full*; `test/page-server.test.ts`:
      *a conversation that cannot open because the page is full answers a page with the reason and a
      way back*.
- [x] **Opening a conversation pi-loops is running a scheduled turn in waits for that turn**, on a
      page that names it and has **Stop it**; opening it then would abort the turn. A conversation
      whose pi keeps stopping shows pi's last words and **Start again** instead of starting it a
      fourth time. `test/page-children.test.ts`: *opening reuses, waits for a turn pi-loops is
      running, refuses after the crash budget, else starts*; `test/web.test.ts`: *a pi that refuses
      to start leaves the server answering, and its page says why*.
- [x] **The Background view.** What pi-loops in the background is doing, in the page's words: every
      conversation by its title (its id's short form when it has none, the whole id under the
      pointer), its project by the directory's name (the whole path under the pointer), where it is
      open (a terminal, this page, the background), its jobs (the column counts the jobs that run in
      the conversation, so a loop is not one of them), rules and what waits for it, and what waits
      in `pi-loops status`'s words, with no pid, every time in the page's own format, at
      `/background`, behind the page's token or a one-load key minted with it; a paired browser with
      its device cookie alone gets a page that trades the cookie and its secret for the token and a
      key, then opens the view. `/background.json` keeps every field, behind the token.
      `test/page-server.test.ts`: *GET / with no conversation to open is the Background view;
      /background and /background.json answer to the token or a one-load key, and a paired browser
      with its cookie alone gets the page that trades for one*, *the Background view shows what
      waits in the words pi-loops status uses, where it is open left to the table*, *the Background
      view uses the page's words and the page's times*, *the Background view's times are written by
      the page's own clock, from the page*. The status bar's "pi-loops running in the background" is
      the one link to it, and a phone shows the status bar under its Loops pane; it links back to
      the page, follows the theme chosen on the page before its first paint, and draws a
      conversation's title as text, as the list does. `test/page-server.test.ts`: *the Background
      view draws a conversation's title as text: no escape sequence or bidi override*, *the
      Background view tells conversations apart by their title or first message*, *the Background
      view names a project by its directory, the whole path under the pointer*, *the Background
      view's jobs column counts a conversation's scheduled jobs, and a loop is not one of them*;
      `test/web-page.test.ts`: *the status bar is the one way to the Background view, and a phone
      shows it under the Loops pane*.
- [x] **The Background view lists the loops.** Before the conversations, a Loops table has one
      row for each loop of every project, ordered by project, then name: its name (the whole id
      under the pointer), its project by the directory's name (the whole path under the pointer),
      its schedule in the Loops pane's words, `on`, `paused` or `proposed` (a watch that waits for
      the person's yes), its next run (`—` when it is not on),
      and its last run in the words of Recent runs (`ok`, `stopped`, `FAIL — <error>`; `—` when it
      never ran). With no loop it says "No loops yet.". `/background.json` has the same rows as
      `loops`. `test/page-server.test.ts`: *the Background view lists every project's loops before
      the conversations: name, project, schedule, state, next run and last run*, *the Background
      view's loop text is escaped*, *the background lists each loop of every project, and no plain
      job, in the Background view's loops*.
- [x] **The Background view says what ran in each project while nobody looked.** After the
      conversations, a Since you last looked section has one line per project that ran a loop or
      filed a finding since the latest look — the same window the inbox's New since you last
      looked line and the terminal's session-start line count: the project by its directory's name
      (the whole path under the pointer), its loop run count with its failures, and its new
      findings marked, not counted (PRODUCT.md principle 6). A project with no activity has no
      line, and no activity anywhere has no section. `/background.json` has the same rows as
      `sinceYouLooked`. `test/page-server.test.ts`: *the Background view says what ran in each
      project while nobody looked, per project, with its failures and its findings marked, not
      counted*, *the Background view has no Since you last looked section without activity, and
      its project is escaped*, *the Background view counts each project's activity since the
      latest look, from its sessions, jobs, rules, runs and findings*; `test/seen.test.ts`:
      *projectsSince keeps each project with activity, per project, and nothing without*,
      *projectsSince keeps a project with only a finding, and nothing outside the window*.
- [x] **The Background view fits a phone.** At 760px wide or less, each table row is a block and
      each cell a line that starts with its column's name, so no column is off-screen and the view
      does not scroll sideways. On a phone or a touch screen, the links "back to the page" and
      "background.json" are 44px tall. A refresh every 15 seconds keeps the place the person
      scrolled to. `test/page-server.test.ts`: *every cell of the Background view's tables carries
      its column's header as data-label*, *on a phone the Background view stacks each table row with
      its column names, and its two links are 44px tall*; *the Background view's times are written
      by the page's own clock, from the page*.
- [x] **The Background view says a hand-over that waits or failed.** When a newer pi-loops is
      installed and has not taken over yet, the line `pi-loops status` prints after its version line
      is under the view's header: it waits for what is in flight, or, after a `!`, it did not start,
      why, and when it is tried again. `test/page-server.test.ts`: *[handover] the Background view
      says a hand-over that waits or failed under its header, in the words pi-loops status uses*.
- [x] The bare address does not land on the Background view because the conversation looked at
      last was empty and never saved: it opens a new conversation in that one's project.
      `test/page-server.test.ts`: *GET / after the last conversation was an empty one pi never saved
      opens a new conversation in its project, not the Background view*.
- [x] **A window older than what is installed says so, across the top, with the button that fixes
      it.** A tab left open across an upgrade looks exactly like a current one — the panel even
      shows a version, but that is the server's, read live — and three rounds of "no reply appears"
      were spent on a page that could not have received one.
      `test/web-page.test.ts`: *a page left open across an upgrade says so*.

### Held, with the reason

- **The line under a card's buttons that said who acts on a yes and what a run costs**
  ("issue-triage does it in the background.", "issue-triage looks into it in the background. About
  $0.04 a run."), and the typical run cost `GET /inbox` sent for it (`loop.runCost`). Owner
  decision, 2026-12-03: the same sentence on every card was a third of the list's words. The
  day's spend is on the Loops pane's today line.
- **The conversation's whole id as the last line of the ⋯ menu.** The project owner dropped it: the
  id is in the address bar and the title's tooltip, and a raw id in the menu was noise.
- **The five-second wait before an inbox answer is sent, its Undo, and the lines "Your yes goes in a moment.", "Looking into it in a moment." and "Dismissed in a moment."** Owner decision, 2026-12-02: no countdown on the page (PRODUCT.md principle 6). The press is the confirmation; a yes that waits is taken back with **Cancel**, and a dismissal is final.
- **A reason chip that sent on its press, No reason, In my own words…, Send, and the placeholder "The loop's next run reads it".** The form asks why the way an unsubscribe page does: the reasons and the comment box are shown at once, both optional, and one **Submit** sends them. The placeholder was not true for a rule's finding, a removed loop's or a conversation's question; the card's line after Submit says who hears the reason.
- **The activity strip between the conversation and composer.** The list no longer shares the
  conversation's column (one home for loop status).
- **A watch card posts only the plan's id, the verdict and the two choices to `POST /c/<sid>/watch`.**
  The route, the desk that kept the plan and the `/pi-loops watch` line pi read from its stdin are
  gone: the card posts one option of a fixed vocabulary to `POST /watch/answer`, and the server
  takes it only when that proposal offered it.
- **The `pi-loops:watch` note as the receipt, and Read it again on a card that failed or was gone.**
  The receipt now is one `pi-loops:trigger` message that the answer writes into the conversation,
  and the agent reads it at its next turn. A failure keeps the box open with the sentence in it, so
  the box's own Read it does what Read it again did; a plan cannot be gone while its question is open.
- **A waiting card kept in the box, there again when the box reopens.** The box and the transcript
  each drew a live copy of one question. Now one copy is live: closing the box moves the waiting
  card into the conversation, where Set it up and Cancel still answer it.
- **A Set it up with no note in a minute gives the buttons back.** The answer goes to the select pi
  is waiting on, in the same process, so there is no second step that can stall; a question pi
  stopped waiting for says *Not set up* at the turn's end or its own timeout instead.

- **An empty conversation that says what it is ("A pi session, in a browser.").** Owner decision
  for 0.24.0, the layout explains: a blank conversation with a focused composer explains itself,
  and the composer's placeholder says what to type. A project with no loop and no rule is the one
  exception: its empty conversation shows the first run (above). The undo that empties a conversation still goes
  through the one reload path (*undoing the only message empties the conversation and puts the
  message back in the composer*).
- **The hint row under the composer ("Enter send · Shift+Enter newline · paste images").** It
  repeated the placeholder. Enter sends and Shift+Enter inserts a newline as before (the first line
  of this list), and pasting an image still attaches it. The conversation's id it showed is the last
  line of the ⋯ sheet.
- **A starter's meta line (`reads only`, the budget in words, "asks you to describe your tracker
  first") and the "or describe a loop" link.** `reads only` was true of every starter; the cost is
  a chip by the name; the wizard asks for the tracker when it needs it; and the one box that
  describes a loop is *Watch for…*, opened by `+ Watch for…` above the list and by *Describe your
  own…* in the first run.
- **+ Add a loop, a primary button in the empty Loops pane, and a primary Add on each starter.** One
  action had two names (+ Add a loop opened the box titled *Watch for…*), and a first run offered
  four primary-looking ways in at once. A project with no loop now has no Loops pane at all (#434),
  and a starter's Add is secondary. `test/web-page.test.ts`: *[no-loops] a project with no loop has
  no Loops rail, rail button or phone tab, and the list's + Watch for… is the one way to add one
  (#434)*; *[first run] an empty conversation in a project with no loop
  shows what a loop is, the starters and Describe your own…, in the conversation's place*.
- **A dim `not said` under a decision, the meta line on every card, and a greyed Open the run.** A row
  shows only when the loop gave it a value, and Open the run shows only when there is a run to see.
  The yes's own answer says where it runs (*Yes posts the finding's id and this conversation,
  nothing else, and says it runs in the background*).
- **Where a claim runs, on a card ("runs in your terminal", "starts its conversation", "its
  conversation is gone; runs here"), Yes, do it here, and Yes on another project's card starting a
  new conversation there.** Design 6.2 (owner decision 1, M5a.8): a yes runs in the background, in
  the run that reported the finding, whatever conversation is open or gone, so a card no longer
  names one and no yes starts one. `/inbox open <n>` in a terminal (a fork of the run into a
  conversation) stays for a person who wants to do the work with the agent, and the page's **See
  the run** looks at the run.
- **"Handed to that conversation." and "Cancelled; nothing was sent. The finding stays claimed." on
  a claim's card.** A yes queues no row in a conversation now. Its card says its answer's state
  (the **Handled** line above), and a yes that waits is cancelled from its card, not the queue's ✕.
- **"pi-loops running in the background (pid N): loops and checks run there" in the Loops pane, its
  link "What pi-loops is doing in the background", and the rail's Background icon.** The status bar
  says it and is the link to the Background view, on a phone under the Loops pane; a paused reason
  is said there too.
- **The Loops pane's old summary line ("inbox 3 new (1 decision) · 2 job(s) · 0 rule(s)") and its "last
  run" line.** The inbox's cards say what is in the inbox, and a dot marks what is new; the pane
  lists the loops and its today line gives the day's spend and names the loops that failed.
- **The away card ("Since yesterday 23:10 · 3 findings, 1 from this conversation"), its run count,
  its Show what needs me button and its Mark all seen.** A count is not how the page marks what is
  new (PRODUCT.md principle 6). The New since you last looked line marks the new cards themselves,
  and its Mark project seen moves the same cursor. The Loops pane's today line names the loops that failed,
  and the **Needs you** heading leads to the decisions.
- **The Loops pane's This conversation section (its name, message count and model), and Goal's
  `none`.** The conversation is on screen; the model is in the header. Goal shows only while a goal
  is set.
- **A loop row's `runs N`.** The runs are rows under the Loops pane's today line.
- **The status bar's loop count ("2 loops") and its terminal count ("1 conversation open in a
  terminal").** The pane lists them; the row's `terminal` tag says it.
- **The All, Needs you and Unread tabs above the list, and their counts.** They counted and filtered
  the conversation rows only, yet sat above the finding cards and shared their **Needs you**
  heading. The cards are the view of what needs you, and each row keeps its `⚑` and its unread
  dot (*the list has no tabs: every row is shown, the dot marks what changed since this browser last
  looked*).
- **The counts in the tab title (`(1⚑ 2) pi-loops`, `(2) pi-loops`) and the number on an installed
  page's badge.** A number that grows while the person works is pressure, not information
  (PRODUCT.md principle 6). The title has a dot (`• pi-loops`) and the badge no number while
  something is new; the cards say what (*the tab title has a dot while this project has a new
  decision or news, and the app badge is a flag, never a count*).
- **The number in a row's `⚑ N`.** The same reason: the row's `⚑` says a decision waits on you, and
  the cards under **Needs you** say which (*the list shows this project's conversations under a
  Conversations heading, grouped Today and Earlier when both are there, with the open one marked,
  and each row is its address*).
- **The count in "N new in other projects".** The same reason: the line says "New in other
  projects", and the project switcher is the way there (*what the machine has that this project
  does not is counted, apart*).
- **The Watch card's terminal line (`/new-trigger …`, `/cron add …`), its *Model: only once the path
  exists* row, and the `WATCH` tag over it in the transcript.** The rows are the plan; the
  terminal's question keeps the line. Which model runs, and when, is a cost detail the person does
  not choose. The card's heading says what the card is.
- **The Watch for… box's label, its "For example" caption, its project in the title, and the plan
  card's "Not right?" line.** The title and the placeholder say what the box takes, the examples
  are examples, and *Read it* reads the edited sentence again. The project is the one the list
  shows above the button, and the line under the field names it.
- **The Watch card's chips (Result, Repeats, Checks), its kind heading (*On a schedule*, *When
  something happens*) and its *Remembers what changed since the last run* row.** The card has the
  inbox question's grammar (M5b.4 prototype, variant C): the first option is the one button,
  *Other…* lists the rest, and each option says in its own words where the result goes, whether a
  rule repeats and whether a checker reviews each finding. The headline is the question the
  terminal asks, and the rows are the terminal's.
- **The watch receipt's name of the watch (*Set up ~/build.done appears · shows here · once*), and
  its *Not set up* and *Not set up: nobody answered in time* lines.** The receipt keeps the card's
  rows, which say what the watch is; its line says what was chosen. A proposal is written before
  the person is asked, so no create fails after the answer, and it waits without a timeout.
- **The thirty-minute wait of a watch question, and its answer through `/ui-response`.** The
  question is a record now (design 2.5), answered through `POST /watch/answer` whenever the person
  comes to it, from the page or a terminal.

- **`/inbox open` (start a new conversation from the run that filed a finding).** A fork writes a
  conversation, and the page's **Open the run** covers looking at the run. The terminal keeps it.

- **"After Stop, nothing queued starts a turn until you send again", and the "send queued (n)"
  button.** Owner decision, 2026-11-02: Esc in the terminal and Stop in the browser end the current
  turn only, as in 0.22.8, and what is queued runs once pi is idle, as messages queued in any chat
  do. In exchange the queue is visible and cancellable everywhere: the page keeps its per-row ✕ and
  "queued N ✕", and the terminal has `/cron queue [cancel <n|id>|clear]`. `test/web.test.ts`: *after
  Stop, the queue is untouched and runs on its own: Stop is pi's abort and nothing else*;
  `test/engine.test.ts`: *after Stop, the person's queued rows run once pi is idle, oldest first, one
  lane*; `test/web-page.test.ts`: *the queue lists requests from every source, in order* (no
  send-queued button after Stop).
- **pi's own built-in slash commands.** They do not exist in `pi --mode rpc`; there is nothing to
  call. The extension's own commands work.
- **`/login`.** Its OAuth flow has no rpc equivalent. Log in once with `pi` and the rest follows.
- **`--no-auth`, and loopback only under it.** The page is now an always-on chat with a shell
  behind it, so an unauthenticated page is refused in 0.24: there is no flag that serves one, and
  `pi-loops --no-auth` exits 2 saying so. The token is required on every address.
- **`--host`, `--allow-host` and `--port` on the command line.** The page outlives the command, so
  a flag on it would last until the next restart; its address is `[page]` in `config.toml`, and
  each flag exits 2 with the line to write there. A `--port` that is not a number is refused the
  same way, and a `[page] port` that is not one is reported at startup and leaves 4173.
  `test/cli.test.ts`: *the page's address flags are refused with the config.toml lines that replace
  them*.
- **`PI_WEB_TOKEN`.** pi-loops in the background serves the page, and it is not started from the
  shell that would set the variable, so an override there would hold only until the next restart.
  The token is `web-token` in the loops directory and nothing else: write your own there (letters,
  digits, `-` and `_`, at least 8 of them) and run `pi-loops restart`. A new token signs every
  paired device out (`test/page-server.test.ts`: *a new token signs every paired browser out*).
- **Ctrl-C in the terminal ends the session the way `/quit` does.** No terminal holds the page any
  more: `pi-loops` has exited before there is anything to press Ctrl-C on. `pi-loops stop` is what
  ends every conversation in the page, and each pi is still asked to quit with the signal it
  handles (SIGTERM, which pi takes as `/quit`) and waited for.
- **The terminal is told what became of the automation on the way out.** There is no way out from
  the terminal now: `pi-loops` prints the page's address and exits, and pi-loops keeps running
  loops whatever the page does. `pi-loops status` shows the page and what is open in it.

## Transport

- [x] Loopback by default. `[page] host` binds elsewhere, and only then does a bare address in Host get
      in. `test/page-server.test.ts`: *a foreign Host is refused, whatever it carries*.
- [x] Every write is checked for where it came from before its body is read. A POST carries the
      token in the `x-pi-web-token` header, never in its URL and never in a cookie; it is JSON or it
      is refused, except the waiting page's bodiless `/stop-turn`, which still needs the header. A form post that the browser attached the device cookie to writes nothing.
      `test/page-server.test.ts`: *a POST takes the token from the header, never from its URL*, *a
      refused POST writes nothing under the loops directory*.
- [x] The token never rides in a cookie, which every port on this machine is sent. A reload gets
      it by trading the device cookie and the secret the page keeps for this origin; the event
      stream, a file, a preview and the Background view open with a key minted for that address.
      `test/page-server.test.ts`: *a sniffed device cookie: a server on another port receives it,
      and nothing it does with it reaches /state, /prompt or the token*, *the event stream, a file
      and a preview open with a key minted for them, and not with the cookie or ?token=*.
- [x] A name you put in front of this — a reverse proxy, a hostname on your own network — is named
      in `[page] allow_host`, and nothing else is accepted under it.
      `test/page-server.test.ts`: *an allow-listed name passes, in any case*, *a foreign Host is
      refused, whatever it carries*.
- [x] **Every route keeps its own guards, the escape hatch included.** `/rpc` carries anything in
      pi's protocol this front end has not grown a button for, and refuses the commands of the routes
      that guard them (`prompt`, `steer`, `follow_up`, `abort`, `compact`, `fork`, `switch_session`,
      `cycle_model`, `cycle_thinking_level`, `extension_ui_response`) — reaching pi through it
      skipped the mid-turn refusal, the "one of this project's sessions" check, and the reset the
      attached browsers are owed when a session is swapped. It also refuses `new_session` and
      `clone`, which replace that session with no route to do the resetting: opening a fresh session
      is `/switch_session`-shaped work. `set_model`, `set_thinking_level` and `export_html` go
      through to pi as they are: a model set that way is not kept for the next session, as one set
      through `/model` is.
      `test/web.test.ts`: *the escape hatch cannot be used to skip a route's own guards*.
- [x] The routes that only read are only read from: `/state`, `/history` and `/stats` answer GET and
      nothing else. `test/web.test.ts`: *the routes that only read are only read from*.
- [x] A request another site started is refused on every route, whatever the browser attached. `test/web.test.ts`: *a request another site started is refused*.
- [x] One address that does not change between launches, and a device is added by pointing its
      camera at a QR — with the six digits as the fallback, never a curl command. On an address only
      this machine can reach there is no QR and no code: the dialog says so and puts each command
      that makes the page reachable (`tailscale serve --bg <port>`, `pi-loops restart`) on a line
      of its own with a **Copy** button.
      `test/web.test.ts`: *the token outlives the server*, *a phone gets in with the six-digit
      code*. `test/web-page.test.ts`: *adding a device shows a code and something to point a camera
      at*, *the QR encoder still produces the matrix a scanner was shown*, *on an address only this
      machine can reach, it says so instead of showing a useless QR or code*. A guess spends one of
      twenty tries, so a browser that is already signed in is recognised as signed in first —
      otherwise reloading a bookmark with a stale code on it burns the budget the phone needs.
      `test/web.test.ts`: *a signed-in browser reloading a stale pairing code does not spend a
      guess*.
- [x] The first browser on this machine gets in with one action. `pi-loops` prints one link with a
      one-use key and opens the browser on it, or says it could not, so a paste of that link works
      on the first try; on WSL the Windows browser is opened through `rundll32.exe`, then
      `cmd.exe`, and "opened" is said only once a browser has spent the key. `pi-loops open` prints a fresh link, and the door names it.
      `test/browser-open.test.ts`: *opened means the opener exited with a success code or is still
      running*. `test/cli.test.ts`: *what pi-loops prints once the page has the conversation*,
      *pi-loops open is a word of its own*. `test/web-page.test.ts`: *the door is a heading, one
      line per way in, and the code field*. Submitting six digits shows “Checking code…”. A refused
      code leaves the form available and explains how to get a fresh code without repeating the guess.
      `test/web.test.ts`: *a phone gets in with the six-digit code, and the page is installable*.
- [x] `/pi-loops web` opens the conversation you are in from inside pi, with no `pi-loops` on your
      PATH: the same link and opener, and the link copied to the clipboard. Checked by reading
      (`src/pi-loops.ts` cannot be imported by a test).
- [x] Pairing survives an upgrade: the token and the paired devices are files outside the package,
      so a device stays signed in across restarts and new versions. A browser paired before 0.24.0
      pairs once more, because its cookie held the token, which no cookie may hold now.
      `test/web.test.ts`: *the token outlives the server*. `test/page-server.test.ts`: *a new token
      signs every paired browser out*.
- [x] Events are incremental. The backlog a late-joining browser replays is bounded.
      `test/web.test.ts`: *the event backlog a late-joining browser replays is bounded*.
- [x] Events carry no credential and no oversized tool payload; the image bytes a message already
      contains travel with it, and the page renders them rather than fetching them. The page itself
      is handed the token — in a first visit's HTML, or for the device secret at `/token` — and
      nothing else is. The
      one event that could have carried a credential was pi's stderr, broadcast when it exits to say
      why: a provider that refuses to authenticate prints the key it was refused with, so that tail
      is capped and redacted before it leaves this process. `host.log`, in the owner's 0600 loops
      directory, has all of it, uncapped but masked by the same `redact` that masks the terminal and a shared gist.
      `test/web.test.ts`: *a credential in pi's dying words does not reach the page*.
