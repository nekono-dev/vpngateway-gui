#!/bin/sh
# 責務: Web の HTTPS で使う証明書を、.env に外部の証明書の指定が無いときだけ自動で作り、保ち、撤去する
# shellcheck disable=SC2154

hp_web_tls_dir=${hp_web_tls_dir:-/etc/vpngwgui/tls/auto}
hp_web_tls_ca_days=3650
# iOS は、有効期間が 825 日を超えるサーバ証明書を受け付けない。
hp_web_tls_cert_days=820
hp_web_tls_renew_seconds=2592000

# .env の設定から方式を出す。off（HTTP）・auto（自動作成）・external（外部の証明書）・invalid（設定の誤り）。
hp_web_tls_mode() {
  hp_web_tls_env=$hp_repo_root/.env
  for hp_web_tls_key in WEB_HTTPS_ENABLED WEB_TLS_CERT_HOST_PATH WEB_TLS_KEY_HOST_PATH; do
    hp_web_tls_count=$(grep -Ec "^[[:space:]]*${hp_web_tls_key}[[:space:]]*=" "$hp_web_tls_env" 2>/dev/null || :)
    [ "${hp_web_tls_count:-0}" -le 1 ] || { printf '%s\n' invalid; return 0; }
  done
  if [ "$(hp_read_env_value WEB_HTTPS_ENABLED "$hp_web_tls_env" 2>/dev/null || :)" != true ]; then
    printf '%s\n' off
    return 0
  fi
  hp_web_tls_cert=$(hp_read_env_value WEB_TLS_CERT_HOST_PATH "$hp_web_tls_env" 2>/dev/null || :)
  hp_web_tls_key=$(hp_read_env_value WEB_TLS_KEY_HOST_PATH "$hp_web_tls_env" 2>/dev/null || :)
  if [ -z "$hp_web_tls_cert" ] && [ -z "$hp_web_tls_key" ]; then printf '%s\n' auto
  elif [ -n "$hp_web_tls_cert" ] && [ -n "$hp_web_tls_key" ]; then printf '%s\n' external
  else printf '%s\n' invalid
  fi
}

# 変更を始める前の検査。
hp_check_web_tls() {
  case "$(hp_web_tls_mode)" in
    off) printf '%s\n' 'OK: Web は HTTP' ;;
    external) printf '%s\n' 'OK: Web の証明書は外部のものを使用' ;;
    auto)
      command -v openssl >/dev/null 2>&1 || { printf '%s\n' 'NG: Web の証明書の自動作成には openssl が必要です' >&2; return 1; }
      printf '%s\n' 'OK: Web の証明書は apply で自動作成'
      ;;
    *)
      printf '%s\n' 'NG: WEB_TLS_CERT_HOST_PATH と WEB_TLS_KEY_HOST_PATH は、両方を 1 回ずつ指定するか、両方とも省いてください' >&2
      return 1
      ;;
  esac
}

# 証明書に入れる名前とアドレス（ホスト名と、LAN_IFACE の IPv4 アドレスすべて）を出す。
hp_web_tls_san() {
  hp_web_tls_iface=$(hp_read_lan_iface "$hp_repo_root") || return 1
  hp_web_tls_ips=$(ip -o -4 addr show dev "$hp_web_tls_iface" scope global | awk '{ sub(/\/.*/, "", $4); printf "%sIP:%s", sep, $4; sep = "," }')
  [ -n "$hp_web_tls_ips" ] || { printf 'host-preparation: %s に IPv4 アドレスがありません\n' "$hp_web_tls_iface" >&2; return 1; }
  hp_web_tls_host=$(uname -n | tr '[:upper:]' '[:lower:]')
  if printf '%s\n' "$hp_web_tls_host" | grep -Eq '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'; then
    printf 'DNS:%s,DNS:%s.local,%s\n' "$hp_web_tls_host" "$hp_web_tls_host" "$hp_web_tls_ips"
  else
    printf '%s\n' "$hp_web_tls_ips"
  fi
}

hp_web_tls_cert_san() {
  openssl x509 -in "$1" -noout -ext subjectAltName 2>/dev/null | sed -n '2s/IP Address:/IP:/g; 2s/[[:space:]]//gp'
}

# 認証局（引数 1 の directory の ca.crt）で、サーバ証明書（web.crt）と秘密鍵（web.key）が使えるか。
hp_web_tls_valid() {
  openssl verify -purpose sslserver -CAfile "$1/ca.crt" "$1/web.crt" >/dev/null 2>&1 &&
    [ "$(openssl x509 -in "$1/web.crt" -noout -pubkey 2>/dev/null)" = "$(openssl pkey -in "$1/web.key" -pubout 2>/dev/null)" ]
}

