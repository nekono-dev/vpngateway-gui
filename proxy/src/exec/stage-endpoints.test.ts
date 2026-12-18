// 責務: 段コンテナの状態の取得（GET /stage/status）の解析と、読み取りだけを行うことを試験する。
// コマンドの出力は偽段コンテナが JSON で返す（実機の ip・nft は実行しない）。

import { describe, expect, it, vi } from "vitest";
import type { ServerResponse } from "node:http";
import { handleStageStatus, parseAddressList, parseDefaultRouteList, parseLinkList, readStageStatus, tunnelNames } from "./stage-endpoints.js";
import { applyStageRules } from "./stage-rules.js";
import { FakeStageContainer, generatedRules, STAGE_SCENARIOS } from "./stage-fake-container.test-helper.js";

const json = (value: unknown): string => JSON.stringify(value);

describe("parseLinkList（ip -j -d link show の解析）", () => {
  it("名前と種類を取り出し、名前の形式が不正なものは除く", () => {
    const output = json([
      { ifname: "lo", linkinfo: undefined },
      { ifname: "eth0" },
      { ifname: "wg0", linkinfo: { info_kind: "wireguard" } },
      { ifname: "-bad", linkinfo: { info_kind: "tun" } },
      { ifname: "x y" },
    ]);
    expect(parseLinkList(output)).toEqual([
      { name: "lo", kind: null, up: false },
      { name: "eth0", kind: null, up: false },
      { name: "wg0", kind: "wireguard", up: false },
    ]);
  });

  it("配列でない出力は例外にする", () => {
    expect(() => parseLinkList(json({ ifname: "eth0" }))).toThrow();
    expect(() => parseLinkList("not json")).toThrow();
  });
});

describe("tunnelNames（トンネルの検出は種類で判定する）", () => {
  it("種類が tun・wireguard のリンクだけをトンネルとする（通常のリンクは含めない）", () => {
    expect(
      tunnelNames([
        { name: "eth0", kind: null },
        { name: "eth1", kind: null },
        { name: "veth9", kind: null },
        { name: "wg0", kind: "wireguard" },
        { name: "tun1", kind: "tun" },
        { name: "br0", kind: "bridge" },
      ]),
    ).toEqual(["wg0", "tun1"]);
  });

  it("網の名前と同じ名前のリンクは、種類が合ってもトンネルとしない", () => {
    expect(tunnelNames([{ name: "eth0", kind: "tun" }])).toEqual([]);
  });

  it("上がっていない（UP でない）トンネルは、段の状態のトンネルに数えない（落ちたトンネルを接続中と見ないため）", () => {
    expect(tunnelNames([{ name: "tun0", kind: "tun", up: false }])).toEqual([]);
    expect(tunnelNames([{ name: "tun0", kind: "tun", up: true }])).toEqual(["tun0"]);
  });

  it("解析は flags に UP があるかを up として読む", () => {
    const output = json([
      { ifname: "tun0", flags: ["POINTOPOINT", "MULTICAST", "NOARP", "UP", "LOWER_UP"], linkinfo: { info_kind: "tun" } },
      { ifname: "tun1", flags: ["POINTOPOINT", "NOARP"], linkinfo: { info_kind: "tun" } },
    ]);
    expect(parseLinkList(output)).toEqual([
      { name: "tun0", kind: "tun", up: true },
      { name: "tun1", kind: "tun", up: false },
    ]);
  });
});

describe("parseAddressList（ip -j -4 addr show の解析）", () => {
  it("名前ごとの最初の IPv4 アドレスと網の大きさを取り出す", () => {
    const output = json([
      { ifname: "eth0", addr_info: [{ family: "inet", local: "10.212.0.5", prefixlen: 16 }] },
      { ifname: "eth1", addr_info: [{ family: "inet6", local: "fe80::1", prefixlen: 64 }, { family: "inet", local: "10.213.0.2", prefixlen: 28 }] },
    ]);
    const map = parseAddressList(output);
    expect(map.get("eth0")).toEqual({ address: "10.212.0.5", prefixLength: 16 });
    expect(map.get("eth1")).toEqual({ address: "10.213.0.2", prefixLength: 28 });
  });

  it("形式の不正なアドレス・網の大きさは採らない", () => {
    const output = json([
      { ifname: "eth0", addr_info: [{ family: "inet", local: "010.212.0.5", prefixlen: 16 }] },
      { ifname: "eth1", addr_info: [{ family: "inet", local: "10.213.0.2", prefixlen: 33 }] },
    ]);
    const map = parseAddressList(output);
    expect(map.has("eth0")).toBe(false);
    expect(map.has("eth1")).toBe(false);
  });
});

