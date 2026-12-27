# Proton VPN用ランナー（`runner-protonvpn`）のイメージ。Proton VPN公式CLI（proton-vpn-cli）の実行環境と、実行要求の受け口
# （`dist/runner.js`）と出口・中継規則用の nftables を持つ。3proxy は含めない。
# 公式CLIはNetworkManager・Secret Service（gnome-keyring）・システム/セッションD-Busに依存し、公式にはheadless非対応のため、
# それらをこのコンテナ内で起動する（エントリポイント`entrypoint.sh`）。
# 設計:

# ビルドステージ: ランナー本体（TypeScript）。他のランナーと同じ（実行時の依存パッケージは無く、distのみを使う）。
FROM node:22-alpine AS build
WORKDIR /repo
COPY package.json package-lock.json* ./
COPY services/web/package.json services/web/package.json
COPY services/api/package.json services/api/package.json
COPY services/proxy/package.json services/proxy/package.json
RUN npm ci
COPY services/proxy services/proxy
COPY tsconfig.base.json tsconfig.base.json
RUN npm run build -w services/proxy

# Node.jsの実行バイナリの取得元（公式イメージ。Debian 12のglibc 2.36向けで、Ubuntu 24.04（glibc 2.39）でも動く）。
FROM node:22-bookworm-slim AS node-runtime

# 実行ステージ
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
# 依存の内訳:
# - gnupg・apt-transport-https: Proton公式リポジトリのリリースパッケージ（protonvpn-stable-release）の依存（署名鍵の導入用）。
# - proton-vpn-cli: 公式CLI本体。依存でNetworkManager・python3-gi・wireguard-tools・gnome-keyring等が入る。
# - dbus: システムバス・セッションバス（NM・keyringがD-Bus上で動く）。
# - libsecret-tools: 検証用のsecret-tool（Secret Serviceの動作確認。実行には不要）。iproute2: 経路操作用。
# - util-linux(setpriv): rootのエントリポイントから非root（vpngwgui）へ権限を落とすため。
# - sudo: 非rootのrunner.jsが出口・中継規則を適用する際、nft/ipだけを実行するため。
# - iputils-ping: 段の通信サイズ測定で分割禁止（ping -M do）を使うため（BusyBox の ping は分割禁止に対応しない）。
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl gnupg apt-transport-https dbus libsecret-tools iproute2 nftables util-linux procps sudo iputils-ping \
  && curl -fsSL -o /tmp/protonvpn-release.deb https://repo.protonvpn.com/debian/dists/stable/main/binary-all/protonvpn-stable-release_1.0.8_all.deb \
  && dpkg -i /tmp/protonvpn-release.deb \
  && apt-get update \
  # proton-vpn-daemon（proton-vpn-cliの依存。分割トンネリング用のサービスで、本システムでは使わない）のpostinstは、
  # systemd無しの環境でも`systemctl daemon-reload/enable/start`を無条件に実行して失敗する。導入の間だけ、
  # /usr/bin/systemctlを何もしないスタブへ差し替える（dpkg-divertで、後から導入される本物のsystemctlは退避先へ入る。
  # /usr/local/binへ置く方法は、dpkgがmaintainerスクリプトの実行時にPATHを変えるため効かなかった）。導入後に元へ戻す。
  && dpkg-divert --local --rename --add /usr/bin/systemctl \
  && printf '#!/bin/sh\nexit 0\n' > /usr/bin/systemctl && chmod +x /usr/bin/systemctl \
  && apt-get install -y --no-install-recommends proton-vpn-cli \
  && rm -f /usr/bin/systemctl \
  && dpkg-divert --local --rename --remove /usr/bin/systemctl \
  && rm -f /tmp/protonvpn-release.deb \
  && rm -rf /var/lib/apt/lists/*

# 非root実行ユーザー（他のランナー・ネットワークコンテナと同じUID/GID。ctl-socketボリュームの所有権を共有するため）。
# runner.js は entrypoint から非rootで実行する。規則適用に必要な nft/ip/ping（段の通信サイズ測定）のみ sudo を許可する。
RUN groupadd -g 10001 vpngwgui \
  && useradd -m -u 10001 -g 10001 -s /usr/sbin/nologin vpngwgui \
  && printf 'vpngwgui ALL=(root) NOPASSWD: /usr/sbin/nft, /usr/sbin/ip, /usr/bin/ping\n' > /etc/sudoers.d/vpngwgui \
  && chmod 0440 /etc/sudoers.d/vpngwgui \
  && visudo -c -f /etc/sudoers.d/vpngwgui \
  && mkdir -p /var/run/vpngw-ctl /home/vpngwgui/.config/Proton /home/vpngwgui/.cache/Proton /home/vpngwgui/.local/share/keyrings \
  && chown -R vpngwgui:vpngwgui /var/run/vpngw-ctl /home/vpngwgui

# ランナー専用 bridge の外側インターフェースを奪わないよう、WireGuard デバイス以外を全て管理対象外にする。
COPY vendors/protonvpn/networkmanager-vpngwgui.conf /usr/local/share/networkmanager-vpngwgui.conf.tmpl

WORKDIR /app
COPY --from=build /repo/services/proxy/dist ./dist
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY vendors/protonvpn/entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh
ENV CTL_SOCKET_PATH=/var/run/vpngw-ctl/runner-protonvpn.sock
ENV HOME=/home/vpngwgui
# このランナーが実行してよいバイナリ（allowlist.ts）。実運用のイメージにビルド時に焼き込み、composeでは上書きしない。
ENV RUNNER_ALLOWED_BINARY=/usr/bin/protonvpn
# エントリポイントがroot権限でD-Bus・NetworkManagerを起動し、ランナー本体は`vpngwgui`へ権限を落として起動する。
# 非rootのランナーはsudoでnft/ipだけを実行できる。
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "dist/runner.js"]
