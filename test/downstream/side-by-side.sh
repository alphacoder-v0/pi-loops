# Shared by test/downstream/run.sh and test/contract/run.sh. POSIX sh.
#
# `side_by_side <label> <dir> <check>...` runs each <dir>/<check>.sh in the background, at most
# $CHECK_JOBS at a time (all of them when it is not set, 3 when it is not a positive number). Each
# check makes its own temporary root (lib.sh's fresh_home), so they share no file, port or socket.
# A check's output goes to a file of its own; side_by_side prints the outputs in the order of the
# list, each as soon as it and the checks before it have ended, under a `<label>: <check>` line and
# followed by `report <check> <status> <seconds>`, which the caller defines. side_by_side returns 0
# when every check exited 0.

side_by_side() {
	sbs_label=$1
	sbs_dir=$2
	shift 2
	sbs_jobs=${CHECK_JOBS:-$#}
	case $sbs_jobs in '' | *[!0-9]* | 0) sbs_jobs=3 ;; esac
	SBS_OUT=$(mktemp -d "${TMPDIR:-/tmp}/pi-loops-checks.XXXXXX")
	SBS_PIDS=""
	# An interrupted run stops its checks: each wrapper below hands the signal on to its check,
	# whose own trap (lib.sh) keeps its root for inspection.
	trap 'kill $SBS_PIDS 2>/dev/null; wait; rm -rf "$SBS_OUT"; exit 1' INT TERM
	sbs_status=0
	sbs_started=0
	sbs_printed=0
	sbs_total=$#
	while [ "$sbs_printed" -lt "$sbs_total" ]; do
		# Start the next checks while there is room.
		while [ "$sbs_started" -lt "$sbs_total" ] && [ $((sbs_started - $(sbs_ended))) -lt "$sbs_jobs" ]; do
			sbs_started=$((sbs_started + 1))
			eval "sbs_check=\${$sbs_started}"
			sbs_start "$sbs_dir" "$sbs_check" "$sbs_started"
		done
		# Print the next check in the list once it has ended.
		sbs_next=$((sbs_printed + 1))
		if [ -f "$SBS_OUT/$sbs_next.status" ]; then
			eval "sbs_check=\${$sbs_next}"
			echo "$sbs_label: $sbs_check"
			cat "$SBS_OUT/$sbs_next.out"
			read -r sbs_code sbs_secs <"$SBS_OUT/$sbs_next.status"
			[ "$sbs_code" -eq 0 ] || sbs_status=1
			report "$sbs_check" "$sbs_code" "$sbs_secs"
			sbs_printed=$sbs_next
		else
			sleep 0.2
		fi
	done
	wait
	trap - INT TERM
	rm -rf "$SBS_OUT"
	return $sbs_status
}

# `sbs_start <dir> <check> <n>`: check <n> in the background; <n>.status holds its exit code and
# its seconds once it has ended. The status file is written last, so a reader sees a whole one.
sbs_start() {
	(
		start=$(date +%s)
		trap 'kill "$pid" 2>/dev/null' INT TERM
		sh "$1/$2.sh" >"$SBS_OUT/$3.out" 2>&1 &
		pid=$!
		wait "$pid"
		code=$?
		# A wait cut short by a signal returns before the check has ended.
		while kill -0 "$pid" 2>/dev/null; do
			wait "$pid"
			code=$?
		done
		echo "$code $(($(date +%s) - start))" >"$SBS_OUT/$3.tmp"
		mv "$SBS_OUT/$3.tmp" "$SBS_OUT/$3.status"
	) &
	SBS_PIDS="$SBS_PIDS $!"
}

# How many checks have ended.
sbs_ended() {
	set -- "$SBS_OUT"/*.status
	[ -e "$1" ] && echo $# || echo 0
}
