// 責務: 透過ゲートウェイの動作確認（gateway 群）。接続中、LAN クライアント（名前空間 lan）の通信が VPN の出口から出ることと、段のイメージの更新後に API を再起動すると、新しい段コンテナで接続が戻ることを確かめる。

import { execFileSync } from "node:child_process";
import { test, expect } from "@playwright/test";
import { apiClient, runnerContainer } from "../../fixtures/stack";
import { ECHO_URL, VPN_EGRESS_IP, networkDump, connectVpn, disconnectVpn, ensureAdminLogin, lanFetch, loginVpn, patchConfig } from "../../fixtures/gateway";

test("接続中、LAN クライアントの通信の送信元は VPN 出口の IP になる", async () => {
  test.setTimeout(5 * 60 * 1000);
  const client = apiClient();
  await ensureAdminLogin(client);
  await loginVpn(client);
  await patchConfig(client, {
    transparentGatewayEnabled: true,
    killSwitch: true,
    explicitProxyEnabled: false,
    dnsRelayEnabled: false,
    excludedDomains: [],
  });
  try {
    await connectVpn(client);
    const res = await lanFetch(ECHO_URL);
    expect(res.ok, res.ok ? "" : `${res.error}\n${await networkDump()}`).toBe(true);
    expect(res.ok && res.body, await networkDump()).toBe(VPN_EGRESS_IP);

    // 段のイメージを、同じ名前のまま中身だけ新しくする（更新と同じ状態）。API の再起動後に、新しいイメージの段で接続が戻る。
    const image = "vpngwgui-runner-protonvpn";
    const docker = (args: string[], input?: string) => execFileSync("sudo", ["docker", ...args], { encoding: "utf8", input }).trim();
    docker(["build", "-t", image, "-"], `FROM ${image}\nLABEL e2e.updated=1\n`);
    const updated = docker(["image", "inspect", "-f", "{{.Id}}", image]);
    docker(["restart", "vpngwgui-api-1"]);
    await expect.poll(() => docker(["inspect", "-f", "{{.Image}}", runnerContainer("protonvpn")]), { timeout: 60_000 }).toBe(updated);
    await expect.poll(async () => {
      const again = await lanFetch(ECHO_URL);
      return again.ok ? again.body : again.error;
    }, { timeout: 90_000, intervals: [3_000] }).toBe(VPN_EGRESS_IP);
  } finally {
    // API の再起動でログインの状態が消えるため、入り直してから切断する。
    await ensureAdminLogin(client).catch(() => undefined);
    await disconnectVpn(client).catch(() => undefined);
  }
});
