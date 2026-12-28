# The `pi-loops` command line

## Open a conversation

Run the command in the project directory.

| Where you are | What you want | Command |
| --- | --- | --- |
| Local interactive terminal | Open a browser conversation | `pi-loops` |
| Local interactive terminal | Stay in the terminal | `pi-loops --tui` |
| SSH or mosh session with a terminal | Run pi in the remote terminal | `pi-loops` |
| SSH or mosh session with a terminal | Print a browser link for the remote conversation | `pi-loops --web` |
| Shell script on macOS or Linux | Get one answer and exit | `pi-loops -- -p "List the files in this directory" </dev/null` |

`pi-loops tui` and `pi-loops web` also select the terminal and browser. Put pi options after `--`.
If standard input or output is redirected, bare `pi-loops` exits with status 1. The script example uses pi's print mode.
To use a different loops directory, set `PI_LOOPS_DIR` or pass `--loops-dir <dir>` before `--`.

In browser mode, the background process serves the page. At a local terminal the launcher starts
that process if needed, prints the link, and tries to open your browser. For example, a successful launch prints the following lines.

```
$ pi-loops
started pi-loops in the background
pi-loops: http://127.0.0.1:4173/c/424aba43-…/?open=c0ff…
  opened in your browser
```

The first line appears only when the launcher starts the background process. The printed link
contains a single-use key valid for ten minutes. The launcher prints `opened in your browser`
when a browser uses its separate launch key within eight seconds. You can close the terminal.

### If the browser does not open

- **On the same machine**, paste the printed link into the browser. This also works with `--no-open`,
  when Linux has no display, or when the browser cannot read the launcher's temporary file.
- **Over SSH or mosh**, the launcher prints the link without opening a browser. The default
  address, `127.0.0.1`, belongs to the remote machine. To use the link on your computer, forward
  the page port. For the default port, run `ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:4173:127.0.0.1:4173 user@host`
  in a second local terminal, using your SSH login. Leave the tunnel open and paste the link
  into your local browser. If the remote page uses a different port, use that port in both places.
  If SSH reports that the local port is in use, choose a free port for the first port number.
  Change the port in the browser link to match.
