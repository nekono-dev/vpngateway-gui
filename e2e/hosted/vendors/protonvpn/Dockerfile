# Proton VPN 用ランナー（runner-protonvpn）のモック版。E2E（hosted）専用で、本番のイメージ（vendors/protonvpn/Dockerfile）の代わりに使う。
# 本番のランナー本体（dist/runner.js）と同じ受け口を持ち、公式 CLI の代わりに mock-cli（mockvpn.mjs）を /usr/bin/protonvpn に置く。
# 公式 CLI の依存（D-Bus・NetworkManager・keyring）は持たない。経路の操作（vpn0・既定経路）は、コンテナ内の ip と wg（WireGuard。トンネルの相手は出口役）で行う。

# ビルドステージ: ランナー本体と、モック CLI（1 ファイルに束ねる）。
FROM node:22-bookworm-slim AS build
WORKDIR /repo
COPY package.json package-lock.json ./
COPY services/web/package.json services/web/package.json
COPY services/api/package.json services/api/package.json
COPY services/proxy/package.json services/proxy/package.json
RUN npm ci --no-audit --no-fund
COPY services/proxy services/proxy
COPY tsconfig.base.json tsconfig.base.json
RUN npm run build -w services/proxy
COPY e2e/hosted/vendors/mock-cli e2e/hosted/vendors/mock-cli
RUN ./node_modules/.bin/esbuild e2e/hosted/vendors/mock-cli/main.ts --bundle --platform=node --format=esm --target=node22 --outfile=/out/mockvpn.mjs

# 実行ステージ
FROM node:22-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends iproute2 nftables sudo wireguard-tools iputils-ping \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd -g 10001 vpngwgui \
  && useradd -u 10001 -g 10001 -M -s /usr/sbin/nologin vpngwgui \
  && printf 'vpngwgui ALL=(root) NOPASSWD: /usr/bin/ip, /usr/sbin/ip, /sbin/ip, /usr/bin/wg, /usr/bin/ping, /usr/sbin/nft\n' > /etc/sudoers.d/vpngwgui-mock \
  && chmod 0440 /etc/sudoers.d/vpngwgui-mock
WORKDIR /app
COPY --from=build /repo/services/proxy/dist ./dist
COPY --from=build /out/mockvpn.mjs /opt/mock/mockvpn.mjs
COPY vendors /opt/mock/vendors
# 許可されたバイナリのパス（RUNNER_ALLOWED_BINARY）に、モック CLI の呼び出し名を置く
RUN printf '#!/bin/sh\nexec node /opt/mock/mockvpn.mjs protonvpn "$@"\n' > /usr/bin/protonvpn && chmod 755 /usr/bin/protonvpn
ENV RUNNER_ALLOWED_BINARY=/usr/bin/protonvpn
ENV MOCKVPN_SAMPLES_DIR=/opt/mock/vendors
# 状態（ログイン）は段コンテナの保存領域（profile.json の slotRuntime の proton-config）に置く。作り直しでもログインを残すため
ENV MOCKVPN_STATE_DIR=/home/vpngwgui/.config/Proton
ENV CTL_SOCKET_PATH=/var/run/vpngw-ctl/runner-protonvpn.sock
RUN mkdir -p /var/run/vpngw-ctl /home/vpngwgui/.config/Proton && chown 10001:10001 /var/run/vpngw-ctl
# サーバカタログ（VPN/serverlist.json）の書き込み先。本番の CLI のキャッシュと同じ位置（vendors/protonvpn/compose.yml の proton-cache に対応）
RUN mkdir -p /home/vpngwgui/.cache/Proton && chown -R 10001:10001 /home/vpngwgui
# 常駐処理は profile.json の startAsRoot により root で起動する。本番の entrypoint.sh と同じく、ランナーは 10001 へ落として動かす
ENV HOME=/home/vpngwgui
CMD ["setpriv", "--reuid=10001", "--regid=10001", "--init-groups", "node", "dist/runner.js"]
