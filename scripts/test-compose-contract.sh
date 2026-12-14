#!/bin/sh
# 責務: root Compose と vendor fragment の merge 契約を検証する。
set -eu

root_dir=${COMPOSE_CONTRACT_ROOT:-$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)}
cd "$root_dir"

for dockerfile in vendors/adguardvpn/Dockerfile vendors/protonvpn/Dockerfile; do
  grep -Eq 'apk add .*sudo.*iproute2.*nftables|apt-get install .*iproute2.*nftables' "$dockerfile" || {
    printf '%s must install iproute2 and nftables\n' "$dockerfile" >&2
    exit 1
  }
  if [ "$dockerfile" = vendors/adguardvpn/Dockerfile ]; then
    grep -Fq 'vpngwgui ALL=(ALL) NOPASSWD:ALL' "$dockerfile" || { printf '%s must retain AdGuard CLI sudo\n' "$dockerfile" >&2; exit 1; }
  else
    grep -Fq 'vpngwgui ALL=(root) NOPASSWD: /usr/sbin/nft, /usr/sbin/ip, /usr/bin/ping' "$dockerfile" || { printf '%s must restrict sudo to nft, ip and ping\n' "$dockerfile" >&2; exit 1; }
    grep -Fq 'chmod 0440 /etc/sudoers.d/vpngwgui' "$dockerfile" || { printf '%s must protect sudoers permissions\n' "$dockerfile" >&2; exit 1; }
    grep -Fq 'visudo -c -f /etc/sudoers.d/vpngwgui' "$dockerfile" || { printf '%s must validate sudoers syntax\n' "$dockerfile" >&2; exit 1; }
    if grep -Fq 'NOPASSWD:ALL' "$dockerfile"; then
      printf '%s must not grant unrestricted sudo\n' "$dockerfile" >&2
      exit 1
    fi
  fi
  if grep -Eq 'setcap|libcap2?-bin|apk add .*libcap([[:space:]]|$)' "$dockerfile"; then
    printf '%s must not use file capabilities\n' "$dockerfile" >&2
    exit 1
  fi
done

# proxy の永続ボリュームの保存先（遮断中の印）は、proxy のユーザー（vpngwgui）が書ける所有者で作る。名前付き volume は初回に image の所有者を引き継ぐ。
grep -Fq 'RUN mkdir -p /var/lib/vpngwgui-proxy && chown vpngwgui:vpngwgui /var/lib/vpngwgui-proxy' proxy/Dockerfile || {
  printf '%s\n' 'proxy/Dockerfile must create /var/lib/vpngwgui-proxy owned by vpngwgui' >&2
  exit 1
}

# ランナーは起動数 0 のイメージ作成定義だけを残す。専用の網・固定 MAC・旧ゲートウェイの宣言（profile の gatewayNetwork）を持たない。段コンテナは常駐処理が作る。
for vendor in adguardvpn protonvpn; do
  docker compose -p vpngwgui -f docker-compose.yml -f "vendors/$vendor/compose.yml" config --format json |
    VENDOR="$vendor" node --input-type=module -e '
      import { readFileSync } from "node:fs";
      let input = ""; for await (const chunk of process.stdin) input += chunk;
      const c = JSON.parse(input), v = process.env.VENDOR, p = JSON.parse(readFileSync(`vendors/${v}/profile.json`, "utf8"));
      const svc = c.services[`runner-${v}`];
      if (!svc) throw new Error(`${v} runner definition missing`);
      if (svc.scale !== 0) throw new Error(`${v} runner must be scaled to 0 so that compose up never starts it`);
      if (svc.build?.dockerfile !== `vendors/${v}/Dockerfile`) throw new Error(`${v} runner must keep its image build definition`);
      if (svc.mac_address !== undefined || svc.cap_add !== undefined || svc.restart !== undefined) throw new Error(`${v} runner must not keep a fixed MAC or runtime settings`);
      if (Object.keys(svc.networks ?? {}).some((name) => name !== "default")) throw new Error(`${v} runner must not join a dedicated network`);
      if (Object.keys(c.networks ?? {}).some((name) => name.startsWith("runner-"))) throw new Error(`${v} dedicated runner network must be removed`);
      // 常駐処理は slotRuntime.image の名前で段を起動する。Compose が作るイメージ名（image 未指定なら <project>-<service>）と一致させる。
      const built = svc.image ?? `vpngwgui-runner-${v}`;
      if (p.slotRuntime?.image !== built) throw new Error(`${v} slotRuntime.image (${p.slotRuntime?.image}) must match the built image (${built})`);
      if (p.gatewayNetwork !== undefined) throw new Error(`${v} profile must not keep the gatewayNetwork declaration`);
    '