- **If you redirect standard output**, `pi-loops --web` prints the page address without a sign-in key.
  For a new browser or an expired link, use [a fresh sign-in link](#a-fresh-link-pi-loops-open-and-pi-loops-web).

#### How the launcher opens a local browser

The launcher opens a private file under `pages/open/` in the loops directory. The file sends the
browser to the conversation with a second single-use key. The key stays out of the process
arguments. The file is removed after the browser uses it or after one minute.

The launcher uses `open` on macOS, `rundll32 url.dll,FileProtocolHandler` on Windows, and
`xdg-open` on Linux. On WSL it uses `rundll32.exe` and falls back to `cmd.exe /c start` if
`rundll32.exe` cannot start. The Windows browser must be able to read the WSL path. A Linux
browser confined by snap or flatpak can also fail to read a hidden directory such as `~/.pi`.
In either case, use the link printed in the terminal.

An opener can exit successfully before a browser loads the page. If the launcher cannot confirm
that the browser opened, it prints the link before reporting the result. On Linux, it gives
`xdg-open` up to ten seconds to finish.

If the conversation is already open, the page reuses it and lists any pi options it could
not apply. If an older pi process still has the conversation open, the launcher can wait up to
15 seconds for it to stop. After three seconds it prints a progress message on standard error.
Once the background process is ready, the launcher waits up to 30 seconds for it to answer the page-open request.

### A fresh link: `pi-loops open` and `/pi-loops web`

```
pi-loops open [--cwd <dir>] [--loops-dir <dir>]
```

opens the page on the project's newest conversation (a new one when the project has none), with
the same output as `pi-loops`, except that it prints the link with its key with no terminal too,
because that link is what it is for; it opens no browser then. `--loops-dir` names the loops
directory, as it does for `pi-loops` and as `PI_LOOPS_DIR` does. Run it when a browser shows the door ("This browser has not been
here before."), or when the printed link has been used or is older than 10 minutes. Inside pi,
`/pi-loops web` does the same for the conversation you are in (a new one in the project when pi
has saved nothing of it yet, before its first answer or under `--no-session`), shows the same
lines, and copies the link to the clipboard (on WSL, the Windows clipboard). It adds
`  copied to the clipboard` only when `pbcopy`, `clip`, `clip.exe`, `wl-copy`, `xclip` or `xsel`
said it took the link; a copy through the terminal (OSC 52), which no terminal confirms, is tried
without a line. It needs no `pi-loops` on your PATH.

Both windows are complete pi sessions: each conversation in the page is a `pi --mode rpc` that
pi-loops runs for it, so the session file, your models, tools and extensions are the same either
way. What the browser cannot do is pi's own built-in slash commands, which do not exist in that
mode, and `/login`, whose OAuth flow has no equivalent — log in once with `pi` and the rest follows.

The page outlives the terminal. Closing the terminal, or Ctrl-C in it, ends nothing: the command
has already exited. A conversation nobody looks at stops after 15 minutes with no tab open and no
turn running, and the page keeps at most six open at once (the one used least recently and idle
goes first). Opening it again starts it again, with the same transcript. `pi-loops stop` closes the
page and every conversation in it.

### The address

`http://127.0.0.1:4173/` for the default loops directory. Bookmark it. A loops directory moved with
`PI_LOOPS_DIR` takes a free port, and `pi-loops status` names it. It asks for the same port again
at the next start, so a page left open finds pi-loops after a restart; a port taken by then gives way
to another free one. The token that guards the page
lives in `~/.pi/agent/loops/web-token` (mode 0600) and is kept between runs, so the address is the
same one tomorrow, and the first visit pairs the browser, so you never see the token again.
`GET /` opens the conversation you looked at last; `/c/<session id>/` opens a particular one. When
the conversation you looked at last was empty and pi never saved it, `GET /` opens a new conversation
in its project instead.

The address belongs to pi-loops in the background, so it is set in `config.toml`, not on the command
line ([configuration.md](configuration.md#page)):

```toml
[page]
port = 4200
```

then `pi-loops restart`. `pi-loops --port`, `--host`, `--allow-host` and `--no-auth` exit 2 and print
the lines to write.

There is a token at all because anything that reaches this server gets every conversation in it,
and "anything" includes a website you have open in another tab: it cannot read the answers, but
without a check it could still tell your agent what to do. The page sends the token in a header
that no other site can set, never in a cookie: a cookie goes to every port on this machine. What the
first visit leaves is a device cookie (`SameSite=Strict`, which is a browser's promise not to send
it on anything another site started) and a secret the page keeps for this address; together they
get a reloaded page its token, and the cookie alone opens nothing. So the cost of this to you is one
visit and then nothing.

When 4173 is held, `pi-loops` opens nothing and exits 1. An older pi-loops page (0.23 or before,
which ran in its terminal) gets
`pi-loops: an older pi-loops page is still open on 127.0.0.1:4173; quit it (Ctrl-C in its terminal) and this page takes its place within 30 seconds`.
Any other program gets
`pi-loops: 127.0.0.1:4173 is used by another program; set [page] port in config.toml, then pi-loops restart`.
Loops and rule checks run either way.

### From a phone

The page binds loopback, which a phone cannot reach. Two ways round it, and the first is better:

**Tailscale.** Leave the server where it is and put Tailscale in front:

```
tailscale serve --bg 4173
```

Your phone then opens `https://<machine>.<tailnet>.ts.net/` — TLS terminated on the tailnet, only
your own devices, and this server still bound to 127.0.0.1. It arrives here looking local and
carrying the tailnet name as its `Host`, which is accepted for that reason.

**The local network.** `[page] host = "0.0.0.0"` in `config.toml`, then `pi-loops restart`, binds
every interface; `host.log` names the address a phone on the same wifi can use. Anything that can
open the port is then talking to your conversations, which is why the token is never optional.

`tailscale funnel` is the same shape and puts it on the open internet; the token is what stands
between that and anyone.

Either way the phone has to get in once, and the token is 32 hex characters, which is fine to click
and miserable to type. So: press **add device** in the browser you are already signed in on. It
shows a **QR code** — point the phone at it and it is in, having typed nothing — and the same six
digits underneath for when a camera is not the thing you want to use. From a terminal, `pi-loops pair`
makes the same code and names the addresses that device can open:

```
$ pi-loops pair
pairing code for another device: 482913 (10 minutes)
  on that device, open http://192.168.1.20:4173/ and type it
```

A code exists only when you ask for one, with the button or with `pi-loops pair`. Opening a
conversation does not make one, so no other program on the machine can spend its twenty guesses
before you need it.

The QR encodes the address *this browser reached the server on*, which under `tailscale serve` is
the tailnet name and is the one that works from anywhere on your tailnet. If the window you press it
in is on `127.0.0.1`, there is no address to put in a QR that would work from a phone, and it says
so instead of showing you one that does not.

A code is good for one use and lasts ten minutes; twenty wrong guesses disable it until you ask
for another.

On a network you do not own, remember that `[page] host` is plain http: every request the page
makes carries a token that outlives the process, and anyone on the wire can read it. That is the
case `tailscale serve` exists for.

The phone has a page only while pi-loops runs in the background. Until something runs `pi-loops`
(or a pi window, or the service unit in
[Running pi-loops under your own service manager](#running-pi-loops-under-your-own-service-manager)),
there is nothing on 4173 to answer it.

Add it to the home screen and it opens without browser chrome: there is a web app manifest, and no
service worker — nothing here is worth caching, and a stale copy of a live front end is worse than
no copy.

A browser that has never been here (a different one, or after clearing cookies) gets a page saying
so. Run `pi-loops` from a terminal on this machine and it opens a window that works from then on,
or open the single-use sign-in link it prints.

### No token, no longer

`--no-auth` is gone in 0.24: the page is always on and always behind its token. A page that runs
whether or not a terminal is open, with a shell behind every conversation, is not one to leave open
to every program on the machine.

### Opening a conversation you already have

The page starts a `pi --mode rpc` for each conversation it opens. Picking up where you left off
uses pi's own words for it:

```
pi-loops --continue                  # the newest conversation in this directory, in the page
pi-loops --session <id-or-prefix>    # a particular one
```

`pi-loops` finds the conversation the way `pi-loops export` does and asks the page for it. An id it
cannot find is refused, with exit 1. `--resume` is pi's picker, which the page has as **resume**
(`/resume`), so `pi-loops --resume` exits 2 and says so.

A flag for pi goes after `--` when there is one: `pi-loops --web -- --session <id>`. A flag that is
not this command's placed before `--` is refused with the command line to use, rather than dropped.
The page keeps a conversation's pi arguments under `pages/`, so it reopens the same way after an
idle stop or a restart; `--api-key` is refused for that reason (exit 1), and the line says to set the
provider's environment variable instead.

A conversation a terminal holds can be open in the page at the same time. A message sent from the
page is then answered in the terminal, and the page says so.

### Starting over, without leaving the window

The context is finished with far more often than the window is, so the things you do between turns
are in the page rather than in the terminal that launched it:

| | |
|---|---|
| **clear** / `/clear`, `/new` | start a new session here |
| **resume** / `/resume` | go back to an earlier session in this project |
| **compact** / `/compact <what to keep>` | summarise what is there and carry on |

Nothing is deleted by any of them. The session you leave is a file on disk, and **resume** lists
this project's sessions newest first, each labelled by what was said in it rather than by a
filename. Compaction reports what the context was, what it became, and what the summary cost.

Underneath, **clear** and **resume** are pi's `switch_session`: the session is replaced inside the
process that is already running, so the model, the MCP connections and the extensions are the same
ones, rebuilt against the new session. That is what `/new` and `/resume` do in the terminal, and
automation follows it the same way: pi-loops keeps running through the swap, and the conversation's
plain jobs move with it to whichever window now holds it.

One thing the front end adds on top of the swap: **resume** puts the session back on the model it
was last using. pi re-resolves the launch command line's `--model` on every swap — and the launcher
supplies one from the model you last chose ([configuration.md](configuration.md#what-is-remembered-between-sessions))
— so without this, going back to a conversation had with one model landed it on a different one. If
the model it used is not available any more (credentials gone), the session stays on the one it has
and `host.log` says which model it could not go back to.

Both are refused while a turn is running, because the swap would abort it: stop the turn first. A
session started this way is named by the front end rather than by pi, which is invisible everywhere
except that its filename does not contain its session id — pi and pi-loops both identify a session
by the id in its header.

## Getting the command onto your PATH

`pi install` puts this package under pi's managed directory rather than on your `PATH`, so the
command that is meant to start your sessions is at first reachable only by absolute path. The
extension does that step for you, with no question: the first interactive pi session after
`pi install` writes the launcher into the first of `~/.local/bin` and `/usr/local/bin` that is on
your `PATH`. On Windows, where neither is conventional, it uses the directory that already puts
`pi` itself on `PATH` when those two are absent. Also on Windows only: once a launcher of ours is
already visible on `PATH`, repair and uninstall act on it even if `pi` has moved or left its
directory. A launcher that is somebody else's, or another live copy's, does not hide it. With no
launcher of ours, an existing `pi-loops` command on `PATH` (`pi-loops.cmd`, `pi-loops`, or a
`.exe`, `.com`, `.bat` or `.ps1` of that name) is left alone rather than shadowed, and nothing is
written.
The file is `pi-loops`; Windows gets that file for
Git Bash and a `pi-loops.cmd` beside it for cmd and PowerShell, because those shells run no file
without an extension. It says so in one line:

```text
[pi-loops] added pi-loops to ~/.local/bin; /pi-loops uninstall-launcher removes it
```

It writes only where nothing named `pi-loops` (and no `pi-loops.cmd` on Windows) is there yet. A
link, even one that points nowhere, a directory, or a file it cannot read counts as something there,
and each file is created only if it does not exist, so the write never goes through a link at that
name. The directory itself may be a link to a directory, as a dotfiles `~/.local/bin` often is. A
`pi-loops` this project did not write, such as your own wrapper, is left alone, and so is one that
runs another copy of this package still on disk, which is that copy's to keep. With no target
directory on your `PATH`, or with the one on your `PATH` not made yet, nothing is written and
nothing is said: a session start never makes a directory. When the write fails, for example because
`/usr/local/bin` belongs to root, one warning line says why, and no later session tries that
directory again; a `PATH` that names another directory is a new try. A checkout never writes a
launcher that is not there.

Afterwards the extension keeps that launcher current: if the copy it runs is not there any more
(pi installed the package by the other route), or that copy is the one now running and the node has
changed, the next session rewrites it and says so in one line.

To remove it, and stop every later session from writing it again:

```text
/pi-loops uninstall-launcher
```

```bash
pi-loops uninstall-launcher
pi-loops uninstall-launcher --dir ~/bin
```

`--dir` needs a directory after it, here and on `install-launcher`: a `--dir` with nothing after it,
or with a flag after it, is a usage error (exit 2), not the default directory.

It removes only a launcher of ours that this copy keeps, both files on Windows. For any other file
named `pi-loops` or `pi-loops.cmd` it says whose file it is, leaves it as it is, and exits 1.
Either way it remembers the choice in `ui.json`.

To write one yourself, after `uninstall-launcher` or into another directory, run it from inside pi,
where the extension is already loaded:

```text
/pi-loops install-launcher
```

or from the directory pi installed the package into — `~/.pi/agent/npm/node_modules/@alphacoder-v0/pi-loops`
for a `pi install npm:` package, `~/.pi/agent/git/<host>/<owner>/<repo>` for a `pi install git:` one,
which is the way in on a machine where pi itself is never opened:

```bash
node src/cli-entry.mjs install-launcher
node src/cli-entry.mjs install-launcher --dir ~/bin
```

`install-launcher` clears the choice `uninstall-launcher` remembered. Like the automatic write, it
does not replace a `pi-loops` that is somebody else's, or one that runs another copy still on disk:
it says whose it is and exits 1, and inside pi it does not ask first. Remove that file, or pass
another `--dir`.

It writes a small `sh` script that names the node you ran it with (the `node` on your `PATH` when
pi runs in a single executable application that embeds node, whose binary does not run a script it
is given; with no such node, it writes none and says why) and the package it lives in — a
launcher rather than a symlink. Neither path is trusted for ever: if the package is not where it
was, the launcher looks in both of the directories above (the ones pi installs into, under the agent
directory this was written with), so installing again by the other route does not break it, and if
that node has gone it falls back to the `node` on your `PATH`. When no copy is in any of them it
prints one line saying to run `install-launcher` again — from inside pi, or from wherever pi has put
the package now — instead of a Node stack trace about a missing file. On Windows it writes the `sh`
script for Git Bash and `pi-loops.cmd` beside it, a batch script with the same job: cmd and
PowerShell run no file without an extension, and Git Bash does not look for `.cmd` when the command
is typed as `pi-loops`.

## Upgrading

```bash
pi-loops upgrade                     # install the newest release
pi-loops upgrade --check             # say whether there is one, and stop
```

It asks where this copy came from for the newest release. An npm install asks npm
(`npm view <name> version --json`), the same source `pi update --extensions` uses, so a machine that
reaches npm and not GitHub still upgrades; where pi runs another package manager and `npm` is
not on PATH, and on Windows, it asks the repository instead. A git install or a checkout reads release tags from its
repository (`repository.url` in its `package.json`, so a fork upgrades from the fork) and takes the
highest `vN.N.N`, comparing numerically, so `v0.10.0` beats `v0.9.0`. Release candidates and
branch-shaped tags are ignored: those are not things to move someone onto without being asked.
Each lookup waits at most 20 seconds (an npm lookup that falls back to the repository makes a
second one); when it gets no answer, it says so and stops. Then it runs
`pi install` for the newest release.

The spec it installs follows how this copy was installed, because a spec from another source adds a
second package instead of replacing this one. A git install gets `git:<host>/<owner>/<repo>@<tag>`.
An npm install gets its spec from the entry pi recorded in `settings.json`: pinned to an exact
version, it is pinned to the new one (`npm:@alphacoder-v0/pi-loops@<version>`); installed without a
version, with `@latest` or with a range, it gets `npm:@alphacoder-v0/pi-loops@latest` — not the bare
name, which over an existing install makes npm keep the range it saved and install nothing, and not
an exact version, which pi would then skip in every later update. If there is no entry to read, it
pins.

`pi update --extensions` does something different and both are useful: for a git package it
reconciles the clone to the ref already pinned in your settings, which is how you repair a clone,
not how you take a new version. For an npm package installed without an exact version it does take
the newest release, and `upgrade` and it then agree.

After `pi install` exits 0, `upgrade` reads the version of the copy on disk, and reports from that,
not from pi's exit status. Then it asks pi-loops in the background to restart on the new version
now, with no wait for the installed files to stop changing and no wait for the backoff of a failed
try. When loops, plain jobs, rule checks, answers or turns in the browser page are in flight, the
background answers that it waits for them, 30 minutes at most from the ask, and `upgrade` ends with
that answer. What still runs after 30 minutes is cut: a loop's run or a plain job's turn that is cut runs again in the new process, and a rule check that is cut is not run again, and the run an answer resumed ends `unfinished` and
is not run again.
Otherwise `upgrade` waits for the result. The new copy has a minute to start; when no result has
come after 2 seconds, `upgrade` prints `waiting for pi-loops 0.24.6 to start in the background…`.
The old process then lets a turn in the browser page finish, for up to two minutes, as `pi-loops
restart` does. It starts no background that is not running. It ends with one of these, where
`0.24.6` is the new version:

```
upgraded to 0.24.6
pi-loops in the background restarted as 0.24.6 (pid 5151)
```

- `pi-loops is not running in the background; it runs 0.24.6 when it starts again` after the first
  line, also exit 0.
- `pi-loops in the background (pid 4242) runs 0.24.5 until its runs and page turns in flight end,
  30 min at the latest, then restarts as 0.24.6 by itself; pi-loops status says what it waits for,
  and pi-loops restart restarts it now and cuts them` after the first line, also exit 0.
- `upgraded to 0.24.6, but it did not start in the background (<why>); pi-loops 0.24.5 keeps running
  there. See <loops dir>/host.log` (exit 1). `<why>` is the new copy's own error line when it wrote
  one (a pi too old for it, a syntax error), or how it ended. The old process tries it again later
  (see [pi-loops in the background](#pi-loops-in-the-background)).
- `pi-loops in the background (pid 4242) has not restarted yet; see <loops dir>/host.log` after the
  first line (exit 1): no answer, or no result within about four minutes.
- `pi-loops in the background (pid 4242) still runs 0.24.5 and did not start 0.24.6; see <loops
  dir>/host.log, or run pi-loops restart` after the first line (exit 1): it is leaving already, it
  was loaded from another copy, which did not change, or its copy is a git install, which it does
  not follow by itself (see [pi-loops in the background](#pi-loops-in-the-background)).
- `pi install finished, but <package dir> still says 0.24.5: nothing was upgraded` (exit 1), or
  `pi install finished, but the package.json in <package dir> cannot be read: see pi's output above`.

A background from before this restart (0.24.4 and earlier) does not know the request. `upgrade`
then prints `pi-loops in the background (0.24.4, pid 4242) cannot restart itself; asking it to make
way for 0.24.6`, and replaces it as a pi window with a newer pi-loops does: it asks the old process
to make way and starts the new copy. When the old process has not left after 2 seconds, it prints
`waiting up to 2 min for a turn in the browser page to finish…`, as `pi-loops restart` does. A start
that fails after the old process has left prints
`upgraded to 0.24.6, but it did not start in the background (<why>) after pi-loops 0.24.4 made way
for it. See <loops dir>/host.log; pi-loops start tries again` (exit 1). The command that runs this is
still the old one in memory, so the move to the first release that has it prints the old last line,
``upgraded — restart pi, or `pi-loops` again, to load it``, and needs that restart once.

When pi windows are open, a last line says `2 open pi windows still run the pi-loops they loaded;
restart them to load 0.24.6`. pi-loops in the background loads the new version by itself in any
case: at once after `pi-loops upgrade`, and about a minute after `pi update --extensions`, or when
the runs in flight end, 30 minutes at most.

When the newest release is installed already, `upgrade` prints `already up to date` and installs
nothing. pi-loops in the background can still run an older version than that copy: its restart on
the copy failed, or `pi update --extensions` installed the copy a moment ago. `upgrade` then asks it
to restart on the copy in the same way, and ends with the same lines and exit status, but without
`upgraded to 0.24.6` and without the line about open pi windows. A copy that did not start reads
`pi-loops 0.24.6 did not start in the background (<why>); pi-loops 0.24.5 keeps running there. See
<loops dir>/host.log` (exit 1). `upgrade --check` asks nothing.

### Return to 0.22.8

To go back to 0.22.8, stop pi-loops while this version is still installed, then install 0.22.8:

```bash
pi-loops stop
pi install npm:@alphacoder-v0/pi-loops@<version>   # <version> is 0.22.8
```

This version writes `jobs.json` in a form 0.22.8 does not read: before you start 0.22.8, put back
the file the upgrade kept (`mv ~/.pi/agent/loops/jobs.json.v2.bak ~/.pi/agent/loops/jobs.json`).
Loops you made or changed since the upgrade are not in it. With no such file (this version was the
first you installed), move `jobs.json` away instead: 0.22.8 refuses the version 3 file, and starts with
no loops only when there is none. Rules are read as they are. 0.22.8 does not run the plain jobs of closed
conversations, and it ignores the files that only later versions write, so nothing still waiting
for a conversation is delivered: rule results, plain-job prompts waiting for their conversation, claimed
findings, `/goal` continuations, recipe hand-offs, `inject_and_run` pushes and messages sent from
the browser. Let them drain first (`pi-loops status` lists them). It also ignores the built-in
tools later versions record on a loop, so a loop made in a chat with fewer of them runs with pi's
default tools; and it has no window guard, so a plain job's prompt in an open window runs as your
own message would, with no question before a dangerous command.

The stop is remembered in `~/.pi/agent/loops/ui.json`, and 0.22.8 keeps it. After you upgrade again,
pi-loops stays stopped until `pi-loops start`, or until `pi-loops` opens the browser page, which starts it.

## The tools

The rest of the command line does not need a pi session and has no build step; it resolves pi's
packages the way pi-loops does. `PI_LOOPS_DIR` selects the loops directory, as everywhere.

```
pi-loops sessions [--all] [--limit <n>] [--cwd <dir>]
pi-loops inspect <file>
pi-loops export [--session <id>] [--cwd <dir>] [--output <file>] [--exclude-triggers]
pi-loops import <file> [--cwd <dir>] [--activate-triggers=off|ask|on]
pi-loops start [--foreground] | stop | restart | status [--url] | abort <run-id|trace-id|session-id>
pi-loops recipe list | show <name|path> | add <name|path> [--cwd <dir>] [--level report|propose|act] [--overwrite]
pi-loops inbox list [--all] [--cwd <dir>] | claim <id> | dismiss <id> [--reason <text>] | cancel <id>   [--json]
pi-loops events list [--limit <n>] | replay <id>
```

`-h` or `--help` anywhere in a subcommand's arguments before a `--` prints that subcommand's usage
and exits 0 without doing anything else; `pi-loops -h`, `pi-loops help` and `pi-loops --help` are the same. After `--` they are pi's.
`pi-loops --version` (or `-v`) alone prints the pi-loops version, such as `pi-loops v0.24.2`;
`pi-loops --tui -- --version` prints pi's.
A command typed wrong, such as a missing archive path, a flag the command does not read
(`status does not take --json`) or a word it does not read (`export: unexpected argument "out.pisession"`),
prints `pi-loops: <what is wrong>` and that command's usage, and exits 2. With `--json`, `pi-loops inbox`
answers an unknown subcommand, a missing finding id and a `--reason` with no text as any other
failure, so a program reads one object: exit 1 and `{"error": …}` ([downstream.md](downstream.md)
§3). A flag it does not read is refused before that, with exit 2 and no JSON. Any other error prints only its line and exits 1. An unknown command
names itself and the version you run, and exits 2.

The command line reads, triages one finding at a time, moves sessions and replays a stored event.
It never creates or removes jobs, rules or recipes: there is no `cron remove`, no `recipe remove`
and no `inbox clear`. Creating and removing
jobs, rules and recipes are slash commands, because each asks a person first and records what it did
in the session's control-plane audit.

## sessions, inspect

`sessions` lists this project's sessions (`--cwd <dir>` names another project) newest first, one line each: the first sixteen
characters of the id, when the session started, the automation it
has (`[2 cron, 1 trigger]`, or `[automation off]` when all of it is disabled), then
`[goal: waiting on you]` when the session's goal waits for your answer, and what was first
said in it — the session's name if it was given one, otherwise the first message, cut at eighty
characters. `--all` lists every project and puts the cwd after the id. `--limit <n>` shows at most
`n` (default 20); a whole number of at least 1 is required, and anything else is refused rather than
read as an offset. The id is what
`export --session` accepts; a unique prefix will do. `inspect` prints an archive's schedules, prompts, rules and gates without
writing anything, which is what you want before restoring on a machine you care about.

## export

Bundles a session's transcript with the automation that session created — its cron jobs, trigger
rules and loop state — into one `.pisession` archive.

With no `--session`, the newest session recorded for `--cwd` (default: the current directory) is
taken. `--session` accepts a full id or a unique prefix. `--exclude-triggers` drops every automation
sidecar.

```
pi-loops export --session 01a084a0-1c2d --output ~/backups/api.pisession
```

## import

Restores an archive into `--cwd` (default: the current directory), rewriting ids, project and
machine so the automation runs where it landed.

`--activate-triggers=off|ask|on` decides what happens to the automation the archive carries, and
means the same thing here as in `/session-import`. The default is `ask`: the import leaves it
disabled and then asks once, where there is a terminal or a UI to ask in, whether to enable what
was enabled in the source. `off` never asks; `on` activates it as part of the import.
Importing the same archive twice adds nothing the second time.

## resume

The pause that an upgrade from 0.24.2 or earlier begins (the CHANGELOG's upgrade notes) ends by
itself when no older pi-loops runs in this loops directory: no window of 0.22, and no older pi-loops
in the background. You do not need to run anything. When nothing older runs, the start that converts
the directory ends the pause at once. Otherwise pi-loops in the background and each open pi look
again at every tick (30 seconds), and end the pause on the second look in a row that finds nothing
older, so it ends within about a minute after the older one closes.

`pi-loops resume` makes that check now: loops, plain jobs and rules run again. It refuses while an
older pi-loops still runs here, and names its pid. With no pause it says `pi-loops is not paused`.

While the pause holds, `pi-loops status` prints the pause line first, with the pid of each older
pi-loops it sees, and `start`, `restart`, `export` and `import` print it after their own lines,
because any of them can be the first command after an upgrade. Each of them first makes the same
check as `resume`, so none of them prints a pause that has nothing left to hold it. A `pi -p` or
`pi --mode json` run that starts with the pause in place writes the line once to stderr, so its
stdout stays the answer.

## pi-loops in the background

`pi-loops status` prints the process status, including its pid, version, start time, current work,
conversations held by windows, and log path. If it is stopped, the command says why. The older
spellings `pi-loops host status|abort|stop|start` and `/cron host` still work.

```
$ pi-loops status
pi-loops
  pid 2949521 on box, started 2026-09-09 13:33, model openai-codex/gpt-5.5
  pi-loops 0.24.2 · 1/1 loops, 0/0 rules enabled · inbox: 0 new
  started by the shell that ran pi-loops
  conversation 424aba43-0c1f "fix the flaky login test" open in pid 939915 (tui)
  running nightly (run-97ffb250) since 2026-09-09 13:34: check the repo issues
  3 messages waiting for 2 conversations, 1 could not be delivered
    424aba43-0c1f: 2 waiting · oldest 5m · 1 could not be delivered · open in pid 939915
    9e1f3b07-77a0: 1 waiting · oldest 30s · closed
```

The waiting lines appear when something waits to be delivered to a conversation (in
`requests/<session>.jsonl`): how many, how long the oldest has waited, how many failed three times
and go to the inbox next, and where the conversation is (`open in pid <pid>`, `in the background`,
or `closed`, one pi-loops is not running a turn in). They are read from the files, so
`pi-loops status` prints them with pi-loops down too, after the line that says it is not running.

`pi-loops stop` stops it until `pi-loops start`, `/pi-loops start` or `pi-loops` opening the page
(which prints `pi-loops was stopped by hand; it runs again now (loops and rules resume)` before the
address), and waits up to 15 seconds for
it to exit; a process that has not exited by then (its event loop blocked) gets SIGKILL. The page
stops with it, and so does every conversation open in it:
`  the page and its 2 open conversations closed with it; pi-loops start opens it again`. `pi-loops
start` starts it now, even with nothing to run yet. `pi-loops restart` stops it, waits until the old
process has exited (SIGKILL after 180 seconds), and starts it. A restart, and an upgrade that a pi
window with a newer pi-loops asks for, first wait up to two minutes for a turn in the browser page to
finish, so a conversation open there is not cut off mid-answer; a restart first prints `waiting up
to 2 min for a turn in the browser page to finish…`, and `pi-loops` opening the page prints the same
line when the older process has not left after 2 seconds. A pi window that is quitting asks for the
upgrade and does not wait: the next window or `pi-loops` starts the new version. A plain `pi-loops stop` ends it at once, and one
run during that wait ends the wait. A restart or an upgrade asked for while it already waits is
answered `already leaving` and does not start the wait again. With `--help`, each of these prints its
usage and does nothing else.

pi-loops in the background follows its own copy on disk. Every 30 seconds it reads the version in
the `package.json` of the directory it was loaded from. When that version is higher (an update by
`pi update --extensions` or `pi-loops upgrade`) and the files have not
changed for two looks, it starts the new copy and keeps running. The new process does everything a
start does up to its claim, then asks the old one to make way, as a newer pi window does; the old
one lets a turn in the browser page finish and leaves, and the new one takes over. The hand-over
writes no stop or start mark, keeps the environment the old process had, and does not touch the
crash count. With runs or page turns in flight, the old process waits until they end, 30 minutes at
most, and `pi-loops status` prints, after the version line, `  pi-loops 0.24.6 is installed; taking
over when the run or turn in flight ends, at 14:35 at the latest`. Only a higher version counts; the
same version with other files, or a lower one, is left alone (`pi-loops restart` loads it).
A pi window or a `pi-loops` command that loads the newer copy first leaves the hand-over to the
old process when that process follows the same copy: it does not ask it to leave, and runs in
flight end first, 30 minutes at most, as above. A background that follows no copy or another one, or one from before this
release, is asked to make way as before: the old one waits only for a turn in the browser page,
which can interrupt a run. A loop or plain job runs again in the new process. A rule check does
not run again. Use `/pi-loops start` in a window with the newer pi-loops or `pi-loops restart`
to run the new version at once.

When both copies of pi-loops have the same version, a window with a newer pi asks the background
to restart only if it can pass along that installation of pi. A newer pi embedded in the window
alone leaves the background running. Scheduled work can finish while that window stays open.

It follows only a copy that an installer put there: the directory is under a `node_modules`
directory and has no `.git` entry. That is where `pi install npm:…` and `pi update --extensions`
put the package. A checkout and a git install are not followed, because a `git checkout` of any
branch changes them, and that branch would then run with nobody at the keyboard. For a higher
version in such a copy, the process starts nothing and writes one line in `host.log`, once for each
version: `pi-loops 0.24.6 is on disk, but this process (0.24.5) starts a newer copy by itself only
from an install under node_modules, and its copy is a checkout or a git install; pi-loops restart
runs 0.24.6`. `pi-loops restart`, or a pi window that runs the newer version, loads it.

From the start of the new copy until it has taken over, the old process starts no run of a loop,
a rule check, a plain job or an answer: it would stop that run on its way out, and the new process
would run it a second time. What comes due in that time waits in its queue, with no attempt counted,
and the new process runs it. A run in flight is not touched. When the new copy does not take over,
the old process runs what waited.

When the new copy does not start (files missing, a syntax error, a pi too old for it, or not ready
within 60 seconds, after which it is stopped, and ended 10 seconds later if it has not left), the old process keeps running, and says so in `host.log`, in `pi-loops status`
(`  ! pi-loops 0.24.6 is installed but did not start (<why>); 0.24.5 keeps running; next try
14:05`), on the Background view, and once to every open pi: ``pi-loops 0.24.6 is installed but did
not start (<why>); pi-loops 0.24.5 keeps running in the background and tries it again at 14:05. See
host.log; `pi-loops upgrade` tries it again at once``. It tries again after 5
minutes, then 30 minutes, then every 6 hours, and at once on `pi-loops upgrade`, also when there is
no newer release to install. When the new process
has taken over, it tells every open pi once: `pi-loops in the background now runs 0.24.6 (it ran
0.24.5): the installed copy changed`. A pi opened before the update keeps the pi-loops it loaded;
when that is older than the background, it says once `[pi-loops] pi-loops in the background runs
0.24.6, and this window still runs 0.24.5: restart this pi to load 0.24.6` (pi windows of this
release and later). The new process is started with `PI_LOOPS_SUCCEEDS` set to the old one's pid;
it is for pi-loops alone, and the process that reads it removes it from its environment.

`pi-loops abort` takes three kinds of id. `abort <run-id>` interrupts one run and `abort <trace-id>`
one rule check, both through pi-loops in the background (short trace ids are accepted). `abort
<session-id>`, a full id or a unique prefix of one pi-loops knows (a conversation with a lease or a
queue), stops the turn running in that conversation in a terminal's pi, in the browser's pi, or in
pi-loops in the background. It does not reach a `pi -p` or `--mode json` run: such a run reads no
requests, and nothing else may stop a turn in a conversation a live process holds. That stop is a
request in `requests/<session>.jsonl`, read by whichever process holds the conversation, so it needs
no socket; a run id whose process does not answer goes the same way when a lease names it. It stops
only a turn that began before you asked, so a stop that arrives late never stops the next turn, and a
held turn it stops is done: pi-loops does not ask that prompt again. `abort` waits up to 5 seconds
and ends with one of three lines: `stopped the turn in session <id>`; `nothing was running in session
<id>` (exit code 1); or `stop queued for session <id>; it takes effect when that conversation's pi or
pi-loops reads it`. A prefix shorter than 8 characters is read as a trace id. A prefix that fits more
than one session, or a run id prefix that fits more than one running turn, lists them and exits 1.

The times are the local time of the machine pi-loops runs on, with no offset
([loops.md](loops.md#time-and-which-clock-it-is)).

### The Background view

What pi-loops in the background is doing is a view of the page, at `<page address>background`
(`http://127.0.0.1:4173/background` for the default loops directory). With no conversation to open
and no project to start a new one in, `GET /` shows it too. `pi-loops status --url` prints the page's address with its token, for a
browser that has not been there yet:

```
$ pi-loops status --url
http://127.0.0.1:4173/?token=3f9c…
```

The view lists every loop of every project first: its name, its project, its schedule, `on`,
`paused` or `proposed` (it waits for your yes), its next run and how its last run ended. Every rule
of every project follows when one exists, as the rail words it: what it watches for, its action,
its project, `on`, `disabled` or `proposed`, `once` or `repeat`, and when a fire-once rule fired.
Then it lists every conversation that is open somewhere or has a plain job, a rule or something
waiting, with where it is (`a terminal`, `this page`, `the background`, `closed`). Then a Since you
last looked section: one line per project that ran a loop or filed a finding since the latest look
(`/inbox` or the page's **Mark project seen**), for example `pi-loops: 3 runs (1 failed) · new findings`,
its new findings marked, not counted. Then what is running, what waits in the words `pi-loops status` uses, the budget, failing
loops (three failures in a row, as `/cron` marks them), recent runs and MCP servers, every time in the browser's own format and no pid. It refreshes
every 15 seconds and keeps the place you had scrolled to. On a phone, each table row is a block of lines, each line with its column's
name. `/background.json` is the same as JSON: the loops in `loops`, the rules in `rules`, and each project's activity
since the latest look in `sinceYouLooked`, one `{ cwd, runs, failed, findings }` row per project
(`findings` is a count there).
It is behind the page's token, like every other address of the page. A browser that paired before
and reaches it with its device cookie alone first trades the cookie and the secret it keeps for the
token, then opens the view; the cookie alone shows nothing of it. The same holds for `GET /`: a
cookie alone starts no conversation, and the page it gets starts one with the token.

`pi-loops status` has a `page:` line for it: `  page: http://127.0.0.1:4173/ · 2 open conversations`,
or why there is none (`  page: waiting for 127.0.0.1:4173 (an older pi-loops page holds it)`). A
conversation open in the page reads `  conversation 424aba43-0c1f open in the page (pid 939915, 1 tab,
idle 3m)`. A conversation is named by the first 13 characters of its id, which only conversations
started in the same millisecond share, followed by its name or first message (at most 40 characters)
when its session file has one. The terminal, the page and the Background view name it the same way,
and `--session` takes it.

The token is kept in `web-token` (0600) in the loops directory, so a bookmarked address and a paired
phone keep working after pi-loops restarts. A stolen token reaches every conversation for as long as
pi-loops runs. To retire one that was shared, remove `web-token` and run `pi-loops restart`: the new
process makes a new token, and every browser signs in again. A token file other users can read or
write is set back to 0600 when pi-loops starts, and one that another user owns is refused.

### Running pi-loops under your own service manager

`pi-loops start --foreground` runs pi-loops in the terminal until it is stopped, for a service
manager that you set up. pi-loops writes no unit itself. A systemd user unit, with the path to
`pi-loops` filled in, at `~/.config/systemd/user/pi-loops.service`:

```ini
[Unit]
Description=pi-loops

[Service]
ExecStart=<path to pi-loops> start --foreground
Restart=on-failure
RestartPreventExitStatus=78

[Install]
WantedBy=default.target
```

Then `systemctl --user enable --now pi-loops`. Keys saved with pi's `/login` reach the process; keys
exported only in a shell do not. The unit is also what keeps the page up: until something runs
`pi-loops`, a pi window or the unit, a phone has no page to open.

The exit status tells systemd what happened:

- 0: stopped by hand (`pi-loops stop`, SIGTERM, SIGHUP), or asked to make way for a newer
  pi-loops. `Restart=on-failure` leaves it stopped.
- 78: it cannot run here (the package or pi has moved). `RestartPreventExitStatus=78` leaves it
  stopped.
- 75: a newer pi-loops is installed and ready. `pi-loops start --foreground` starts it itself, in
  the same unit, and goes on waiting, so the manager sees 75 only when the process that it ran
  leaves for that reason within 10 seconds of its start. The command that waits stays the code it
  was started with: it only starts the process and waits for it.
- Anything else: a crash, which systemd restarts.

After `pi-loops stop`, `systemctl --user start pi-loops` starts it again, and so does the next login,
as with any systemd service. Started during a crash pause, the unit's process waits it out (half an
hour, longer for each pause in a row) and then runs; `/pi-loops start` ends the pause at once. `pi-loops start` and
`pi-loops restart` start a process of their own that the unit does not manage, and so do a pi
window when it upgrades pi-loops and `pi-loops upgrade` when the unit runs 0.24.4 or earlier. The
background's own hand-over stays in the unit. While one of those runs, the unit's process finds it and exits 0.
To hand it back to the unit, run `pi-loops stop`, then `systemctl --user start pi-loops`. A LaunchAgent restarts every non-zero exit when `KeepAlive`
has `SuccessfulExit` false, so under launchd an exit of 78 is restarted too.

When pi-loops is stopped, `status` says why: stopped by hand, `PI_LOOPS_HOST=off`, `[host] auto =
false`, paused after repeated crashes, or a start that failed and when it is retried. The channel is a
unix socket at `host-service.sock` in the loops directory, created 0600 — a named pipe
(`\\.\pipe\pi-loops-<hash>`) on Windows, where a file socket does not exist — and it is read-mostly
on purpose: a background process you could prompt would be a second chat. Besides status, abort and stop
it accepts only `run` (a window's `/cron run` of a loop that already exists), `upgrade` (a window
running a newer pi-loops asking the old process to make way) and `handover` (`pi-loops upgrade`
telling the process that a newer copy is installed).

## recipe

```sh
pi-loops recipe list                       # the packaged recipes, and which are installed in this directory
pi-loops recipe show issue-loop            # its files, jobs, levels, setup script
pi-loops recipe add issue-loop [--cwd <dir>] [--level report|propose|act] [--overwrite]
```

Shell `add` copies the playbooks to `.agents/skills/<name>/` and writes an install record. In a Git
checkout it also adds the directory to `.git/info/exclude`. The default is the lowest supported
level. An edited copy is kept unless you pass `--overwrite`.

To run the setup script and create the jobs, open pi in the project and use `/recipe add` with the
same name or directory you gave the shell. For a [local recipe](recipes.md#try-a-local-recipe),
keep the path prefix, such as `./version-watch`. Review the proposed changes and confirm to install.

## automation

```sh
pi-loops automation list --json
pi-loops automation propose '{"schedule":"every 2h","action":"Report the inventory counter"}'
pi-loops automation propose '{"condition":"A build finishes","action":"Show the result","fire_once":true}'
```

`list` prints the current project's `jobs` and `rules`. Jobs include their schedule and consecutive
failure count. During a failure streak, `last_error` previews the most recent recorded failure, even
if the next run is waiting. Rules include condition and action previews. A pending item has
`proposed: true`. Previews are redacted and can be incomplete. This snapshot excludes live ownership.

`propose` validates one JSON object. Give `action` and one of `schedule` or `condition`. A schedule can
take `name`, `stateful`, `verify` and `catch_up`. A condition can take `fire_once`. Both can take a single
`gate` command for the person to review. Exit 0 means the draft passed the input checks, including
the name format and whether a cron expression has a next run. The window checks for an existing job
with that name before offering the draft. Exit 2 means a usage error and exit 1 an operational failure.
Validation alone returns a digest and `proposed: false`. It authorizes nothing.

In a saved interactive conversation the extension recognizes a direct, successful Bash call in the
person's turn, using exactly the one-line form above. Encode apostrophes inside JSON as `\u0027`.
The extension checks the input again against the current project and session. A successful offer
returns `proposed` with an ID and shows the normal confirmation card. Only the person can accept it.
A standalone process, a scheduled turn or a sub-agent cannot create a watch with this command.

## inbox

```sh
pi-loops inbox list --json                    # this project's new findings, checkpoints first
pi-loops inbox claim inb-3f2a… --json         # mark it claimed; acting on it is yours
pi-loops inbox dismiss inb-3f2a… --reason "that file is generated" --json
pi-loops inbox cancel inb-3f2a… --json        # take back a yes that has not started
```

`/inbox` with no pi open ([loops.md](loops.md#the-inbox)). `claim` and `dismiss` take an id or a
unique prefix of one. `dismiss` changes the entry the way the slash command does. `claim` only marks
the finding claimed: unlike `/inbox claim`, it runs nothing, and the acting is left to whoever
asked. A question about a dangerous call is refused here: answer it on the page or in pi with
`/inbox`, where a yes runs the one command. `cancel` takes back a yes from pi or
the page while it waits, as `/inbox cancel` does: the finding is new again, under the same id. A yes
that has started or ended cannot be cancelled. Without `--json`, every line is for a
person: one per finding, the full id first, then the finding, with a decision's clauses on the same
line as `· waiting on: …` and `· if you don't: …`. A question has its
`· command: …` and `· why it asks: …` before them. A plain `claim` or
`dismiss` prints that same line prefixed with `claimed` or `dismissed`, since the caller is the one
who acts on it; once a finding is decided it leaves every CLI list, so that line is the only record
the command line keeps of it. The JSON is fixed in [CONTRACT.md](../CONTRACT.md) §2.2 and shown in [downstream.md](downstream.md), which is
the page a program should be written against. A news finding about an answer (a yes that could not
be started, or did not finish) has one more field after the ten, `re`: the id of the finding the yes
was to, the root of its thread ([loops.md](loops.md#the-inbox)).

## events

```sh
pi-loops events list                          # the stored events, newest first
pi-loops events list --limit 50               # show more
pi-loops events replay evt-3f2a…              # run one stored push or gate reading again
```

A [file comparison](recipes.md#compare-a-public-number) records a sample as
`file:<job>:<request>:<name>`. The run reuses its sample on retry. Manual replay accepts only pushes
and gate readings.

Everything that arrives from outside is in `events.jsonl` in the loops directory before anything
acts on it: an MCP server's push (source `mcp:<server>`) and a gate's reading (source
`gate:<rule or job id>`). `list` shows each event's id, local receipt time, source and optional
project; it lists 20 by default. `replay` takes the full id from `pi-loops events list` or a prefix
that matches only one event, then makes its rows again, each with an id of its own, so they run again
even when the first ones ran:

- A push: one row in the check lane of each project with an enabled rule. The five-minute identity
  window does not apply.
- A rule's gate reading: one check of that rule in its project's check lane.
- A loop's gate reading: one run of that loop, as `/cron run` starts one, with the reading in its
  `[gate]` block.

It writes the rows and prints `replayed <id>: <n> row(s) in <lanes>`. pi-loops in the background
sees the lane files change and runs the rows; while it is not running, the command says so and the
rows wait. Each of these is refused in one line, with exit code 1: an id that is not in the file
(`no event <id> in events.jsonl`), an event that is neither a push nor a gate reading, a push that no
project's enabled rule checks, a push that was put in a chat (a window stored it, or `mcp.toml` marks its
server `inject_summary` or `inject_and_run`), a gate reading whose rule or job is gone, and the gate
reading of a loop that is proposed or disabled (`<loop> is disabled — /cron enable <loop> first`; a
proposal gets the words of `/cron run`), and an ambiguous id prefix (`<id> is a prefix of <n> events;
give more of the id:`). A replay costs what the
first run cost: a check or a loop run is a model call.
