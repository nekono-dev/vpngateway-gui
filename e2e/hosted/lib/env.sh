#!/bin/sh
# 責務: hosted E2E の定数（ブリッジ名、IP 計画、ポート、名前空間の名前）。他のスクリプトは、この値だけを参照する。

E2E_BRIDGE="e2eseg"
E2E_HOST_IP="192.168.50.1"            # ホスト（ブリッジ側）。LAN クライアントの既定の次ホップ
E2E_NET="192.168.50.0/24"
E2E_ISP_IP="192.168.50.254"           # 上位ルータ（既定経路の次ホップ・VPN 出口の既定経路）
# ISP の模擬サービス（echo・DoH・平文 DNS）の待受。LAN（192.168.50.0/24）の外に置き、LAN クライアントの通信が
# ゲートウェイ（透過ゲートウェイ・VPN・明示的プロキシ）を通るようにする。isp の名前空間の lo に付ける。
E2E_ISP_SERVICE_IP="198.51.100.254"
# 迂回の確認用の名前の IP（echo とは別。迂回の登録が echo の通信を巻き込まないようにする）
E2E_ISP_BYPASS_IP="198.51.100.253"
E2E_LAN_IP="192.168.50.10"            # LAN クライアント
E2E_VPNEXIT_IP="192.168.50.200"       # VPN 出口（LAN 側）
E2E_TUN_HOST="10.66.0.1/30"           # VPN トンネル（段コンテナ内の vpn0。モック CLI が作る）
E2E_TUN_EXIT="10.66.0.2/30"           # VPN トンネル（出口役の vpn0x）
# 段コンテナの vpn0（WireGuard）の相手（出口役）の、外の網（vgw-out）のアドレスと、待受のアドレス・ポート。待受は外の網の外に置き、ホストが外の網のアドレスへ転送する
E2E_VPNEXIT_OUTER_IP="10.212.250.1"
E2E_WG_ENDPOINT="10.214.250.1"
E2E_WG_ENDPOINT_2="10.214.250.2"
E2E_WG_PORT="51820"
# E2E 専用の試験用の鍵（本番では使わない）。モック CLI（e2e/hosted/vendors/mock-cli/network.ts）の鍵と対で一致させる
E2E_WG_EXIT_PRIVATE="WIfewHWOlDGBj0WioivAKUwJHzwwW46hqGL6lSwrH04="
E2E_WG_PORT_2="51821"                 # 2 本目のトンネル（AdGuard VPN のモック。2 段の経路の 1 段目）
E2E_TUN_EXIT_2="10.66.1.2/30"
E2E_WG_CLIENT_PUBLIC_2="0CHSkhpLxyvUb8aYDSFCfObq2YjsvMwIlIymr+6GMG0="
E2E_VPNEXIT_IP_2="192.168.50.201"     # 2 本目のトンネルから ISP へ出るときの送信元
E2E_WG_CLIENT_PUBLIC="ED021KWRQSuIYOeYJLlijdQNiIH9L4o4k+796v0guk4="

E2E_NS_LAN="lan"
E2E_NS_ISP="isp"
E2E_NS_VPNEXIT="vpnexit"

E2E_WEB_PORT="18080"                  # Web UI（ホストのポート）
E2E_ECHO_PORT="443"
E2E_DOH_PORT="443"

# 既定経路の退避先（topology_up が書き、topology_down が読む）。git の対象外の作業場所
E2E_WORK_DIR="${E2E_WORK_DIR:-e2e/hosted/.work}"
E2E_ROUTE_FILE="$E2E_WORK_DIR/default-route.txt"
# ISP の模擬サービスの PID（provision_isp_start が書き、topology_down が止める）
E2E_ISP_PID_FILE="$E2E_WORK_DIR/isp.pid"

# 試験を駆動するユーザー自身の通信を守る経路表。既定経路を移しても、ホスト発の通信はこの表で元の回線へ出る
E2E_RUNNER_TABLE="200"   # 製品の迂回の規則（fwmark 0x100 → 表 100）と衝突させない
