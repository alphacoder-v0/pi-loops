#!/bin/sh
# CONTRACT.md §5: the five refinement checks, in order. Each is its own script and can be run
# alone; this runs all five side by side (test/downstream/side-by-side.sh; CHECK_JOBS caps how many
# at once), prints their outputs in order, and one line per check at the end, so the
# lowest-numbered failure is the next thing to fix. Needs node, jq, python3 (tomllib, 3.11+) and pi
# on PATH.
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/../downstream/side-by-side.sh"
summary=""
report() {
	if [ "$2" -eq 0 ]; then r=pass; else r=FAIL; fi
	echo "contract: $1 $r in $3 s"
	summary="$summary
  $1: $r"
}
side_by_side contract "$HERE" 1-second-implementation 2-stopped 3-cross-check 4-private-state 5-size
status=$?
echo "contract summary:$summary"
exit $status
