#!/bin/sh
# 責務: 3 段（入口 2 段・出口 1 段）の段コンテナを、製品の番号と MAC の規則で登録し、常駐処理に配置を依頼する（ログインの前の準備。タスク 5.3）。
#
# 使い方（検証サーバの LXD コンテナ multihop-e2e の中で、ubuntu として実行する）:
#   sh e2e/hosted/lib/multihop-3hop-prep.sh            入口 2 段を登録し、段数 3 で 3 段の配置を依頼する（ログインはしない）
#   sh e2e/hosted/lib/multihop-3hop-prep.sh status     各段のコンテナと、AdGuard VPN へのログイン状態を表示する（読み取りのみ）
#
# 規則: 番号と MAC は API の dist の deviceIdFor・macFor をそのまま使う（同じ指定には同じ番号）。入口の名前は entry1（位置 1）・entry2（位置 2）、出口は位置 3。
# 失敗の方針: 登録・依頼・応答のどれかが失敗したら、そこで止めて非 0 で終わる（次の段へ進まない）。資格情報は扱わない。

set -u

MODE="${1:-prep}"
PROVIDER=adguardvpn
REQ_DIR=/var/lib/docker/volumes/vpngwgui_slot-requests/_data/requests
RES_DIR=/var/lib/docker/volumes/vpngwgui_slot-requests/_data/responses
REGISTRY=/var/lib/vpngwgui/devices.json

# 目的: 段の番号と MAC を、製品の関数で求めて表示する（JSON 1 行）。引数: 役割(hop/exit)、段の名前（入口のみ）。
spec_json() {
  docker exec vpngwgui-api-1 node --input-type=module -e "
    const s = await import('/app/dist/multihop/device-service.js');
    const role = process.argv[1]; const hop = process.argv[2] || '';
    const id = role === 'exit' ? s.deviceIdFor({ provider: '$PROVIDER', role: 'exit' }) : s.deviceIdFor({ provider: '$PROVIDER', role: 'hop', hopId: hop });
    console.log(JSON.stringify({ deviceId: id, mac: s.macFor(id), role, hopId: role === 'exit' ? 'exit' : hop, provider: '$PROVIDER' }));
  " "$1" "${2:-}" 2>/dev/null
}

# 目的: 入口・出口を登録する（同じ内容の再登録は既存の記録を返すため安全）。
register() {
  docker exec -i vpngwgui-api-1 node --input-type=module -e "
    const m = await import('/app/dist/multihop/device-registry.js');
    const r = new m.DeviceRegistry('$REGISTRY');
    const items = JSON.parse(process.argv[1]);
    for (const item of items) { const rec = await r.register(item); console.log('registered', rec.deviceId, rec.role, rec.hopId, rec.mac); }
  " "$1"
}

# 目的: 常駐処理へ配置を依頼し、応答を待つ（ok なら 0）。引数: 段の JSON（deviceId・mac・role・hopId・provider）、位置、段数。
place() {
  rid="3hop-$2-$(date +%s%N)"
  body=$(printf '{"requestId":"%s","action":"ensure","deviceId":"%s","provider":"%s","role":"%s","mac":"%s","placement":{"position":%s,"length":%s}}' \
    "$rid" "$(echo "$1" | jq -r .deviceId)" "$PROVIDER" "$(echo "$1" | jq -r .role)" "$(echo "$1" | jq -r .mac)" "$2" "$3")
  printf '%s\n' "$body" | sudo tee "$REQ_DIR/$rid.json.tmp" >/dev/null && sudo mv "$REQ_DIR/$rid.json.tmp" "$REQ_DIR/$rid.json"
  i=0
  while [ ! -f "$RES_DIR/$rid.json" ] && [ "$i" -lt 240 ]; do sleep 1; i=$((i + 1)); done
  res=$(sudo cat "$RES_DIR/$rid.json" 2>/dev/null)
  echo "placement $2/$3 $(echo "$1" | jq -r .hopId): $res"
  echo "$res" | jq -e '.ok == true' >/dev/null 2>&1
}

show_status() {
  for name in entry1 entry2 exit; do
    if [ "$name" = exit ]; then j=$(spec_json exit); else j=$(spec_json hop "$name"); fi
    id=$(echo "$j" | jq -r .deviceId)
    c="vpngwgui-slot-$id"
    running=$(docker ps --filter "name=^$c$" --format '{{.Status}}')
    login=$(docker exec "$c" adguardvpn-cli status 2>&1 | head -n 1 | cut -c1-80)
    echo "$name device=$id container=${running:-なし} status=[$login]"
  done
}

if [ "$MODE" = status ]; then
  show_status
  echo STATUS_DONE
  exit 0
fi

E1=$(spec_json hop entry1) && E2=$(spec_json hop entry2) && X=$(spec_json exit) || { echo "番号の計算に失敗"; exit 1; }
echo "entry1 $E1"
echo "entry2 $E2"
echo "exit   $X"
register "[$E1,$E2]" || { echo "入口の登録に失敗"; exit 1; }
place "$E1" 1 3 || { echo "入口 1 の配置に失敗（止める）"; exit 1; }
place "$E2" 2 3 || { echo "入口 2 の配置に失敗（止める）"; exit 1; }
place "$X" 3 3 || { echo "出口の配置に失敗（止める）"; exit 1; }
show_status
echo PREP_DONE
