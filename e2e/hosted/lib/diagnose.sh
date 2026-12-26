#!/bin/sh
# 責務: 失敗時の診断を集める（経路・nftables・compose のログ）。e2e/artifacts/hosted/<group>/diag/ へ保存する。
# 秘密（資格情報・Cookie）を含みうるログは保存しない（compose のログは API・ランナーの出力のみ。環境変数は出さない）。
# shellcheck disable=SC2024 # 診断ファイルは実行ユーザーが書ける artifact directory に保存する。
# 使い方: sh diagnose.sh <group>

set -u
GROUP="${1:?群の名前を指定する}"
OUT="e2e/artifacts/hosted/$GROUP/diag"
mkdir -p "$OUT"
{ ip -4 route show; echo '--- rule'; ip rule show; echo '--- table 100'; ip route show table 100; } > "$OUT/route.txt" 2>&1
sudo nft list ruleset > "$OUT/nft.txt" 2>&1 || true
sudo sh -c 'cat /etc/docker/daemon.json 2>/dev/null; echo "--- iptables FORWARD"; iptables -S FORWARD 2>&1' > "$OUT/docker-forward.txt" 2>&1 || true
if [ "$GROUP" != tls ] || [ ! -s "$OUT/compose-ps.txt" ]; then
  sudo docker compose --project-directory . -p vpngwgui -f deploy/docker-compose.yml -f vendors/protonvpn/compose.yml -f vendors/adguardvpn/compose.yml -f e2e/hosted/compose.mock.yml ps > "$OUT/compose-ps.txt" 2>&1 || true
fi
if [ "$GROUP" != tls ] || [ ! -s "$OUT/compose-logs.txt" ]; then
  sudo docker compose --project-directory . -p vpngwgui -f deploy/docker-compose.yml -f vendors/protonvpn/compose.yml -f vendors/adguardvpn/compose.yml -f e2e/hosted/compose.mock.yml logs --no-color --tail 300 > "$OUT/compose-logs.txt" 2>&1 || true
fi
{
  systemctl list-units 'vpngwgui*' --no-pager
  echo '--- installed unit files'
  systemctl list-unit-files 'vpngwgui*' --no-pager
  echo '--- systemd state'
  systemctl is-system-running
} > "$OUT/units.txt" 2>&1 || true
{
  sysctl net.ipv4.ip_forward
  sysctl net.ipv6.conf.all.forwarding
} > "$OUT/sysctl.txt" 2>&1 || true
sudo systemctl status --no-pager --full vpngwgui-boot-guard.service vpngwgui-host-reboot.path vpngwgui-host-reboot.service > "$OUT/host-preparation-status.txt" 2>&1 || true
# ランナーへ直接 status を送り、応答の形（ExecResult か）を記録する（API の 500 の切り分け用）
for v in protonvpn adguardvpn; do
  bin=/usr/bin/protonvpn
  [ "$v" = adguardvpn ] && bin=/usr/local/bin/adguardvpn-cli
  # 出口の段コンテナ（常駐処理が作る。名前は vpngwgui-slot-<deviceId>、deviceId は sha256("exit:<提供元>") の先頭 11 桁）
  slot="vpngwgui-slot-$(printf 'exit:%s' "$v" | sha256sum | cut -c1-11)"
  sudo docker exec "$slot" node -e "
    const http = require('http');
    const body = JSON.stringify({ vendor: '$v', binary: '$bin', resolvedArgv: ['status'], timeoutMs: 15000 });
    const req = http.request({ socketPath: process.env.CTL_SOCKET_PATH, path: '/exec', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
      let data = ''; res.on('data', (c) => (data += c)); res.on('end', () => console.log(res.statusCode, data));
    });
    req.on('error', (e) => console.log('error', e.message)); req.end(body);
  " > "$OUT/runner-exec-$v.txt" 2>&1 || true
done
exit 0
