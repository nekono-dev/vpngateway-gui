// 責務: 段コンテナの通信サイズの操作（POST /stage/mtu-probe の ping、POST /stage/mtu の MTU 設定）を、実際の HTTP 要求で試験する。
// 外部コマンドは偽の実行関数（FakeMtuContainer）で置き換え、実機の ping・ip は実行しない。

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, request, type ClientRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { handleStageMtu, handleStageMtuProbe } from "./stage-mtu.js";
import { applyStageRules, StageQueueFullError } from "./stage-rules.js";
import { FakeMtuContainer, alwaysPing } from "./stage-mtu.test-helper.js";
import { generatedRules, STAGE_SCENARIOS, type FakeContainerSpec } from "./stage-fake-container.test-helper.js";
import { overrideGroupProbeForTest, runStageCommand, StageCommandUnconfirmedError } from "./stage-shared.js";

const WITH_TUNNEL = STAGE_SCENARIOS[0]!.container; // 単段の出口・トンネル wg0 あり
const WITHOUT_TUNNEL = STAGE_SCENARIOS[1]!.container; // 単段の出口・トンネルなし

let server: Server;
let port: number;
let fake: FakeMtuContainer;
let root = true;

function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<void> {
  server = createServer(handler);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
}

function setup(spec: FakeContainerSpec, isRoot = true): void {
  fake = new FakeMtuContainer(spec);
  root = isRoot;
}

beforeEach(async () => {
  root = true;
  await listen((req, res) => {
    const run = fake.run;
    const isRoot = () => root;
    if (req.method === "POST" && req.url === "/stage/mtu-probe") {
      void handleStageMtuProbe(req, res, run, isRoot);
      return;
    }
    if (req.method === "POST" && req.url === "/stage/mtu") {
      void handleStageMtu(req, res, run, isRoot);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  port = (server.address() as AddressInfo).port;
});

afterEach(() => {
  server.close();
});

function post(path: string, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
      let data = "";
      res.on("data", (chunk: Buffer) => (data += chunk.toString("utf8")));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

// ping の大きさは、MTU の範囲の 28 バイトを除いた値（1252〜1472）。宛先は固定の値。
const PROBE = "/stage/mtu-probe";
const MTU = "/stage/mtu";

describe("POST /stage/mtu-probe（分割禁止の ping）", () => {
  it("検証済みの大きさを、固定の宛先へ分割禁止・1 回で送り、応答があれば passed: true を返す", async () => {
    setup(WITH_TUNNEL);
    const result = await post(PROBE, JSON.stringify({ payload: 1472 }));
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body)).toEqual({ passed: true });
    expect(fake.commands).toEqual(["ping -4 -M do -c 1 -W 1 -s 1472 1.1.1.1"]);
  });

  it("応答がなければ（終了コード 1）passed: false を返す", async () => {
    setup(WITH_TUNNEL);
    fake.pingOutcome = alwaysPing("fail");
    const result = await post(PROBE, JSON.stringify({ payload: 1400 }));
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body)).toEqual({ passed: false });
  });

  it("期限切れも passed: false として返す（通らなかったものとして扱う）", async () => {
    setup(WITH_TUNNEL);
    fake.pingOutcome = alwaysPing("timeout");
    const result = await post(PROBE, JSON.stringify({ payload: 1300 }));
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body)).toEqual({ passed: false });
  });

  it("ping が起動できない失敗は 500 で、詳細を応答に出さない", async () => {
    setup(WITH_TUNNEL);
    fake.pingOutcome = alwaysPing("error");
    const result = await post(PROBE, JSON.stringify({ payload: 1300 }));
    expect(result.status).toBe(500);
    expect(JSON.parse(result.body)).toEqual({ error: "probe_failed" });
    expect(result.body).not.toContain("ENOENT");
  });

  it("非 root では sudo -n を経由して ping を起動する", async () => {
    setup(WITH_TUNNEL, false);
    await post(PROBE, JSON.stringify({ payload: 1300 }));
    expect(fake.sudoCalls).toBe(1);
    expect(fake.commands).toHaveLength(1);
  });

  it.each([
    ["範囲の下", { payload: 1251 }],
    ["範囲の上", { payload: 1473 }],
    ["負の数", { payload: -1 }],
    ["文字列の注入", { payload: "1300; reboot" }],
    ["配列", { payload: [1300] }],
    ["宛先の差し替え", { payload: 1300, target: "203.0.113.1" }],
    ["項目なし", {}],
  ])("%s は 400 で、ping を起動しない", async (_name, body) => {
    setup(WITH_TUNNEL);
    const result = await post(PROBE, JSON.stringify(body));
    expect(result.status).toBe(400);
    expect(fake.commands).toEqual([]);
  });

  it("不正な JSON は 400 で、ping を起動しない", async () => {
    setup(WITH_TUNNEL);
    const result = await post(PROBE, "{not json");
    expect(result.status).toBe(400);
    expect(fake.commands).toEqual([]);
  });

  it("本文が 4 KiB を超えたら 413 で、読み切らずに拒否し、ping を起動しない", async () => {
    setup(WITH_TUNNEL);
    const padding = " ".repeat(5000);
    const result = await post(PROBE, `{"payload":1300${padding}}`);
    expect(result.status).toBe(413);
    expect(fake.commands).toEqual([]);
  });

  it("未確認のプロセスグループが残っている間は、ping を起動せず 409 で拒否する", async () => {
    setup(WITH_TUNNEL);
    // 期限切れのコマンドが終了を確認できなかった状態を作る（終了の確認を偽にし、SIGKILL で実体は止める）。
    const restore = overrideGroupProbeForTest(() => true);
    try {
      await expect(runStageCommand("sh", ["-c", "trap '' TERM; sleep 30"], 100, { graceMs: 100 })).rejects.toBeInstanceOf(StageCommandUnconfirmedError);
      const result = await post(PROBE, JSON.stringify({ payload: 1300 }));
      expect(result.status).toBe(409);
      expect(JSON.parse(result.body)).toEqual({ error: "stage_command_unconfirmed" });
      expect(fake.commands).toEqual([]);
    } finally {
      restore();
    }
  });
});