done

for legacy_fragment in compose/web.yml compose/api.yml compose/gateway.yml; do
  if [ -e "$legacy_fragment" ]; then
    printf '分離配置用 Compose fragment が残っています: %s\n' "$legacy_fragment" >&2
    exit 1
  fi
done

expected_volumes=''
proton_volumes=''
adguard_volumes=''
for fragment in '' vendors/protonvpn/compose.yml vendors/adguardvpn/compose.yml vendors/protonvpn/compose.yml vendors/adguardvpn/compose.yml; do
  if [ -n "$fragment" ]; then
    docker compose -p vpngwgui -f docker-compose.yml -f "$fragment" config --quiet
    config=$(docker compose -p vpngwgui -f docker-compose.yml -f "$fragment" config --format json)
  else
    docker compose -p vpngwgui -f docker-compose.yml config --quiet
    config=$(docker compose -p vpngwgui -f docker-compose.yml config --format json)
  fi
  case "$fragment" in
    vendors/protonvpn/compose.yml) expected_runner=runner-protonvpn ;;
    vendors/adguardvpn/compose.yml) expected_runner=runner-adguardvpn ;;
    *) expected_runner=none ;;
  esac
  # shellcheck disable=SC2016
  current_volumes=$(printf '%s' "$config" | EXPECTED_RUNNER="$expected_runner" node --input-type=module -e '
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    const config = JSON.parse(input);
    const services = config.services;
    const expected = ["web", "api", "proxy"];
    for (const name of expected) if (!services[name]) throw new Error(`missing service ${name}`);
    for (const name of expected) {
      if (services[name].restart !== "always") throw new Error(`${name} restart policy changed`);
      if (services[name].build?.context !== process.cwd()) throw new Error(`${name} build context changed`);
      if (services[name].build?.args) throw new Error(`${name} must not require legacy build args`);
    }
    if (services.web.build.dockerfile !== "web/Dockerfile" || services.api.build.dockerfile !== "api/Dockerfile" || services.proxy.build.dockerfile !== "proxy/Dockerfile") {
      throw new Error("service Dockerfile mapping changed");
    }
    if (services.web.environment.API_ORIGIN !== "http://api:3000") throw new Error("web must use the root Compose internal HTTP API origin");
    if (services.api.user !== "10001:10001") throw new Error("api service user changed");
    if (services.proxy.init !== true || !(services.proxy.cap_add ?? []).includes("NET_ADMIN")) throw new Error("proxy init/capability contract changed");
    if (services.proxy.environment.DNS_RELAY_PORT !== (process.env.DNS_RELAY_PORT ?? "53")) throw new Error("proxy DNS relay default changed");
    if (services.proxy.environment.LAN_IFACE !== (process.env.LAN_IFACE ?? "")) throw new Error("proxy LAN_IFACE default changed");
    const webPorts = services.web.ports ?? [];
    const configuredWebPort = process.env.WEB_PORT ?? "8080";
    if (webPorts.length !== 1 || webPorts[0].target !== 8080 || webPorts[0].published !== configuredWebPort) {
      throw new Error("web must publish configured WEB_PORT (default 8080) to 8080");
    }
    if ((services.api.ports ?? []).length !== 0) throw new Error("api must not publish ports");
    if (!Object.hasOwn(services.api.networks ?? {}, "app-net")) throw new Error("api must attach to app-net");
    if (services.proxy.network_mode !== "host") throw new Error("proxy must use host networking");
    if ((services.proxy.ports ?? []).length !== 0) throw new Error("proxy must not publish TCP control ports");
    const mounts = new Set(services.proxy.volumes.map((mount) => `${mount.source}:${mount.target}`));
    if (!mounts.has("ctl-socket:/var/run/vpngw-ctl")) throw new Error("runner control socket mount missing");
    if (!services.proxy.volumes.some((mount) => mount.target === "/etc/vpngwgui/vendors" && mount.read_only)) throw new Error("proxy profile mount missing");
    if (!mounts.has("gateway-socket:/run/vpngw-gateway")) throw new Error("gateway socket mount missing");
    const apiMounts = new Set(services.api.volumes.map((mount) => `${mount.source}:${mount.target}`));
    if (!apiMounts.has("api-data:/var/lib/vpngwgui")) throw new Error("api persistent data mount missing");
    if (services.api.volumes.some((mount) => mount.source === "ctl-socket")) throw new Error("api must not mount runner socket");
    if (!services.api.volumes.some((mount) => mount.source === "gateway-socket")) throw new Error("api gateway socket mount missing");
    const hostCtlMount = services.proxy.volumes.find((mount) => mount.target === "/var/run/vpngw-host-ctl");
    if (!hostCtlMount || hostCtlMount.type !== "bind" || hostCtlMount.source !== "/var/lib/vpngwgui-host-ctl" || hostCtlMount.read_only) {
      throw new Error("proxy must read-write bind mount /var/lib/vpngwgui-host-ctl to /var/run/vpngw-host-ctl");
    }
    const stateMount = services.proxy.volumes.find((mount) => mount.target === "/var/lib/vpngwgui-proxy");
    if (!stateMount || stateMount.type !== "volume" || stateMount.source !== "proxy-state" || stateMount.read_only) {
      throw new Error("proxy must read-write mount the proxy-state volume to /var/lib/vpngwgui-proxy");
    }
    if (config.volumes?.["proxy-state"]?.name !== "vpngwgui_proxy-state") throw new Error("proxy-state volume is not project-stable");
    for (const serviceName of ["api", "web"]) {
      if ((services[serviceName].volumes ?? []).some((mount) => mount.target === "/var/run/vpngw-host-ctl" || mount.source === "/var/lib/vpngwgui-host-ctl" || mount.source === "proxy-state")) {
        throw new Error(`${serviceName} must not mount host reboot control directory or the proxy state volume`);
      }
    }
    if (!config.networks?.["app-net"]) throw new Error("app-net missing");
    for (const volume of ["api-data", "gateway-socket", "ctl-socket"]) {
      if (!config.volumes?.[volume]) throw new Error(`named volume ${volume} missing`);
      if (config.volumes[volume].name !== `vpngwgui_${volume}`) throw new Error(`volume ${volume} is not project-stable`);
    }
    const expectedRunner = process.env.EXPECTED_RUNNER;
    for (const runner of ["runner-protonvpn", "runner-adguardvpn"]) {
      if (Boolean(services[runner]) !== (runner === expectedRunner)) throw new Error(`unexpected runner state for ${runner}`);
      if (runner === expectedRunner) {
        if (services[runner].scale !== 0) throw new Error(`${runner} must not start under compose up (scale 0)`);
        if (services[runner].mac_address !== undefined) throw new Error(`${runner} must not keep a fixed MAC`);
        if (Object.keys(services[runner].networks ?? {}).some((name) => name !== "default")) throw new Error(`${runner} must not join a dedicated network`);
      }
    }
    const common = ["api-data", "gateway-socket", "ctl-socket"].map((volume) => config.volumes[volume].name);
    const vendorVolumes = expectedRunner === "runner-protonvpn"
      ? ["proton-config", "proton-keyrings", "proton-cache"].map((volume) => {
          if (!config.volumes?.[volume]) throw new Error(`vendor volume ${volume} missing`);
          return config.volumes[volume].name;
        })
      : expectedRunner === "runner-adguardvpn"
        ? ["adguard-data"].map((volume) => {
            if (!config.volumes?.[volume]) throw new Error(`vendor volume ${volume} missing`);
            return config.volumes[volume].name;
          })
        : [];
    process.stdout.write([...common, ...vendorVolumes].join(" "));
  ')
  common_volumes=$(printf '%s\n' "$current_volumes" | cut -d ' ' -f 1-3)
  if [ -z "$expected_volumes" ]; then expected_volumes=$common_volumes; fi
  if [ "$expected_volumes" != "$common_volumes" ]; then
    printf '%s\n' "Compose common volume names changed across merge: $current_volumes" >&2
    exit 1
  fi
  case "$fragment" in
    vendors/protonvpn/compose.yml)
      current_vendor_volumes=$(printf '%s\n' "$current_volumes" | cut -d ' ' -f 4-6)
      if [ -z "$proton_volumes" ]; then proton_volumes=$current_vendor_volumes; fi
      if [ "$proton_volumes" != "$current_vendor_volumes" ]; then
        printf '%s\n' "Proton persistent volume names changed after fragment re-add: $current_vendor_volumes" >&2
        exit 1
      fi
      ;;
    vendors/adguardvpn/compose.yml)
      current_vendor_volumes=$(printf '%s\n' "$current_volumes" | cut -d ' ' -f 4-)
      if [ -z "$adguard_volumes" ]; then adguard_volumes=$current_vendor_volumes; fi
      if [ "$adguard_volumes" != "$current_vendor_volumes" ]; then
        printf '%s\n' "AdGuard persistent volume names changed after fragment re-add: $current_vendor_volumes" >&2
        exit 1
      fi
      ;;
  esac
done

# Compose が参照しない環境変数は構成エラーにしない。
unused_key_for_compose_contract=ignored
export unused_key_for_compose_contract
docker compose -p vpngwgui -f docker-compose.yml config --quiet
