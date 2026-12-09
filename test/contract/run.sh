#!/bin/sh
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
