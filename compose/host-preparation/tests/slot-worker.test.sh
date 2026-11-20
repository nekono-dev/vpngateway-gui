#!/bin/sh
# 責務: slot worker の登録照合・冪等性・置換を Docker mock で検証する。
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/../../.." && pwd)
temporary=$(mktemp -d)
trap 'if [ -n "${worker_pid:-}" ]; then kill "$worker_pid" 2>/dev/null || :; wait "$worker_pid" 2>/dev/null || :; fi; rm -rf "$temporary"' EXIT HUP INT TERM
mkdir -p "$temporary/bin" "$temporary/requests" "$temporary/responses" "$temporary/processed"
cat > "$temporary/bin/docker" <<'MOCK'
#!/bin/sh
printf '%s\n' "$*" >> "$DOCKER_LOG"
case "$1" in
  ps)
    case "$*" in *vpngwgui.request=crash-recovery*) [ -f "$CRASH_MARKER" ] && { printf '%s\n' existing-container; exit 0; } ;; esac
    exit 1 ;;
  inspect)
    case "$*" in *vpngwgui-slot-accepted*) exit 1 ;; esac
    case "$*" in *vpngwgui.request=accepted*) exit 0 ;; esac
    exit 1 ;;
  rm) exit 0 ;;
  run)
    case "$*" in *vpngwgui.request=failed*) exit 1 ;; esac
    case "$*" in *vpngwgui.request=crash-recovery*) touch "$CRASH_MARKER"; kill -KILL "$PPID" 2>/dev/null || :; exit 0 ;; esac
    exit 0 ;;
esac
MOCK
cat > "$temporary/bin/sleep" <<'MOCK'
#!/bin/sh
/bin/sleep 0.05
MOCK
chmod +x "$temporary/bin/docker" "$temporary/bin/sleep"
cat > "$temporary/registry.json" <<'JSON'
[{"deviceId":"device-a","provider":"provider-x","mac":"02:00:00:00:00:01","volume":"slot-data-a","runnerSlot":"slot-a","runnerImage":"image-x","runnerNetwork":"network-x","dataPath":"/data"}]
JSON
export DOCKER_LOG="$temporary/docker.log"
export CRASH_MARKER="$temporary/crash.marker"
request() {
  id=$1 mac=$2
  cat > "$temporary/requests/$id.json" <<JSON
{"requestId":"$id","chainId":"chain","hopId":"hop","position":0,"deviceId":"device-a","provider":"provider-x","mac":"$mac","volume":"slot-data-a","runnerSlot":"slot-a","runnerImage":"image-x","runnerNetwork":"network-x","dataPath":"/data","createdAt":"now"}
JSON
}
request accepted 02:00:00:00:00:01
ln -s "$temporary/outside" "$temporary/responses/accepted.json"
request rejected 02:00:00:00:00:02
request failed 02:00:00:00:00:01
request crash-recovery 02:00:00:00:00:01
printf 'outside data\n' > "$temporary/outside"
SLOT_REQUEST_DIR="$temporary/requests" SLOT_RESPONSE_DIR="$temporary/responses" DEVICE_REGISTRY_FILE="$temporary/registry.json" SLOT_PROCESSED_DIR="$temporary/processed" PATH="$temporary/bin:$PATH" sh "$root/compose/host-preparation/slot-worker.sh" &
worker_pid=$!
attempt=0
while [ "$attempt" -lt 100 ]; do
  if [ -f "$CRASH_MARKER" ]; then break; fi
  attempt=$((attempt + 1))
  /bin/sleep 0.05
done
kill "$worker_pid" 2>/dev/null || :
wait "$worker_pid" 2>/dev/null || :
worker_pid=
SLOT_REQUEST_DIR="$temporary/requests" SLOT_RESPONSE_DIR="$temporary/responses" DEVICE_REGISTRY_FILE="$temporary/registry.json" SLOT_PROCESSED_DIR="$temporary/processed" PATH="$temporary/bin:$PATH" sh "$root/compose/host-preparation/slot-worker.sh" &
worker_pid=$!
attempt=0
while [ "$attempt" -lt 100 ]; do
  if [ -f "$temporary/responses/crash-recovery.json" ] && [ -f "$temporary/responses/failed.json" ] && [ -f "$temporary/responses/rejected.json" ]; then break; fi
  attempt=$((attempt + 1))
  /bin/sleep 0.05
done
kill "$worker_pid" 2>/dev/null || :
wait "$worker_pid" 2>/dev/null || :
worker_pid=
grep -Eq '"status"[[:space:]]*:[[:space:]]*"done"' "$temporary/responses/accepted.json"
grep -Eq '"status"[[:space:]]*:[[:space:]]*"rejected"' "$temporary/responses/rejected.json"
grep -Eq '"status"[[:space:]]*:[[:space:]]*"failed"' "$temporary/responses/failed.json"
grep -Fq 'docker container creation failed' "$temporary/responses/failed.json"
[ "$(wc -l < "$DOCKER_LOG")" -ge 4 ]
grep -Fq 'run -d --name vpngwgui-slot-slot-a --label vpngwgui.request=accepted --network network-x' "$DOCKER_LOG"
[ -f "$temporary/processed/accepted" ] && [ -f "$temporary/processed/rejected" ]
[ -f "$temporary/processed/crash-recovery" ]
[ "$(grep -Fc 'run -d --name vpngwgui-slot-slot-a --label vpngwgui.request=crash-recovery' "$DOCKER_LOG")" -eq 1 ]
[ ! -L "$temporary/responses/accepted.json" ]
[ "$(cat "$temporary/outside")" = 'outside data' ]
[ -z "$(find "$temporary/responses" -name '.*.tmp' -print -quit)" ]
printf '%s\n' 'host-preparation slot-worker cases passed'
