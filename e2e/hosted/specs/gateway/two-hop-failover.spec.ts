// 責務: 2 段の経路の出口が「接続中のまま通信だけ通らない」状態になったとき、1 段目から通信を続け、自動で出口をつなぎ直して元の経路へ戻ることを確かめる（gateway 群）。

import { execFileSync } from "node:child_process";
import { test, expect } from "@playwright/test";
import { apiClient, runnerContainer } from "../../fixtures/stack";
import { ECHO_URL, VPN_EGRESS_IP, connectVpn, disconnectVpn, ensureAdminLogin, lanFetch, loginVpn, networkDump, patchConfig } from "../../fixtures/gateway";

// 1 段目（AdGuard VPN のモック）から出た通信の送信元（env.sh の E2E_VPNEXIT_IP_2 と一致させる）。
const FIRST_HOP_EGRESS_IP = "192.168.50.201";

test("出口の通信が途絶えたら、1 段目から通信を続け、自動で元の経路へ戻る", async () => {
  test.setTimeout(5 * 60 * 1000);
  const client = apiClient();
  await ensureAdminLogin(client);
  await loginVpn(client);
  await patchConfig(client, { transparentGatewayEnabled: true, killSwitch: true, killSwitchAnyVpn: true, explicitProxyEnabled: false, dnsRelayEnabled: false, excludedDomains: [] });
  const device = await client.post<{ deviceId: string }>("/v1/connection/chain/devices", { provider: "adguardvpn", hopId: "hop-1" });
  if (!device.ok) throw new Error(`段を準備できない: ${JSON.stringify(device)}`);
  expect((await client.post(`/v1/connection/chain/devices/${device.body.deviceId}/session`, null)).ok, "段のログインに失敗").toBe(true);

  // 送信元が期待の IP になるまで待ち、かかった秒数を返す。
  const waitForEgress = async (ip: string, limitMs: number): Promise<number> => {
    const started = Date.now();
    let last = "";
    while (Date.now() - started < limitMs) {
      const res = await lanFetch(ECHO_URL, ["--max-time", "1"]);
      last = res.ok ? res.body : res.error;
      if (last === ip) return (Date.now() - started) / 1000;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`送信元が ${ip} にならなかった（最後の結果: ${last}）\n${JSON.stringify(await client.get("/v1/connection/log"))}\n${await networkDump()}`);
  };
  try {
    // 出口だけの接続で接続先を決め、手前に段を足して 2 段にする。
    await connectVpn(client);
    const added = await client.post("/v1/connection/chain/hops", { hopId: "hop-1", provider: "adguardvpn", selection: "provider" });
    expect(added.ok, JSON.stringify(added)).toBe(true);
    await waitForEgress(VPN_EGRESS_IP, 30_000);
    // 応答があることを、確認の処理が一度は見てから止める。
    await new Promise((resolve) => setTimeout(resolve, 5_000));

    // 出口のトンネルを残したまま、通る通信だけを捨てる。
    execFileSync("sudo", ["docker", "exec", "-i", "-u", "root", runnerContainer("protonvpn"), "nft", "-f", "-"], {
      input: 'table inet fault {\n chain drop_output { type filter hook output priority -200; oifname "vpn0" drop; }\n chain drop_forward { type filter hook forward priority -200; oifname "vpn0" drop; }\n}\n',
    });
    const failover = await waitForEgress(FIRST_HOP_EGRESS_IP, 30_000);
    const recovery = await waitForEgress(VPN_EGRESS_IP, 90_000);
    console.log(`1 段目から通信できるまで ${failover.toFixed(1)} 秒、元の経路へ戻るまで さらに ${recovery.toFixed(1)} 秒`);
    expect(failover).toBeLessThan(15);

    const log = await client.get<Array<{ action: string; trigger?: string }>>("/v1/connection/log");
    const automatic = log.ok ? log.body.filter(({ trigger }) => trigger === "auto").map(({ action }) => action) : [];
    expect(automatic).toEqual(expect.arrayContaining(["route-drop", "route-failover", "route-reconnect"]));
  } finally {
    await disconnectVpn(client).catch(() => undefined);
  }
});
