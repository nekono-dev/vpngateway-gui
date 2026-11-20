#!/bin/sh
# 責務: 登録情報と一致した段コンテナ依頼だけを処理する。
set -u

requests=${SLOT_REQUEST_DIR:-/var/lib/docker/volumes/vpngwgui_slot-requests/_data/requests}
responses=${SLOT_RESPONSE_DIR:-/var/lib/docker/volumes/vpngwgui_slot-requests/_data/responses}
registry=${DEVICE_REGISTRY_FILE:-/var/lib/docker/volumes/vpngwgui_api-data/_data/devices.json}
processed=${SLOT_PROCESSED_DIR:-/var/lib/vpngwgui-slot-worker/processed}
mkdir -p "$requests" "$responses" "$processed"

json_value() { jq -er --arg key "$2" '.[$key] | select(type == "string" and length > 0)' "$1"; }
respond() {
  request_id=$1 status=$2 reason=${3-}
  temporary=$(mktemp "$responses/.response.XXXXXX") || return 1
  if [ "$status" = "done" ]; then printf '{"status":"done"}\n' > "$temporary"
  else jq -n --arg status "$status" --arg reason "$reason" '{status:$status,reason:$reason}' > "$temporary"; fi
  chmod 0644 "$temporary"
  mv -f "$temporary" "$responses/$request_id.json"
}

process_request() {
  request=$1 base=${1##*/} request_id=${base%.json}
  case "$request_id" in ''|*[!A-Za-z0-9_-]*) return 0 ;; esac
  [ -f "$request" ] || return 0
  [ ! -e "$processed/$request_id" ] || return 0
  if [ -f "$responses/$request_id.json" ] && [ ! -L "$responses/$request_id.json" ]; then : > "$processed/$request_id"; return 0; fi
  if ! jq -e 'type == "object" and (.requestId|type=="string") and (.chainId|type=="string") and (.hopId|type=="string") and (.position|type=="number") and (.deviceId|type=="string") and (.provider|type=="string") and (.mac|type=="string") and (.volume|type=="string") and (.runnerSlot|type=="string") and (.createdAt|type=="string") and (.runnerImage|type=="string") and (.runnerNetwork|type=="string") and (.dataPath|type=="string")' "$request" >/dev/null 2>&1; then
    respond "$request_id" rejected 'request format is invalid'
  else
    device=$(json_value "$request" deviceId) || device=
    mac=$(json_value "$request" mac) || mac=
    volume=$(json_value "$request" volume) || volume=
    slot=$(json_value "$request" runnerSlot) || slot=
    provider=$(json_value "$request" provider) || provider=
    image=$(json_value "$request" runnerImage) || image=
    network=$(json_value "$request" runnerNetwork) || network=
    data_path=$(json_value "$request" dataPath) || data_path=
    if ! jq -e --arg id "$device" --arg mac "$mac" --arg volume "$volume" --arg slot "$slot" --arg provider "$provider" --arg image "$image" --arg network "$network" --arg dataPath "$data_path" 'any(.[]; .deviceId==$id and .mac==$mac and .volume==$volume and .runnerSlot==$slot and .provider==$provider and .runnerImage==$image and .runnerNetwork==$network and .dataPath==$dataPath)' "$registry" >/dev/null 2>&1; then
      respond "$request_id" rejected 'device registration does not match'
    elif ! printf '%s\n' "$mac" | grep -Eq '^([[:xdigit:]]{2}:){5}[[:xdigit:]]{2}$' || printf '%s\n%s\n%s\n' "$image" "$network" "$data_path" | grep -q '[^A-Za-z0-9_./:-]'; then
      respond "$request_id" rejected 'runtime declaration is invalid'
    else
      name="vpngwgui-slot-$slot"
      if docker ps -aq --filter "label=vpngwgui.request=$request_id" | grep -q .; then
        respond "$request_id" "done"
      elif ! : > "$processed/$request_id.processing"; then
        respond "$request_id" failed 'processing marker could not be written'
      elif docker inspect "$name" >/dev/null 2>&1 && ! docker rm -f "$name" >/dev/null 2>&1; then
        respond "$request_id" failed 'existing slot container could not be removed'
      elif docker run -d --name "$name" --label "vpngwgui.request=$request_id" --network "$network" --restart always --mac-address "$mac" --cap-add NET_ADMIN --device /dev/net/tun:/dev/net/tun -v "$volume:$data_path" "$image" >/dev/null 2>&1; then
        respond "$request_id" "done"
      else
        respond "$request_id" failed 'docker container creation failed'
      fi
    fi
  fi
  : > "$processed/$request_id"
  rm -f "$processed/$request_id.processing"
}

while :; do
  for request in "$requests"/*.json; do [ -f "$request" ] || continue; process_request "$request"; done
  sleep 1
done
