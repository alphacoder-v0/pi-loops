#!/bin/sh
set -u
PI_LOOPS=${PI_LOOPS:-pi-loops}
[ "${PI_RUN_OK:-}" = true ] || exit 0
for id in $($PI_LOOPS inbox list --json | jq -r --arg run "$PI_RUN_ID" '.findings[] | select(.run_id == $run) | .id'); do
	$PI_LOOPS inbox claim "$id" --json | jq -r '.finding.id' >> "${FIXTURE_LOG:-/dev/null}"
done
