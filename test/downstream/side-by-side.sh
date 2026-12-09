
side_by_side() {
	sbs_label=$1
	sbs_dir=$2
	shift 2
	sbs_jobs=${CHECK_JOBS:-$#}
	case $sbs_jobs in '' | *[!0-9]* | 0) sbs_jobs=3 ;; esac
	SBS_OUT=$(mktemp -d "${TMPDIR:-/tmp}/pi-loops-checks.XXXXXX")
	SBS_PIDS=""
	trap 'kill $SBS_PIDS 2>/dev/null; wait; rm -rf "$SBS_OUT"; exit 1' INT TERM
	sbs_status=0
	sbs_started=0
	sbs_printed=0
	sbs_total=$#
	while [ "$sbs_printed" -lt "$sbs_total" ]; do
		while [ "$sbs_started" -lt "$sbs_total" ] && [ $((sbs_started - $(sbs_ended))) -lt "$sbs_jobs" ]; do
			sbs_started=$((sbs_started + 1))
			eval "sbs_check=\${$sbs_started}"
			sbs_start "$sbs_dir" "$sbs_check" "$sbs_started"
		done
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
			sleep 1
		fi
	done
	wait
	trap - INT TERM
	rm -rf "$SBS_OUT"
	return $sbs_status
}

sbs_start() {
	(
		start=$(date +%s)
		trap 'kill "$pid" 2>/dev/null' INT TERM
		sh "$1/$2.sh" >"$SBS_OUT/$3.out" 2>&1 &
		pid=$!
		wait "$pid"
		code=$?
		while kill -0 "$pid" 2>/dev/null; do
			wait "$pid"
			code=$?
		done
		# Write through a temporary file so readers never see a partial status.
		echo "$code $(($(date +%s) - start))" >"$SBS_OUT/$3.tmp"
		mv "$SBS_OUT/$3.tmp" "$SBS_OUT/$3.status"
	) &
	SBS_PIDS="$SBS_PIDS $!"
}

sbs_ended() {
	set -- "$SBS_OUT"/*.status
	[ -e "$1" ] && echo $# || echo 0
}
