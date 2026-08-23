#!/usr/bin/env bash
# Smoke test: run the builtin "Direct" template (kimi-code/k3-256k) end-to-end
# via the REST API. Cheap by design — never touches fable/opus/sol.
# Usage: ./scripts/smoke.sh [base-url]
set -euo pipefail

BASE="${1:-http://127.0.0.1:4173}"

echo "== providers =="
curl -fsS "$BASE/api/providers" | head -c 2000; echo

echo "== starting run (direct / kimi k3-256k) =="
RUN_ID=$(curl -fsS -X POST "$BASE/api/runs" \
  -H 'content-type: application/json' \
  -d '{"graphId":"direct","prompt":"Reply with the word OK"}' \
  | sed -n 's/.*"runId":"\([^"]*\)".*/\1/p')
if [ -z "$RUN_ID" ]; then echo "ERROR: no runId returned"; exit 1; fi
echo "runId: $RUN_ID"

echo "== waiting for completion =="
for i in $(seq 1 60); do
  STATUS=$(curl -fsS "$BASE/api/runs/$RUN_ID" | python3 -c 'import json,sys; print(json.load(sys.stdin)["status"])')
  if [ "$STATUS" != "running" ]; then break; fi
  sleep 2
done

echo "== result (status: $STATUS) =="
curl -fsS "$BASE/api/runs/$RUN_ID" | python3 -c '
import json, sys
r = json.load(sys.stdin)
print("status:", r["status"])
print("finalOutput:", repr(r["finalOutput"]))
print("totalUsage:", r["totalUsage"])
for e in r["events"]:
    if e["type"] == "node-end":
        ms = e["durationMs"]
        print("node-end:", e["nodeId"], e["status"], f"{ms}ms", e.get("error", ""))
'

if [ "$STATUS" = "ok" ]; then
  echo "SMOKE OK"
else
  echo "SMOKE FAILED"
  exit 1
fi
