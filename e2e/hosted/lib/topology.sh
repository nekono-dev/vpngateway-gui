#!/bin/sh
# 責務: 本番と同じ単一 NIC の構成を、ブリッジ 1 本とネットワーク名前空間で再現する。
# topology_up は、ブリッジ e2eseg に lan・isp・vpnexit を接続し、ホストの既定経路を isp へ向ける。
# topology_down は、名前空間・ブリッジ・既定経路を元に戻す。何度呼んでも同じ結果になる（冪等）。
#
# 注意: 既定経路を変えるため、ssh などのホストの通信は、topology_down まで届かなくなる。
#       試験用ホストのコンテナ（e2e/hosted/container）のような使い捨ての環境でだけ実行する。

# 呼び出し側が先に env.sh を読むこと（. e2e/hosted/lib/env.sh）。ここでは読み直さない（source 時の $0 が呼び出し元を指すため）

# 既定経路の退避: 変更の前の既定経路（"via X dev Y ..."）を 1 行で保存する
topology_save_route() {
  mkdir -p "$E2E_WORK_DIR"
  if [ ! -s "$E2E_ROUTE_FILE" ]; then
    sudo ip -4 route show default | head -n 1 | sed 's/^default //' > "$E2E_ROUTE_FILE"
  fi
}

# 既定経路を退避した値へ戻す。退避が無ければ何もしない
topology_restore_route() {
  if [ -s "$E2E_ROUTE_FILE" ]; then
    sudo ip -4 route replace default $(cat "$E2E_ROUTE_FILE")
    rm -f "$E2E_ROUTE_FILE"
  fi
}

# LAN クライアント側でコマンドを実行する
lan_exec() {
  sudo ip netns exec "$E2E_NS_LAN" "$@"
}

# 名前空間にインターフェース（eth0）を作り、アドレスと既定経路を設定する
topology_add_ns() {
  ns="$1"; addr="$2"; gw="$3"
  sudo ip netns add "$ns"
  sudo ip link add "$ns-h" type veth peer name eth0 netns "$ns"
  sudo ip link set "$ns-h" master "$E2E_BRIDGE"
  sudo ip link set "$ns-h" up
  sudo ip -n "$ns" addr add "$addr" dev eth0
  sudo ip -n "$ns" link set eth0 up
  sudo ip -n "$ns" link set lo up
  if [ -n "$gw" ]; then sudo ip -n "$ns" route add default via "$gw"; fi
}

# 段コンテナの vpn0（WireGuard。モック CLI が作る）の相手を、出口役（vpnexit）に作る。
# 出口役の外の網（vgwx-c）は、段コンテナの外の網（ブリッジ vgw-out）へ topology_attach_outer でつなぐ。
# 出口役は vpn0x で受けた通信を ISP 側（eth0）へ masquerade して出す（ISP からは 192.168.50.200 に見える）。
topology_add_tunnel() {
  printf '%s\n' "$E2E_WG_EXIT_PRIVATE" > "$E2E_WORK_DIR/wg-exit.key"
  chmod 600 "$E2E_WORK_DIR/wg-exit.key"
  sudo ip link add vgwx-h type veth peer name vgwx-c netns "$E2E_NS_VPNEXIT"
  sudo ip -n "$E2E_NS_VPNEXIT" addr add "$E2E_VPNEXIT_OUTER_IP/16" dev vgwx-c
  sudo ip -n "$E2E_NS_VPNEXIT" addr add "$E2E_WG_ENDPOINT/32" dev lo
  sudo ip -n "$E2E_NS_VPNEXIT" addr add "$E2E_WG_ENDPOINT_2/32" dev lo
  sudo ip -n "$E2E_NS_VPNEXIT" link set vgwx-c up
  sudo ip netns exec "$E2E_NS_VPNEXIT" ip link add vpn0x type wireguard
  sudo ip netns exec "$E2E_NS_VPNEXIT" wg set vpn0x listen-port "$E2E_WG_PORT" private-key "$E2E_WORK_DIR/wg-exit.key" peer "$E2E_WG_CLIENT_PUBLIC" allowed-ips 10.66.0.1/32
  sudo ip -n "$E2E_NS_VPNEXIT" addr add "$E2E_TUN_EXIT" dev vpn0x
  sudo ip -n "$E2E_NS_VPNEXIT" link set vpn0x up
  # 2 本目のトンネル（vpn0y）。別の送信元で ISP へ出し、どちらの段から出た通信かを見分けられるようにする
  sudo ip netns exec "$E2E_NS_VPNEXIT" ip link add vpn0y type wireguard
  sudo ip netns exec "$E2E_NS_VPNEXIT" wg set vpn0y listen-port "$E2E_WG_PORT_2" private-key "$E2E_WORK_DIR/wg-exit.key" peer "$E2E_WG_CLIENT_PUBLIC_2" allowed-ips 10.66.1.1/32
  sudo ip -n "$E2E_NS_VPNEXIT" addr add "$E2E_TUN_EXIT_2" dev vpn0y
  sudo ip -n "$E2E_NS_VPNEXIT" link set vpn0y up
  sudo ip -n "$E2E_NS_VPNEXIT" addr add "$E2E_VPNEXIT_IP_2/24" dev eth0
  sudo ip -n "$E2E_NS_VPNEXIT" route add default via "$E2E_ISP_IP"
  sudo ip netns exec "$E2E_NS_VPNEXIT" nft -f - <<NFT
table ip vpnexit {
  chain postrouting {
    type nat hook postrouting priority 100;
    oifname "eth0" ip saddr 10.66.1.0/30 snat to $E2E_VPNEXIT_IP_2
    oifname "eth0" masquerade
  }
}
NFT
}

