#!/bin/sh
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
