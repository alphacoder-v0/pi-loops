#!/usr/bin/env bash
# Adapted from the agent-ready quality-gate test asset; MIT license in licenses/agent-ready-MIT.txt.
# Self-test for the quality gate: legacy debt passes, new debt fails, and a
# stale entry can be pruned. The real baseline is never touched; the temporary
# copy is marked reviewed so this test isolates comparison behaviour.
set -euo pipefail

GATE="${GATE:-python3 scripts/quality-gate.py}"
FIXTURE_PATH="${FIXTURE_PATH:-src/__quality_gate_fixture.ts}"
FIXTURE_BODY='export function qgFixture(n: number) { if (n===1) return 1; if (n===2) return 2; if (n===3) return 3; if (n===4) return 4; if (n===5) return 5; if (n===6) return 6; if (n===7) return 7; if (n===8) return 8; if (n===9) return 9; if (n===10) return 10; if (n===11) return 11; if (n===12) return 12; if (n===13) return 13; if (n===14) return 14; if (n===15) return 15; if (n===16) return 16; if (n===17) return 17; if (n===18) return 18; if (n===19) return 19; if (n===20) return 20; if (n===21) return 21; return 0; }'
REAL_BASELINE="$(python3 -c 'import json; print(json.load(open(".quality-gate.json")).get("baseline", ".quality-baseline.json"))')"

if [[ -e "$FIXTURE_PATH" ]]; then
  echo "quality-gate-test: $FIXTURE_PATH already exists; choose a fixture path that does not" >&2
  exit 2
fi
if [[ ! -f "$REAL_BASELINE" ]]; then
  echo "quality-gate-test: $REAL_BASELINE does not exist; create the baseline first" >&2
  exit 2
fi

TMP_BASELINE="$(mktemp "${TMPDIR:-/tmp}/quality-baseline.XXXXXX")"
cleanup() { rm -f "$FIXTURE_PATH" "$TMP_BASELINE"; }
trap cleanup EXIT
cp "$REAL_BASELINE" "$TMP_BASELINE"
python3 - "$TMP_BASELINE" <<'PY'
import json, sys
p = sys.argv[1]
d = json.load(open(p))
d["reviewed"] = True
json.dump(d, open(p, "w"), indent=2)
PY

run_gate() { $GATE --baseline "$TMP_BASELINE" "$@"; }
pass=0; fail=0
ok()   { echo "  ok $1"; pass=$((pass+1)); }
bad()  { echo "  FAIL $1"; fail=$((fail+1)); }

echo "quality-gate self-test"

if python3 - <<'PY'
import importlib.util
spec = importlib.util.spec_from_file_location("quality_gate", "scripts/quality-gate.py")
qg = importlib.util.module_from_spec(spec)
spec.loader.exec_module(qg)
def entry(metrics):
    return {"count": len(metrics), "metric": max(metrics), "metrics": sorted(metrics)}
assert qg.metric_comparison(entry([21, 30]), entry([20, 30]))[0]
assert qg.metric_comparison(entry([31]), entry([20, 30]))[0]
assert qg.metric_comparison(entry([29]), entry([20, 30])) == (True, False)
assert not qg.metric_comparison(entry([15]), entry([20, 30]))[0]
assert qg.metric_comparison(entry([20, 20]), entry([20, 30]))[1]
assert not qg.metric_comparison(entry([20, 30]), entry([20, 30]))[0]
base = {"check": "complexity", "rule": "complexity-cognitive", "file": "src/x.ts", "sample": "x", **entry([20, 30])}
cur = {"check": "complexity", "rule": "complexity-cognitive", "file": "src/x.ts", "sample": "x", **entry([29])}
cmp = qg.compare({"k": cur}, {"entries": {"k": base}})
assert cmp["worsened"] and not cmp["improved"]
PY
then
  ok "grouped metrics catch a regression hidden by the maximum"
else
  bad "grouped metrics did not catch a regression hidden by the maximum"
fi

if run_gate check >/dev/null 2>&1; then ok "clean tree passes with the current baseline"; else bad "clean tree should pass (is the baseline pruned?)"; fi

printf '%s\n' "$FIXTURE_BODY" > "$FIXTURE_PATH"
if out="$(run_gate check 2>&1)"; then
  bad "synthetic debt at $FIXTURE_PATH should fail check"
else
  if grep -q "$FIXTURE_PATH" <<<"$out"; then ok "new debt fails and names $FIXTURE_PATH"; else bad "check failed but did not name the fixture file"; fi
fi
rm -f "$FIXTURE_PATH"

python3 - "$TMP_BASELINE" <<'PY'
import json, sys
p = sys.argv[1]
d = json.load(open(p))
for key, check in (("deadbeefdeadbeef", "complexity"), ("deadbeefdeadbeec", "duplication")):
    d["entries"][key] = {"check": check, "rule": check, "file": "src/__no_such_file__",
                         "count": 1, "metric": 42, "sample": "stale fixture", "added_at": "1970-01-01T00:00:00+00:00", "reason": "self-test"}
json.dump(d, open(p, "w"), indent=2)
PY
if run_gate check >/dev/null 2>&1; then bad "stale entry should fail check"; else ok "stale entry fails check"; fi
run_gate --only complexity baseline --prune >/dev/null 2>&1 || true
if python3 -c 'import json,sys; e=json.load(open(sys.argv[1]))["entries"]; sys.exit(0 if "deadbeefdeadbeef" not in e and "deadbeefdeadbeec" in e else 1)' "$TMP_BASELINE"; then
  ok "selective prune leaves other checks untouched"
else
  bad "selective prune did not leave other checks untouched"
fi
run_gate baseline --prune >/dev/null 2>&1 || true
if python3 -c 'import json,sys; e=json.load(open(sys.argv[1]))["entries"]; sys.exit(0 if "deadbeefdeadbeef" not in e and "deadbeefdeadbeec" not in e else 1)' "$TMP_BASELINE"; then
  ok "prune removed the stale entries"
else
  bad "prune did not remove the stale entries"
fi
if run_gate check >/dev/null 2>&1; then ok "check passes after prune"; else bad "check should pass after prune"; fi

echo "quality-gate self-test: $pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