# 認証局を作る。端末に信頼させるものなので、鍵が漏れても外部のサイトを偽れないよう、
# 使える先をこのサーバの名前・アドレスと、家庭内などで使う私用アドレスの範囲に限る。引数: 作成先 名前とアドレス。
hp_web_tls_create_ca() {
  hp_web_tls_permitted=$(printf '%s\n' "$2" | tr ',' '\n' | sed -e 's/^/permitted;/' -e '/;IP:/s|$|/255.255.255.255|' | tr '\n' ',')
  hp_web_tls_permitted="${hp_web_tls_permitted}permitted;IP:10.0.0.0/255.0.0.0,permitted;IP:172.16.0.0/255.240.0.0,permitted;IP:192.168.0.0/255.255.0.0"
  # 名前が 1 つも無いと名前の制限が付かず、どの名前でも偽れるため、使われない名前で埋める。
  case "$2" in *DNS:*) ;; *) hp_web_tls_permitted="$hp_web_tls_permitted,permitted;DNS:vpngateway.invalid" ;; esac
  openssl req -x509 -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -sha256 \
    -days "$hp_web_tls_ca_days" -subj "/CN=VPNGateway CA ($(uname -n | cut -c1-40))" \
    -addext 'keyUsage=critical,keyCertSign,cRLSign' -addext "nameConstraints=critical,$hp_web_tls_permitted" \
    -keyout "$1/ca.key" -out "$1/ca.crt" 2>/dev/null
}

# サーバ証明書を作る。引数: 作成先（ca.key と ca.crt があること） 名前とアドレス。
hp_web_tls_create_cert() {
  printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=%s\n' "$2" > "$1/ext" || return 1
  openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -sha256 -subj '/CN=VPNGateway Web' \
    -keyout "$1/web.key" -out "$1/web.csr" 2>/dev/null &&
    openssl x509 -req -sha256 -days "$hp_web_tls_cert_days" -in "$1/web.csr" -CA "$1/ca.crt" -CAkey "$1/ca.key" \
      -set_serial "0x$(openssl rand -hex 16)" -extfile "$1/ext" -out "$1/web.crt" 2>/dev/null
}

hp_web_tls_generate() {
  hp_web_tls_new_ca=1
  # 端末での信頼設定をやり直さずに済むよう、認証局は使える限り使い続ける。
  if [ -f "$hp_web_tls_dir/ca.key" ] && openssl x509 -in "$hp_web_tls_dir/ca.crt" -noout -checkend "$((hp_web_tls_cert_days * 86400))" >/dev/null 2>&1; then
    cp "$hp_web_tls_dir/ca.key" "$hp_web_tls_dir/ca.crt" "$hp_web_tls_tmp/" || return 1
    if hp_web_tls_create_cert "$hp_web_tls_tmp" "$1" && hp_web_tls_valid "$hp_web_tls_tmp"; then hp_web_tls_new_ca=0; fi
  fi
  if [ "$hp_web_tls_new_ca" -eq 1 ]; then
    hp_web_tls_create_ca "$hp_web_tls_tmp" "$1" && hp_web_tls_create_cert "$hp_web_tls_tmp" "$1" && hp_web_tls_valid "$hp_web_tls_tmp" || return 1
  fi
  # Web のコンテナ（UID・GID 10001）が読むのは web.crt と web.key だけ。ca.key は root だけが読める。
  chmod 0644 "$hp_web_tls_tmp/ca.crt" "$hp_web_tls_tmp/web.crt" && chmod 0600 "$hp_web_tls_tmp/ca.key" &&
    chown root:10001 "$hp_web_tls_tmp/web.key" && chmod 0640 "$hp_web_tls_tmp/web.key" || return 1
  for hp_web_tls_file in ca.key ca.crt web.key web.crt; do
    mv -f "$hp_web_tls_tmp/$hp_web_tls_file" "$hp_web_tls_dir/$hp_web_tls_file" || return 1
  done
}

hp_apply_web_tls() {
  [ "$(hp_web_tls_mode)" = auto ] || return 0
  hp_web_tls_names=$(hp_web_tls_san) || return 1
  if openssl x509 -in "$hp_web_tls_dir/web.crt" -noout -checkend "$hp_web_tls_renew_seconds" >/dev/null 2>&1 &&
    [ "$(hp_web_tls_cert_san "$hp_web_tls_dir/web.crt")" = "$hp_web_tls_names" ] && hp_web_tls_valid "$hp_web_tls_dir"; then
    printf 'Web の証明書: 作成済みのものを使います（%s）\n' "$hp_web_tls_names"
    return 0
  fi
  mkdir -p "$hp_web_tls_dir" && chmod 0755 "$hp_web_tls_dir" || return 1
  hp_web_tls_tmp=$(mktemp -d "$hp_web_tls_dir/.new.XXXXXX") || return 1
  if hp_web_tls_generate "$hp_web_tls_names"; then hp_web_tls_result=0; else hp_web_tls_result=1; fi
  rm -rf "$hp_web_tls_tmp"
  [ "$hp_web_tls_result" -eq 0 ] || return 1
  printf 'Web の証明書: 作成しました（%s）\n' "$hp_web_tls_names"
  [ "$hp_web_tls_new_ca" -eq 0 ] || printf 'Web の証明書: 端末で信頼させる認証局の証明書は %s です\n' "$hp_web_tls_dir/ca.crt"
  printf '%s\n' 'Web の証明書: Web が起動中なら sudo docker compose -p vpngwgui up -d --force-recreate web で反映してください'
}

# 自動で作ったものだけを消す。外部の証明書には触れない。
hp_remove_web_tls() {
  [ -d "$hp_web_tls_dir" ] || return 0
  rm -f "$hp_web_tls_dir/ca.key" "$hp_web_tls_dir/ca.crt" "$hp_web_tls_dir/web.key" "$hp_web_tls_dir/web.crt" || return 1
  rmdir "$hp_web_tls_dir" || return 1
  printf '%s\n' '解除済み: 自動で作成した Web の証明書'
}