describe("POST /stage/mtu（トンネルの MTU の設定）", () => {
  it("トンネルの MTU を設定する（検出したトンネル 1 つだけが対象）", async () => {
    setup(WITH_TUNNEL);
    const result = await post(MTU, JSON.stringify({ mtu: 1400 }));
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body)).toEqual({ ok: true });
    expect(fake.commands).toEqual(["ip link set dev wg0 mtu 1400"]);
  });

  it("非 root では sudo -n を経由して設定する（トンネルの検出の nft 読み取りと設定の 2 回）", async () => {
    setup(WITH_TUNNEL, false);
    const result = await post(MTU, JSON.stringify({ mtu: 1280 }));
    expect(result.status).toBe(200);
    expect(fake.sudoCalls).toBe(2);
    expect(fake.commands).toEqual(["ip link set dev wg0 mtu 1280"]);
  });

  it("トンネルがなければ 422 で、何も設定しない", async () => {
    setup(WITHOUT_TUNNEL);
    const result = await post(MTU, JSON.stringify({ mtu: 1400 }));
    expect(result.status).toBe(422);
    expect(JSON.parse(result.body)).toEqual({ error: "no_tunnel" });
    expect(fake.commands).toEqual([]);
  });

  it("eth0・eth1 はトンネルとして扱わず、MTU を変えない（種類が tun でも網の名前なら対象外）", async () => {
    setup({
      links: [
        { name: "eth0", kind: "tun" },
        { name: "eth1", kind: "wireguard" },
      ],
      addresses: { eth0: { address: "10.212.0.5", prefixLength: 16 } },
      route: { via: "10.212.0.1", dev: "eth0" },
    });
    const result = await post(MTU, JSON.stringify({ mtu: 1400 }));
    expect(result.status).toBe(422);
    expect(fake.commands).toEqual([]);
  });

  it("トンネルが 2 つ以上ある（曖昧）なら 422 で、何も設定しない", async () => {
    setup({
      links: [
        { name: "eth0" },
        { name: "wg0", kind: "wireguard" },
        { name: "wg1", kind: "wireguard" },
      ],
      addresses: { eth0: { address: "10.212.0.5", prefixLength: 16 } },
      route: { via: "10.212.0.1", dev: "eth0" },
    });
    const result = await post(MTU, JSON.stringify({ mtu: 1400 }));
    expect(result.status).toBe(422);
    expect(fake.commands).toEqual([]);
  });

  it("設定に失敗したら 500 を返す", async () => {
    setup(WITH_TUNNEL);
    fake.mtuFails = true;
    const result = await post(MTU, JSON.stringify({ mtu: 1400 }));
    expect(result.status).toBe(500);
    expect(JSON.parse(result.body)).toEqual({ error: "mtu_failed" });
  });

  it.each([
    ["範囲の下", { mtu: 1279 }],
    ["範囲の上", { mtu: 1501 }],
    ["小数", { mtu: 1400.5 }],
    ["文字列", { mtu: "1400" }],
    ["配列", { mtu: [1400] }],
    ["余分な項目（インターフェースの指定）", { mtu: 1400, ifname: "eth0" }],
    ["項目なし", {}],
  ])("%s は 400 で、何も設定しない", async (_name, body) => {
    setup(WITH_TUNNEL);
    const result = await post(MTU, JSON.stringify(body));
    expect(result.status).toBe(400);
    expect(fake.commands).toEqual([]);
  });

  it("本文が 4 KiB を超えたら 413 で、何も設定しない", async () => {
    setup(WITH_TUNNEL);
    const result = await post(MTU, `{"mtu":1400${" ".repeat(5000)}}`);
    expect(result.status).toBe(413);
    expect(fake.commands).toEqual([]);
  });

  it("未確認のプロセスグループが残っている間は、設定せず 409 で拒否する", async () => {
    setup(WITH_TUNNEL);
    const restore = overrideGroupProbeForTest(() => true);
    try {
      await expect(runStageCommand("sh", ["-c", "trap '' TERM; sleep 30"], 100, { graceMs: 100 })).rejects.toBeInstanceOf(StageCommandUnconfirmedError);
      const result = await post(MTU, JSON.stringify({ mtu: 1400 }));
      expect(result.status).toBe(409);
      expect(fake.commands).toEqual([]);
    } finally {
      restore();
    }
  });
});

