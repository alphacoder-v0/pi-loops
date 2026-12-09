
set -u

HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
PI_LOOPS=${PI_LOOPS:-"node $REPO/src/cli-entry.mjs"}

for tool in node jq; do
	command -v "$tool" >/dev/null 2>&1 || { echo "$0: needs $tool on PATH" >&2; exit 2; }
done

failures=0
fail() {
	echo "  FAIL: $*" >&2
	failures=$((failures + 1))
}
ok() { echo "  ok: $*"; }

expect_eq() {
	if [ "$2" = "$3" ]; then ok "$1 = $2"; else fail "$1: got '$2', want '$3'"; fi
}

fresh_home() {
	ROOT=$(mktemp -d "${TMPDIR:-/tmp}/pi-loops-downstream.XXXXXX")
	PROJECT="$ROOT/project"
	mkdir -p "$ROOT/loops" "$ROOT/agent" "$ROOT/home" "$PROJECT"
	export PI_LOOPS_DIR="$ROOT/loops" PI_CODING_AGENT_DIR="$ROOT/agent" HOME="$ROOT/home"
	trap 'finish' EXIT
	# Trap signals explicitly because POSIX sh only runs EXIT traps for trapped signals.
	trap 'failures=$((failures + 1)); echo "  interrupted" >&2; exit 1' INT TERM
}

finish() {
	stop_host
	stop_pi
	stop_spawned_host
	[ -n "${MODEL_PID:-}" ] && kill "$MODEL_PID" 2>/dev/null
	if [ "$failures" -eq 0 ] && [ -z "${PI_LOOPS_KEEP_TMP:-}" ]; then
		rm -rf "$ROOT"
	else
		echo "  kept for inspection: $ROOT" >&2
	fi
	exit "$([ "$failures" -eq 0 ] && echo 0 || echo 1)"
}

start_model() {
	FAKE_MODEL_REPLY="$1" node "$HERE/fake-model.mjs" "$ROOT/model.port" &
	MODEL_PID=$!
	wait_for "$ROOT/model.port" 10 || { fail "the stand-in model did not start"; return 1; }
	cat > "$PI_CODING_AGENT_DIR/models.json" <<EOF
{ "providers": { "fake": { "baseUrl": "http://127.0.0.1:$(cat "$ROOT/model.port")/v1", "api": "openai-completions", "apiKey": "fake", "models": [ { "id": "fake-model" } ] } } }
EOF
}

seed_loop() {
	# Write jobs.json directly because no command creates a job without an open pi.
	cat > "$PI_LOOPS_DIR/jobs.json" <<EOF
{ "version": 3, "jobs": [ { "id": "cron-00000000000000000000000000000001", "name": "$1", "schedule": { "kind": "every", "ms": 60000 }, "stateful": true, "prompt": "report", "cwd": "$PROJECT", "enabled": true, "catchUp": true, "createdAt": "2026-01-01T00:00:00.000+00:00" } ] }
EOF
}

start_host() {
	PI_LOOPS_HOST_MODEL=fake/fake-model $PI_LOOPS start --foreground >"$ROOT/host.out" 2>&1 &
	HOST_PID=$!
}

stop_host() {
	[ -n "${HOST_PID:-}" ] || return 0
	kill "$HOST_PID" 2>/dev/null
	wait "$HOST_PID" 2>/dev/null
	HOST_PID=
}

wait_for() {
	i=0
	while [ ! -e "$1" ]; do
		[ "$i" -ge $(($2 * 5)) ] && return 1
		sleep 0.2
		i=$((i + 1))
	done
	return 0
}


git_project() {
	(cd "$PROJECT" && git init -q && git -c user.name=fixture -c user.email=fixture@example.com commit -q --allow-empty -m init)
}

start_pi() {
	mkfifo "$ROOT/rpc.in"
	# Use exec so the recorded pid is pi itself, not the shell child.
	(cd "$PROJECT" && PI_LOOPS_HOST_MODEL=fake/fake-model exec pi --mode rpc -e "$REPO" --model fake/fake-model <"$ROOT/rpc.in" >"$ROOT/rpc.out" 2>"$ROOT/rpc.err") &
	PI_PID=$!
	exec 3>"$ROOT/rpc.in"
	rpc_send '{"id":"ready","type":"prompt","message":"/cron scheduler"}'
	wait_for_line '"id":"ready","type":"response"' 30 || fail "pi did not load pi-loops (see $ROOT/rpc.err)"
}

# Stop the on-demand host explicitly because it outlives pi by design.
stop_spawned_host() {
	if $PI_LOOPS stop >/dev/null 2>&1; then
		i=0
		while $PI_LOOPS status >/dev/null 2>&1; do
			[ "$i" -ge 50 ] && break
			sleep 0.2
			i=$((i + 1))
		done
	fi
	[ -f "$PI_LOOPS_DIR/host-service.json" ] || return 0
	pid=$(jq -r '.pid // empty' "$PI_LOOPS_DIR/host-service.json" 2>/dev/null)
	[ -n "$pid" ] || return 0
	ps -o args= -p "$pid" 2>/dev/null | grep -q host-entry || return 0
	kill "$pid" 2>/dev/null
	sleep 1
	kill -9 "$pid" 2>/dev/null
	return 0
}

rpc_send() { printf '%s\n' "$1" >&3; }

wait_for_line() {
	i=0
	while ! grep -q -F "$1" "$ROOT/rpc.out" 2>/dev/null; do
		[ "$i" -ge $(($2 * 5)) ] && return 1
		sleep 0.2
		i=$((i + 1))
	done
	return 0
}

install_recipe() {
	rpc_send "{\"id\":\"install\",\"type\":\"prompt\",\"message\":\"/recipe add $1 --level $2\"}"
	wait_for_line '"method":"confirm"' 30 || { fail "no confirmation asked for /recipe add"; return 1; }
	id=$(grep -F '"method":"confirm"' "$ROOT/rpc.out" | head -1 | jq -r .id)
	rpc_send "{\"type\":\"extension_ui_response\",\"id\":\"$id\",\"confirmed\":true}"
	wait_for_line '"id":"install","type":"response"' 30 || { fail "/recipe add did not finish"; return 1; }
}

stop_pi() {
	[ -n "${PI_PID:-}" ] || return 0
	exec 3>&-
	kill -9 "$PI_PID" 2>/dev/null
	wait "$PI_PID" 2>/dev/null
	PI_PID=
}
