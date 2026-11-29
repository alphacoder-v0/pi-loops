#!/bin/sh
# pi-loops in the background follows its own copy on disk, by itself: no request and no command,
# only its tick. pi-loops runs from a copy of this checkout, placed as an npm install is (under
# node_modules, with no .git: it follows no other copy); the copy's version is then raised, as
# an install in place raises it (`pi update --extensions`); `pi-loops status` prints the new version
# within two ticks and a start. The other checks of the hand-over ask for it (test/slow/handover-*.test.ts):
# this is the one that waits for the process to look.
. "$(dirname "$0")/lib.sh"
fresh_home

COPY="$ROOT/node_modules/@alphacoder-v0/pi-loops"
# Under node_modules the copy loads through pi's jiti, which keeps what it compiled in the temporary
# directory: one under $ROOT goes with the check.
TMPDIR="$ROOT/tmp"
export TMPDIR
mkdir -p "$COPY" "$TMPDIR"
cp "$REPO/package.json" "$COPY/package.json"
cp -R "$REPO/src" "$COPY/src"
PI_LOOPS="node $COPY/src/cli-entry.mjs"
OLD=$(jq -r .version "$COPY/package.json")
NEW=$(jq -r '.version | split(".") | .[2] = ((.[2] | tonumber) + 1 | tostring) | join(".")' "$COPY/package.json")

# `wait_for_status <text> <seconds>`: 0 once `pi-loops status` prints a line containing <text>.
wait_for_status() {
	i=0
	while ! $PI_LOOPS status 2>/dev/null | grep -q -F "$1"; do
		[ "$i" -ge "$2" ] && return 1
		sleep 1
		i=$((i + 1))
	done
	return 0
}

echo "pi-loops runs in the background from the copy"
# The first start of an installed copy compiles it through jiti. On a loaded machine that takes
# longer than the 10 s `pi-loops start` waits, and it then exits 1 before the process answers: the
# other checks hold the command's exit status, and this one that the process runs.
PI_LOOPS_HOST_MODEL=fake/fake-model $PI_LOOPS start >"$ROOT/start.out" 2>&1
wait_for_status "pi-loops $OLD ·" 30 || fail "pi-loops $OLD did not answer (log: $(tail -5 "$PI_LOOPS_DIR/host.log" 2>/dev/null))"
OLD_PID=$(jq -r .pid "$PI_LOOPS_DIR/host-service.json")

echo "the copy is replaced by a newer version, and nothing else is done"
jq --arg v "$NEW" '.version = $v' "$COPY/package.json" >"$ROOT/package.json" && mv "$ROOT/package.json" "$COPY/package.json"
wait_for_status "pi-loops $NEW ·" 120 || fail "pi-loops in the background still runs $OLD (log: $(tail -8 "$PI_LOOPS_DIR/host.log" 2>/dev/null))"

echo "it is another process, and the old one left when the new one asked"
NEW_PID=$(jq -r .pid "$PI_LOOPS_DIR/host-service.json")
[ "$NEW_PID" != "$OLD_PID" ] && ok "another pid ($OLD_PID, then $NEW_PID)" || fail "the same pid $OLD_PID"
expect_eq "the record's version" "$(jq -r .version "$PI_LOOPS_DIR/host-service.json")" "$NEW"
kill -0 "$OLD_PID" 2>/dev/null && fail "the old process (pid $OLD_PID) still runs" || ok "the old process is gone"
grep -q -F "pi-loops $NEW is being installed over this copy ($OLD); waiting until its files stop changing" "$PI_LOOPS_DIR/host.log" && ok "it first waited for the files to be quiet" || fail "no line of the wait for quiet files"
grep -q -F "took over from pi-loops $OLD (pid $OLD_PID)" "$PI_LOOPS_DIR/host.log" && ok "the log says who took over" || fail "no take-over line in host.log"
expect_eq "crashes counted" "$(jq '.crashes // [] | length' "$PI_LOOPS_DIR/host-spawns.json")" 0

finish