// 条件が成り立つまで待つ（試験の同期用）。
async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// 応答を待たずに要求を送る（待機中の切断を再現するため）。
function startPost(path: string, body: string): ClientRequest {
  const req = request({ host: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
    res.resume();
  });
  req.on("error", () => undefined);
  req.end(body);
  return req;
}

describe("通信サイズの操作の同時実行と待ち行列の上限", () => {
  it("ping が実行中は、2 つ目の測定を 429 で拒否する（同時の ping は 1 件）", async () => {
    setup(WITH_TUNNEL);
    fake.delayMs = 300;
    const first = post(PROBE, JSON.stringify({ payload: 1300 }));
    await waitFor(() => fake.commands.length === 1);
    const second = await post(PROBE, JSON.stringify({ payload: 1300 }));
    expect(second.status).toBe(429);
    expect((await first).status).toBe(200);
    expect(fake.commands).toHaveLength(1);
  });

  it("MTU 設定の待ち行列は待機 4 件まで。5 件目は 429 で、待機中の 4 件は順に実行される", async () => {
    setup(WITH_TUNNEL);
    fake.delayMs = 400;
    const running = post(MTU, JSON.stringify({ mtu: 1400 }));
    await waitFor(() => fake.commands.length === 1);
    const waiters = [1281, 1282, 1283, 1284].map((mtu) => post(MTU, JSON.stringify({ mtu })));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const overflow = await post(MTU, JSON.stringify({ mtu: 1290 }));
    expect(overflow.status).toBe(429);
    const results = await Promise.all([running, ...waiters]);
    expect(results.map((result) => result.status)).toEqual([200, 200, 200, 200, 200]);
    expect(fake.commands).toHaveLength(5);
  });

  it("待機中に切断された MTU 要求は、ロックを得た後も設定しない", async () => {
    setup(WITH_TUNNEL);
    fake.delayMs = 300;
    const running = post(MTU, JSON.stringify({ mtu: 1400 }));
    await waitFor(() => fake.commands.length === 1);
    const waiter = startPost(MTU, JSON.stringify({ mtu: 1300 }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    waiter.destroy();
    expect((await running).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(fake.commands).toEqual(["ip link set dev wg0 mtu 1400"]);
  });

  it("規則適用は、MTU の待ちが上限の内側なら遅れて実行され、上限に達したら待たずに拒否される", async () => {
    setup(WITH_TUNNEL);
    fake.delayMs = 400;
    const running = post(MTU, JSON.stringify({ mtu: 1400 }));
    await waitFor(() => fake.commands.length === 1);
    const waiters = [1281, 1282, 1283].map((mtu) => post(MTU, JSON.stringify({ mtu })));
    await new Promise((resolve) => setTimeout(resolve, 100));
    // 待機が 3 件のとき、規則適用は 4 件目として入り、待ちの後に実行される（上限の内側）。
    await applyStageRules(generatedRules(STAGE_SCENARIOS[0]!), fake.run);
    expect(fake.base.table()).toBe(generatedRules(STAGE_SCENARIOS[0]!).nftScript);
    await Promise.all([running, ...waiters]);

    // 待機が 4 件のとき、規則適用は待たずに StageQueueFullError で拒否される。
    setup(WITH_TUNNEL);
    fake.delayMs = 400;
    const running2 = post(MTU, JSON.stringify({ mtu: 1400 }));
    await waitFor(() => fake.commands.length === 1);
    const waiters2 = [1281, 1282, 1283, 1284].map((mtu) => post(MTU, JSON.stringify({ mtu })));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const started = Date.now();
    await expect(applyStageRules(generatedRules(STAGE_SCENARIOS[0]!), fake.run)).rejects.toBeInstanceOf(StageQueueFullError);
    expect(Date.now() - started).toBeLessThan(200);
    await Promise.all([running2, ...waiters2]);
  });
});
