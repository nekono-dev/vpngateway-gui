#!/bin/sh
# 責務: Web の証明書の自動作成・再利用・作り直し・撤去と、外部の証明書の優先を確かめる
# shellcheck disable=SC1091,SC2034
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/../../.." && pwd)
temporary=$(mktemp -d)
trap 'rm -rf "$temporary"' EXIT HUP INT TERM
hp_repo_root=$temporary
hp_web_tls_dir=$temporary/tls/auto
. "$root/compose/host-preparation/common.sh"
. "$root/compose/host-preparation/web-tls.sh"
address=192.168.10.5
ip() { printf '2: br0    inet %s/24 brd 192.168.10.255 scope global br0\n' "$address"; }
uname() { printf '%s\n' Gateway; }
chown() { :; }
env_file() { printf 'LAN_IFACE=br0\n' > "$temporary/.env"; [ "$#" -eq 0 ] || printf '%s\n' "$@" >> "$temporary/.env"; }
fail() { printf 'web-tls: %s\n' "$1" >&2; exit 1; }
expect_mode() { [ "$(hp_web_tls_mode)" = "$1" ] || fail "方式が $1 になりません"; }

env_file; expect_mode off
hp_apply_web_tls; [ ! -e "$hp_web_tls_dir" ] || fail 'HTTP なのに証明書を作りました'
env_file WEB_HTTPS_ENABLED=true WEB_TLS_CERT_HOST_PATH=/a.crt; expect_mode invalid
if hp_check_web_tls >/dev/null 2>&1; then fail '片方だけの指定を受け付けました'; fi
env_file WEB_HTTPS_ENABLED=true WEB_TLS_CERT_HOST_PATH=/a.crt WEB_TLS_KEY_HOST_PATH=/a.key; expect_mode external
hp_apply_web_tls; [ ! -e "$hp_web_tls_dir" ] || fail '外部の証明書があるのに作りました'

env_file WEB_HTTPS_ENABLED=true; expect_mode auto
hp_apply_web_tls >/dev/null
verify() { openssl verify -purpose sslserver -CAfile "$hp_web_tls_dir/ca.crt" "$@" "$hp_web_tls_dir/web.crt" >/dev/null 2>&1; }
verify -verify_ip 192.168.10.5 || fail 'アドレスで検証できません'
verify -verify_hostname gateway.local || fail 'ホスト名で検証できません'
[ "$(stat -c %a "$hp_web_tls_dir/ca.key") $(stat -c %a "$hp_web_tls_dir/web.key")" = '600 640' ] || fail '鍵の権限が不正です'
[ "$(ls -A "$hp_web_tls_dir" | wc -l)" -eq 4 ] || fail '一時ファイルが残っています'

sum() { cksum < "$hp_web_tls_dir/$1"; }
ca=$(sum ca.crt); cert=$(sum web.crt)
hp_apply_web_tls >/dev/null
[ "$cert" = "$(sum web.crt)" ] || fail '変化が無いのに作り直しました'
address=192.168.10.6
hp_apply_web_tls >/dev/null
verify -verify_ip 192.168.10.6 || fail 'アドレスの変更に追従しません'
[ "$ca" = "$(sum ca.crt)" ] || fail 'アドレスの変更で認証局まで変わりました'

# 認証局の鍵が漏れても、外部のサイトの証明書は通らないこと。
mkdir "$temporary/evil"; cp "$hp_web_tls_dir/ca.key" "$hp_web_tls_dir/ca.crt" "$temporary/evil/"
for name in DNS:example.com IP:8.8.8.8; do
  hp_web_tls_create_cert "$temporary/evil" "$name"
  if hp_web_tls_valid "$temporary/evil"; then fail "$name の証明書が通りました"; fi
done

# 認証局の制限の外へ変わったときは、認証局ごと作り直して使えるようにする。
address=203.0.113.7
hp_apply_web_tls >/dev/null
verify -verify_ip 203.0.113.7 || fail '認証局を作り直せません'
[ "$ca" != "$(sum ca.crt)" ] || fail '認証局が作り直されていません'

hp_remove_web_tls >/dev/null
[ ! -e "$hp_web_tls_dir" ] && [ -d "$temporary/tls" ] || fail '撤去の範囲が不正です'
printf '%s\n' 'web-tls: OK'
