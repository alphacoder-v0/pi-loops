#!/bin/sh
# The downstream contract, checked from the outside: `npm run check:downstream`. Each check is a
# shell script that drives `pi-loops` as a command and reads its output with jq; none imports this
# package's code. The checks run side by side (side-by-side.sh; CHECK_JOBS caps how many at once)
# and their outputs print in the order of the list. One fails, this fails. closed-loop.sh is not in
# the list: it runs once, in `npm run check:contract` (CONTRACT.md §5.1), and ci runs both.
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/side-by-side.sh"
report() {
	if [ "$2" -eq 0 ]; then
		echo "downstream: $1 passed in $3 s"
	else
		echo "downstream: $1 FAILED in $3 s" >&2
	fi
}
side_by_side downstream "$HERE" recipe hooks inbox upgrade handover
