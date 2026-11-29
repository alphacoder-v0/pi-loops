#!/bin/sh
# A loops directory that 0.24.2 left, started from the outside: its jobs.json is version 2 with a
# loop three runs in, and no run log (it may have been removed), so the count lives only in the file.
# Not one of docs/downstream.md's three: the files read here are private. It is here because it is
# checked as a person meets it, with `pi-loops` and jq. It has two parts (owner decision, 2026-11-29):
#
# 1. Nothing older runs here. The start converts the directory and does not pause: the first
#    `status` does not say the pause, and the loop runs with no command. The definition, the file
#    before and the count of runs are kept, so the run after the upgrade is the fourth. It also holds
#    two claims 0.24.2 queued in a conversation: the one pi had before the upgrade stays claimed, and
#    the one it never had is new again.
# 2. pi-loops 0.22 still runs here (a stand-in process that writes its presence entry as 0.22 does).
#    The start converts the directory and pauses pi-loops, because that pi would run the loop beside
#    this one, and says so with its pid. The pause ends by itself once the older one is gone, with no
#    command, and the loop runs.
. "$(dirname "$0")/lib.sh"
fresh_home

HANDED="inb-$(printf 'a%.0s' $(seq 32))"
UNHANDED="inb-$(printf 'b%.0s' $(seq 32))"
SESSION="01a1dce4-8ad1-77c0-89b0-475ccfeaf683"

# `seed_v2 <run_end file>`: what 0.24.2 left in $PI_LOOPS_DIR, and a hook that copies a run's
# run_end payload to <run_end file>.
seed_v2() {
	mkdir -p "$PI_LOOPS_DIR"
	cat > "$PI_LOOPS_DIR/jobs.json" <<JSON
{ "version": 2, "jobs": [ { "id": "cron-00000000000000000000000000000002", "name": "upgraded", "schedule": { "kind": "every", "ms": 60000 }, "stateful": true, "prompt": "report", "cwd": "$PROJECT", "enabled": true, "catchUp": true, "createdAt": "2026-01-01T00:00:00.000+00:00", "runCount": 3, "skippedOverlap": 1, "lastDueAt": "2026-01-01T00:03:00.000+00:00", "lastFiredAt": "2026-01-01T00:03:00.000+00:00", "consecutiveFailures": 0 } ] }
JSON
	cp "$PI_LOOPS_DIR/jobs.json" "$ROOT/jobs.v2.json"
	for id in "$HANDED" "$UNHANDED"; do
		printf '{"id":"%s","created_at":"2026-01-01T00:04:00.000+00:00","status":"claimed","kind":"checkpoint","source":"cron:upgraded","run_id":"run-%s","cwd":"%s","text":"decide this","verified":null,"dismiss_reason":null,"claimed_by":"terminal"}\n' "$id" "${id#inb-}" "$PROJECT"
	done >"$PI_LOOPS_DIR/inbox.jsonl"
	mkdir -p "$PI_LOOPS_DIR/requests"
	for id in "$HANDED" "$UNHANDED"; do
		handed=$([ "$id" = "$HANDED" ] && echo ',"handed_at":"2026-01-01T00:05:01.000+00:00"')
		printf '{"v":2,"session_id":"%s","id":"claim-%s","kind":"input","source":"inbox:%s","mode":"attended","wake":"turn","payload":{"text":"[Trigger claim] look into it","cwd":"%s"},"created_by":{"pid":2000000000,"instance":"w","version":"0.24.2"},"created_at":"2026-01-01T00:05:00.000+00:00","attempts":0%s}\n' "$SESSION" "${id#inb-}" "$id" "$PROJECT" "$handed"
	done >"$PI_LOOPS_DIR/requests/$SESSION.jsonl"
	cat > "$PI_LOOPS_DIR/hooks.toml" <<TOML
[[hook]]
event = "run_end"
command = 'cp "\$PI_HOOK_PAYLOAD" "$1"'
TOML
}

# `await_conversion`: wait until the start has written jobs.json version 3, and a little longer.
await_conversion() {
	i=0
	while [ "$(jq -c .version "$PI_LOOPS_DIR/jobs.json" 2>/dev/null)" != 3 ]; do [ "$i" -ge 100 ] && break; sleep 0.2; i=$((i + 1)); done
	sleep 3
}

start_model 'done <loop-state>seen: 4</loop-state>' || finish

echo "part 1: nothing older runs here"
seed_v2 "$ROOT/run_end.json"
start_host
await_conversion

echo "the upgrade does not pause pi-loops when nothing older runs here, and the loop runs with no command"
[ ! -e "$PI_LOOPS_DIR/upgrade-hold.json" ] || fail "upgrade-hold.json is left with nothing older running"
STATUS=$($PI_LOOPS status 2>&1 | head -n 1)
case "$STATUS" in
	*"paused after the upgrade"*) fail "the first status says the pause with nothing older running: $STATUS" ;;
	*) ok "the first status does not say the pause" ;;
esac
wait_for "$ROOT/run_end.json" 90 || fail "the run never ended (host log: $(tail -5 "$PI_LOOPS_DIR/host.log" 2>/dev/null))"
stop_host
[ -z "$($PI_LOOPS status 2>&1 | grep -F 'paused after the upgrade')" ] || fail "status says the pause"