# 出口役の外の網（vgwx-h）を、段コンテナの外の網のブリッジ（vgw-out。段の配置で作られる）へつなぐ。現れるまで待つ（上限 180 秒）。
topology_attach_outer() {
  deadline=$(( $(date +%s) + 180 ))
  while ! ip link show vgw-out >/dev/null 2>&1; do
    if [ "$(date +%s)" -ge "$deadline" ]; then echo "外の網 vgw-out が現れなかった" 1>&2; return 1; fi
    sleep 2
  done
  sudo ip link set vgwx-h master vgw-out && sudo ip link set vgwx-h up && for address in "$E2E_WG_ENDPOINT" "$E2E_WG_ENDPOINT_2"; do sudo ip route replace "$address/32" via "$E2E_VPNEXIT_OUTER_IP" dev vgw-out || return 1; done
}

# 構成を作る（冪等。既にあれば作り直す）。既定経路の切り替えまで行う
topology_up() {
  topology_links
  topology_route_isp
}

# 既定経路を変えずに、ブリッジと名前空間を作る（導入の間に使う。導入は外部の取得を要するため、経路は後で切り替える）
topology_links() {
  topology_down
  topology_save_route

  sudo ip link add "$E2E_BRIDGE" type bridge
  sudo ip link set "$E2E_BRIDGE" up
  sudo ip addr add "$E2E_HOST_IP/24" dev "$E2E_BRIDGE"

  topology_add_ns "$E2E_NS_LAN" "$E2E_LAN_IP/24" "$E2E_HOST_IP"
  topology_add_ns "$E2E_NS_ISP" "$E2E_ISP_IP/24" ""
  # ISP の模擬サービスは LAN の外のアドレスで待つ（lo に付ける。通信はゲートウェイの既定経路を通る）
  sudo ip -n "$E2E_NS_ISP" addr add "$E2E_ISP_SERVICE_IP/32" dev lo
  sudo ip -n "$E2E_NS_ISP" addr add "$E2E_ISP_BYPASS_IP/32" dev lo
  # 製品が、VPN と回線の疎通の確認に使う宛先
  for address in 1.1.1.1 8.8.8.8; do sudo ip -n "$E2E_NS_ISP" addr add "$address/32" dev lo; done
  topology_add_ns "$E2E_NS_VPNEXIT" "$E2E_VPNEXIT_IP/24" ""
  sudo ip netns exec "$E2E_NS_VPNEXIT" sysctl -qw net.ipv4.ip_forward=1
  topology_add_tunnel
  # LAN クライアントの名前解決は、ゲートウェイの DNS 中継（LAN 側のアドレス）へ向ける
  sudo mkdir -p /etc/netns/"$E2E_NS_LAN"
  printf "nameserver %s\n" "$E2E_HOST_IP" | sudo tee /etc/netns/"$E2E_NS_LAN"/resolv.conf >/dev/null
}

# ホストの既定経路を ISP（上位ルータ）へ向ける。ランナーの通信は元の回線の経路表で出す（試験の駆動自身の通信を保つ）
topology_route_isp() {
  topology_keep_runner_route
  sudo ip route replace default via "$E2E_ISP_IP" dev "$E2E_BRIDGE"
}

# ランナーのユーザーの通信を、元の既定経路（表 $E2E_RUNNER_TABLE）で出す。
# 送信元の規則では、送信元を指定しない通信（ランナーの通信の多く）を防げないため、ユーザー ID で分ける。
# 試験の通信（ホストの docker・LAN 側）は root などの別のユーザーで出るため、経路の移動の対象になる。
topology_keep_runner_route() {
  via="$(sed -n 's/.*via \([^ ]*\).*/\1/p' "$E2E_ROUTE_FILE")"
  dev="$(sed -n 's/.*dev \([^ ]*\).*/\1/p' "$E2E_ROUTE_FILE")"
  uid="$(id -u)"
  if [ -n "$via" ] && [ -n "$dev" ]; then
    sudo ip rule add uidrange "$uid-$uid" lookup "$E2E_RUNNER_TABLE" priority 100
    sudo ip route replace default via "$via" dev "$dev" onlink table "$E2E_RUNNER_TABLE"
  fi
}

# 表 $E2E_RUNNER_TABLE と、その規則を消す（冪等）
topology_drop_runner_route() {
  while sudo ip rule del lookup "$E2E_RUNNER_TABLE" 2>/dev/null; do :; done
  sudo ip route flush table "$E2E_RUNNER_TABLE" 2>/dev/null || true
}

# 構成を壊す（冪等）。既定経路を元に戻し、名前空間とブリッジを削除する
topology_down() {
  topology_drop_runner_route
  topology_restore_route
  # ISP の模擬サービス（isp の名前空間で動く）を止める
  if [ -s "$E2E_ISP_PID_FILE" ]; then sudo kill "$(cat "$E2E_ISP_PID_FILE")" 2>/dev/null || true; fi
  rm -f "$E2E_ISP_PID_FILE"
  sudo rm -rf /etc/netns/"$E2E_NS_LAN"
  for ns in "$E2E_NS_LAN" "$E2E_NS_ISP" "$E2E_NS_VPNEXIT"; do
    sudo ip netns del "$ns" 2>/dev/null || true
  done
  sudo ip link del "$E2E_BRIDGE" 2>/dev/null || true
  return 0
}
