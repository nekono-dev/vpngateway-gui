# AdGuard VPN用ランナー（`runner-adguardvpn`）のイメージ。AdGuard VPN CLIの実行環境と、実行要求の受け口（`dist/runner.js`）
# と出口・中継規則用の nftables を持つ。3proxy は含めない。

# ビルドステージ: npm workspacesの依存解決のためリポジトリルートをbuild contextとする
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

# ビルドステージ: 実VPNベンダーCLI（AdGuard VPN CLI）バイナリの取得。
# ソース非公開の配布バイナリのため、公式GitHub Releasesから対象アーキテクチャ向けの
# 静的リンク済みバイナリを取得する（ビルド時のみネットワークアクセスが必要。実行イメージには含めない）。
FROM alpine:3.20 AS vpn-cli
# 動作確認済みバージョンを固定する。更新時はこの値のみを変更する。
ARG ADGUARDVPN_CLI_VERSION=1.7.12
ARG TARGETARCH
RUN apk add --no-cache curl tar \
  && case "$TARGETARCH" in \
       amd64) CLI_ARCH=x86_64 ;; \
       arm64) CLI_ARCH=aarch64 ;; \
       arm) CLI_ARCH=armv7 ;; \
       *) echo "unsupported TARGETARCH: $TARGETARCH" 1>&2; exit 1 ;; \
     esac \
  && curl -fsSL -o /tmp/adguardvpn-cli.tar.gz \
       "https://github.com/AdguardTeam/AdGuardVPNCLI/releases/download/v${ADGUARDVPN_CLI_VERSION}-release/adguardvpn-cli-${ADGUARDVPN_CLI_VERSION}-linux-${CLI_ARCH}.tar.gz" \
  && mkdir -p /opt/adguardvpn_cli \
  # 配布アーカイブは"adguardvpn-cli-<version>-linux-<arch>/"というトップレベルディレクトリの下に
  # バイナリ等を格納しているため、--strip-components=1でそれを取り除いて展開する。
  && tar -xzf /tmp/adguardvpn-cli.tar.gz -C /opt/adguardvpn_cli --strip-components=1 \
  && chmod +x /opt/adguardvpn_cli/adguardvpn-cli \
  && rm /tmp/adguardvpn-cli.tar.gz

# 実行ステージ
FROM node:22-alpine
# AdGuard VPN CLIは非rootユーザー実行時、TUNインターフェース設定（ip link等）の実行にsudoを要求する
# （cap_add: NET_ADMINを付与していてもCLI内部の実装上sudo経由での昇格が必須）。
# 既存のCLI要件によりvpngwguiにパスワードなしsudoを付与する（AdGuardのみ）。iproute2はCLIがip経路を操作するため。
# iputils（ping）は、段の通信サイズ測定で分割禁止（ping -M do）を使うために入れる。BusyBox の ping は分割禁止に対応しない。
RUN apk add --no-cache sudo iproute2 nftables iputils \
  && addgroup -g 10001 vpngwgui && adduser -D -u 10001 -G vpngwgui vpngwgui \
  && echo "vpngwgui ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/vpngwgui \
  && chmod 0440 /etc/sudoers.d/vpngwgui
WORKDIR /app
COPY --from=build /repo/services/proxy/dist ./dist
COPY --from=vpn-cli /opt/adguardvpn_cli/adguardvpn-cli /usr/local/bin/adguardvpn-cli
COPY vendors/adguardvpn/entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN mkdir -p /var/run/vpngw-ctl \
  && chown vpngwgui:vpngwgui /var/run/vpngw-ctl \
  # AdGuard VPN CLIはログイン情報を$HOME/.local/share/adguardvpn-cliへ保存する。
  # コンテナ再作成のたびに再ログインが必要にならないよう、named volumeでマウントする前提でディレクトリを用意する
  # （deploy/docker-compose.ymlのrunner-adguardvpnサービスのvolumes参照）。
  && mkdir -p /home/vpngwgui/.local/share/adguardvpn-cli \
  && chown -R vpngwgui:vpngwgui /home/vpngwgui \
  # 実CLIがログインセッションの妥当性検証に用いる/etc/machine-id・/var/lib/dbus/machine-idを、
  # 起動時にvpngwgui権限で書き換えられるよう、ファイル自体を事前にvpngwgui所有で用意しておく
  # （親ディレクトリの所有権は変更しない。entrypoint.sh参照）。
  && touch /etc/machine-id && chown vpngwgui:vpngwgui /etc/machine-id \
  && mkdir -p /var/lib/dbus && touch /var/lib/dbus/machine-id && chown vpngwgui:vpngwgui /var/lib/dbus/machine-id \
  && chmod +x /usr/local/bin/docker-entrypoint.sh
USER vpngwgui
ENV CTL_SOCKET_PATH=/var/run/vpngw-ctl/runner-adguardvpn.sock
ENV HOME=/home/vpngwgui
# このランナーが実行してよいバイナリ（allowlist.ts）。実運用のイメージにビルド時に焼き込み、composeでは上書きしない。
ENV RUNNER_ALLOWED_BINARY=/usr/local/bin/adguardvpn-cli
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "dist/runner.js"]