echo "jobs.json is version 3, definitions only"
jq -e '.version == 3' "$PI_LOOPS_DIR/jobs.json" >/dev/null || fail "jobs.json is not version 3: $(jq -c .version "$PI_LOOPS_DIR/jobs.json")"
ok "version 3"
expect_eq "no counter is left on the job" "$(jq -c '[.jobs[0] | keys[] | select(. == "runCount" or . == "skippedOverlap" or . == "lastDueAt" or . == "lastFiredAt" or . == "consecutiveFailures")]' "$PI_LOOPS_DIR/jobs.json")" '[]'
expect_eq "the definition is kept" "$(jq -c '.jobs[0] | [.id, .name, .prompt, .enabled]' "$PI_LOOPS_DIR/jobs.json")" '["cron-00000000000000000000000000000002","upgraded","report",true]'

echo "the version 2 file is kept beside it, byte for byte"
cmp -s "$ROOT/jobs.v2.json" "$PI_LOOPS_DIR/jobs.json.v2.bak" || fail "jobs.json.v2.bak is not the file 0.24.2 left"
ok "jobs.json.v2.bak"

echo "the loop's runs go on from 0.24.2's count, which only the version 2 file held"
expect_eq "the new run is the fourth" "$(tail -n 1 "$PI_LOOPS_DIR/runs.jsonl" | jq -r .ordinal)" 4
expect_eq "and it ran" "$(tail -n 1 "$PI_LOOPS_DIR/runs.jsonl" | jq -r .ok)" true

echo "a claim 0.24.2 queued and never handed to pi is new again; the one pi had stays claimed"
expect_eq "the new findings of the two claims" "$($PI_LOOPS inbox list --all --json | jq -c --arg a "$HANDED" --arg b "$UNHANDED" '[.findings[] | select(.id == $a or .id == $b) | [.id, .status]]')" "[[\"$UNHANDED\",\"new\"]]"

echo "part 2: pi-loops 0.22 still runs here"
export PI_LOOPS_DIR="$ROOT/loops-older"
seed_v2 "$ROOT/run_end.older.json"
# pi-loops 0.22, as its presence entry says: its own pid, this machine, a heartbeat every 10 s. It
# leaves by itself after 5 minutes, so a check that fails does not leave it behind.
node -e '
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const dir = path.join(process.env.PI_LOOPS_DIR, "presence");
fs.mkdirSync(dir, { recursive: true });
const beat = () => fs.writeFileSync(path.join(dir, `${os.hostname()}-${process.pid}-w22.json`), JSON.stringify({ pid: process.pid, host: os.hostname(), instance: "w22", cwd: process.cwd(), kind: "interactive", heartbeatAt: new Date().toISOString() }));
beat();
setInterval(beat, 10000);
setTimeout(() => process.exit(0), 300000);
' &
OLDER_PID=$!
i=0
while [ -z "$(ls "$PI_LOOPS_DIR/presence" 2>/dev/null)" ]; do [ "$i" -ge 50 ] && break; sleep 0.2; i=$((i + 1)); done
start_host
await_conversion

echo "the upgrade pauses pi-loops while pi-loops 0.22 runs here, runs nothing, and says so with its pid; the loop keeps its on"
expect_eq "the loop is still on" "$(jq -c '.jobs[0].enabled' "$PI_LOOPS_DIR/jobs.json")" 'true'
[ -e "$PI_LOOPS_DIR/upgrade-hold.json" ] || fail "no upgrade-hold.json after the conversion"
[ ! -e "$ROOT/run_end.older.json" ] || fail "a run ran while the upgrade's pause holds"
STATUS=$($PI_LOOPS status 2>&1 | head -n 1)
case "$STATUS" in
	"pi-loops is paused after the upgrade"*"(pid $OLDER_PID)"*"The pause ends by itself"*) ok "status line" ;;
	*) fail "status does not say the upgrade's pause: $STATUS" ;;
esac

echo "pi-loops 0.22 closes: the pause ends by itself, with no command, and the loop runs"
kill "$OLDER_PID" 2>/dev/null
wait "$OLDER_PID" 2>/dev/null
i=0
while [ -e "$PI_LOOPS_DIR/upgrade-hold.json" ]; do [ "$i" -ge 500 ] && break; sleep 0.2; i=$((i + 1)); done
[ ! -e "$PI_LOOPS_DIR/upgrade-hold.json" ] || fail "the pause did not end by itself (host log: $(tail -5 "$PI_LOOPS_DIR/host.log" 2>/dev/null))"
grep -q -F "the pause after the upgrade ended" "$PI_LOOPS_DIR/host.log" || fail "host.log does not say the pause ended"
wait_for "$ROOT/run_end.older.json" 90 || fail "the run never ended (host log: $(tail -5 "$PI_LOOPS_DIR/host.log" 2>/dev/null))"
stop_host
[ -z "$($PI_LOOPS status 2>&1 | grep -F 'paused after the upgrade')" ] || fail "status still says the pause"
expect_eq "the run after the pause is the fourth" "$(tail -n 1 "$PI_LOOPS_DIR/runs.jsonl" | jq -r .ordinal)" 4
finish
