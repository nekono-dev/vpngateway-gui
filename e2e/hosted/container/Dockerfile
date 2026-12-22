# 責務: hosted E2E を流す「使い捨てのマシン役」のイメージ。systemd を PID 1 とし、Docker 公式版・Node・Playwright を入れる。
# 経路・ネットワーク名前空間・ホスト準備の変更は、このコンテナの中だけで起きる（起動は e2e/hosted/container/run.sh）。
FROM ubuntu:24.04

ARG PLAYWRIGHT_VERSION
ENV DEBIAN_FRONTEND=noninteractive

# systemd とホスト準備・試験の駆動に要るコマンド
RUN apt-get update && apt-get install -y --no-install-recommends \
      systemd systemd-sysv dbus sudo ca-certificates curl gnupg jq kmod \
      iproute2 iptables nftables wireguard-tools util-linux openssl git \
  && rm -rf /var/lib/apt/lists/*

# Docker 公式版（ホスト準備は Engine 28 以上の docker-ce を求める）
RUN install -m 0755 -d /etc/apt/keyrings \
  && curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc \
  && echo "deb [signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable" > /etc/apt/sources.list.d/docker.list \
  && apt-get update && apt-get install -y --no-install-recommends docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin \
  && rm -rf /var/lib/apt/lists/*

# Node 22（NodeSource）
RUN curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
  && apt-get install -y --no-install-recommends nodejs \
  && rm -rf /var/lib/apt/lists/*

# 試験は sudo が使える一般ユーザーで流す（root では経路の規則が試験の通信を巻き込むため）
RUN useradd -m -s /bin/bash -G docker runner \
  && echo 'runner ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/runner && chmod 0440 /etc/sudoers.d/runner

# Playwright の chromium（版はリポジトリの package-lock.json に合わせて渡す）
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers
RUN npx -y "playwright@${PLAYWRIGHT_VERSION}" install --with-deps chromium && chmod -R a+rX /opt/pw-browsers

# コンテナの中で不要な systemd の unit を止める
RUN systemctl mask systemd-resolved.service systemd-networkd.service getty.target console-getty.service \
  && systemctl enable docker.service

STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
