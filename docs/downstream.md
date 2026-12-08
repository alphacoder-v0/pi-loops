# What a program may depend on

Three things, and this page is the whole list. A program that is not pi-loops and does not import
its source may rely on these and on nothing else.

**Any file under `~/.pi/agent/loops/` is not an interface.** `jobs.json`, `inbox.jsonl`,
`runs.jsonl`, `state/`, `host-service.json`, the logs: private, and they change without notice. The one
file there a program writes is `hooks.toml`, and only for the two events below. The same goes for
every command, field and path this page does not name, the wording of the slash commands, and the
browser page.

The three are named in [CONTRACT.md](../CONTRACT.md) §2.7 and their shapes in §2.2 — that is where
the rule lives, and the text that moves when one of them changes. This page is the three in use.

## 1. A recipe is a directory

A local recipe contains `recipe.toml` and the Markdown playbooks it names.
To copy its files into the project, use
`pi-loops recipe add ./dir`. A person can then enter `/recipe add ./dir` in pi and confirm to
run any setup script and create the jobs. A manifest that fails validation stops installation
before any files are copied.

See the [two-file example](recipes.md#try-a-local-recipe) for a working directory layout and the
[public contract](../CONTRACT.md#22-unit-formats) for the supported manifest and playbook formats.

## 2. `run_start` and `run_end` in `hooks.toml`

A `[[hook]]` rule with `event = "run_start"` or `event = "run_end"` fires around every scheduled
run, in the background, where every loop runs; what the payload carries is
[CONTRACT.md](../CONTRACT.md) §2.2, and the file, the rule keys and when the two fire are in
[hooks.md](hooks.md#exactly-when-hooks-fire). Each field reaches the rule's command as a `PI_*`
variable, unset where the payload has `null`, and all of them together as JSON in the file at
`PI_HOOK_PAYLOAD`; [hooks.md](hooks.md) shows a rule. A hook that fails or hangs never fails the run.

## 3. `pi-loops inbox list | claim <id> | dismiss <id> --json`

No pi needs to be open. Exit 0 and one JSON object on stdout; on failure exit 1 and `{"error": "<why>"}`.

```
pi-loops inbox list [--all] [--cwd <dir>] --json      {"findings": [<finding>, …]}
pi-loops inbox claim <id> --json                       {"finding": <finding>}   now "claimed"
pi-loops inbox dismiss <id> [--reason <text>] --json   {"finding": <finding>}   now "dismissed"
```

`list` is what `/inbox` shows: the new findings of the project at `--cwd` (default: the current
directory), checkpoints first, then news, each oldest first; `--all` is every project. `claim` and
`dismiss` take a finding's `id` or a unique prefix of it (never a number), among the new findings
machine-wide, and do to the entry what `/inbox claim` and `/inbox dismiss` do — the two actions of
[CONTRACT.md](../CONTRACT.md) §2.3: `claim` marks it and stops, since there is no session to hand
it to; a `--reason` is shown to the loop's next run. One kind of finding cannot be claimed here:
a question, where a run in the background asks a person about a call it did not make. A claim from
a shell allows no command, so `claim` on a question exits 1 with
`{"error": "inbox entry inb-… is a question from …, and a claim from a shell allows no command: answer it on the page or in pi with /inbox"}`
and the question stays `new`. The list does not mark a question; leave it for a person, or
`dismiss` it, which is a no. The object they print is the one of §2.2, field for field:

```json
{"id": "inb-<32 hex>", "created_at": "2026-09-16T09:00:00.000+08:00", "status": "new",
 "kind": "checkpoint", "source": "cron:nightly-audit", "run_id": "run-<32 hex>",
 "cwd": "/path/to/project", "text": "one line, at most 500 characters", "verified": null, "dismiss_reason": null}
```

Fields may be added; none of these will be renamed, removed or change type. One is added now:
`re` (`inb-<32 hex>`), after the ten, only on a news finding that pi-loops filed about an answer
(a yes that could not be started, or was started and did not finish). It is the `id` of the
finding the yes was to, the root of its thread. A finding without it is the root of its own.

Not listed here means private. `test/downstream/` is the proof this list is enough: a recipe that
uses only it, checked from the outside with `sh` and `jq`. `test/contract/` holds the checks of
CONTRACT.md itself.