describe("parseDefaultRouteList（ip -j -4 route show default の解析）", () => {
  it("経由先と出るインターフェースを取り出す", () => {
    expect(parseDefaultRouteList(json([{ dst: "default", gateway: "10.212.0.1", dev: "eth0" }]))).toEqual({ via: "10.212.0.1", dev: "eth0" });
  });

  it("経由先のない既定の経路（直結）も取り出す。既定の経路が無ければ null", () => {
    expect(parseDefaultRouteList(json([{ dst: "default", dev: "wg0" }]))).toEqual({ via: null, dev: "wg0" });
    expect(parseDefaultRouteList(json([{ dst: "10.212.0.0/16", dev: "eth0" }]))).toBeNull();
  });

  it("形式の不正な経由先・インターフェース名の経路は採らない", () => {
    expect(parseDefaultRouteList(json([{ dst: "default", gateway: "10.212.0.1; id", dev: "eth0" }]))).toBeNull();
    expect(parseDefaultRouteList(json([{ dst: "default", dev: "-eth0" }]))).toBeNull();
  });
});

describe("readStageStatus（読み取りだけで状態を組み立てる）", () => {
  it.each(STAGE_SCENARIOS.map((scenario) => [scenario.name, scenario] as const))("%s の段の状態を返す（トンネルの有無を種類で判定）", async (_name, scenario) => {
    const fake = new FakeStageContainer(scenario.container);
    const status = await readStageStatus(fake.run, () => true);
    const expectedTunnel = scenario.input.tunnelIface;
    expect(status.eth0Address).toBe(scenario.container.addresses.eth0!.address);
    expect(status.eth1Address).toBe(scenario.container.addresses.eth1?.address ?? null);
    expect(status.tunnelIface).toBe(expectedTunnel);
    expect(status.rulesPresent).toBe(false);
  });

  it("通常のリンク（種類なし）をトンネルとして返さない", async () => {
    const fake = new FakeStageContainer({
      links: [{ name: "eth0" }, { name: "veth9" }],
      addresses: { eth0: { address: "10.212.0.5", prefixLength: 16 } },
      route: { via: "10.212.0.1", dev: "eth0" },
    });
    expect((await readStageStatus(fake.run, () => true)).tunnelIface).toBeNull();
  });

  it("トンネルの候補が 2 つ以上なら null（曖昧なときは閉じる側に倒す）", async () => {
    const fake = new FakeStageContainer({
      links: [{ name: "eth0" }, { name: "wg0", kind: "wireguard" }, { name: "tun0", kind: "tun" }],
      addresses: { eth0: { address: "10.212.0.5", prefixLength: 16 } },
      route: null,
    });
    expect((await readStageStatus(fake.run, () => true)).tunnelIface).toBeNull();
  });

  it("規則の表が適用された後は rulesPresent が true になる", async () => {
    const scenario = STAGE_SCENARIOS[6]!;
    const fake = new FakeStageContainer(scenario.container);
    expect((await readStageStatus(fake.run, () => true)).rulesPresent).toBe(false);
    await applyStageRules(generatedRules(scenario), fake.run, () => true);
    expect((await readStageStatus(fake.run, () => true)).rulesPresent).toBe(true);
  });

  it("非 root では nft を sudo -n で読む", async () => {
    const scenario = STAGE_SCENARIOS[0]!;
    const fake = new FakeStageContainer(scenario.container);
    const run = vi.fn(fake.run);
    await readStageStatus(run, () => false);
    expect(run.mock.calls.some(([binary, args]) => binary === "sudo" && args.join(" ") === "-n nft list table inet vpngw_stage")).toBe(true);
  });

  it("読み取りの間に、経路も表も変えない", async () => {
    const scenario = STAGE_SCENARIOS[4]!;
    const fake = new FakeStageContainer(scenario.container);
    await readStageStatus(fake.run, () => true);
    expect(fake.events).toEqual([]);
    expect(fake.route()).toEqual(scenario.container.route);
  });

  it("表の有無を確かめられない失敗（権限など）は例外にする", async () => {
    const fake = new FakeStageContainer(STAGE_SCENARIOS[0]!.container);
    fake.fail = (operation) => operation === "nft-list";
    await expect(readStageStatus(fake.run, () => true)).rejects.toThrow("injected list failure");
  });
});

describe("handleStageStatus（GET /stage/status の応答）", () => {
  function mockResponse(): { res: ServerResponse; written: () => { status: number; body: unknown } } {
    let status = 0;
    let payload = "";
    const res = {
      writeHead: vi.fn((code: number) => {
        status = code;
        return res;
      }),
      end: vi.fn((body: string) => {
        payload = body;
      }),
    } as unknown as ServerResponse;
    return { res, written: () => ({ status, body: JSON.parse(payload) }) };
  }

  it("状態を JSON で 200 応答する", async () => {
    const { res, written } = mockResponse();
    const scenario = STAGE_SCENARIOS[6]!;
    await handleStageStatus(res, new FakeStageContainer(scenario.container).run, () => true);
    expect(written().status).toBe(200);
    expect(written().body).toMatchObject({ eth0Address: "10.213.0.19", tunnelIface: "wg0", rulesPresent: false });
  });

  it("読み取りが失敗したら 500 を返し、詳細は出さない", async () => {
    const { res, written } = mockResponse();
    const run = async () => {
      throw new Error("sensitive path /var/run/secret failed");
    };
    await handleStageStatus(res, run, () => true);
    expect(written()).toEqual({ status: 500, body: { error: "stage_status_failed" } });
  });
});
