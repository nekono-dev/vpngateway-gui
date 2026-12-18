// 責務: 段コンテナへの要求（GET /stage/status・POST /stage-rules）を行う proxy 側のクライアントの試験。
// 段コンテナの応答は偽の転送（UDS の先）で返し、応答の形の検査・再試行（429）・失敗の区別を確かめる。

import { describe, expect, it } from "vitest";
import { createStageClient, type StageTransport } from "./stage-client.js";
import type { StageRules } from "./chain-rules.js";

const DEV = "0123456789a";
const PROVIDER = "vendora";
const RULES: StageRules = { kind: "first-relay", routeCommands: [], nftScript: "add table inet vpngw_stage\n" };

const STATUS = {
  eth0Address: "10.212.0.5",
  eth1Address: "10.213.0.2",
  tunnelIface: "wg0",
  defaultRoute: { via: "10.212.0.1", dev: "eth0" },
  rulesPresent: true,
};

// 応答を順に返す偽の転送。送られた要求（ソケットのパス・メソッド・本文・期限）を記録する。
function scriptedTransport(responses: Array<{ status: number; body: string } | Error>) {
  const calls: Array<{ socketPath: string; method: string; path: string; body: string | undefined; timeoutMs: number }> = [];
  const transport: StageTransport = async (socketPath, method, path, body, timeoutMs) => {
    calls.push({ socketPath, method, path, body, timeoutMs });
    const next = responses.shift();
    if (next === undefined) throw new Error("no scripted response");
    if (next instanceof Error) throw next;
    return next;
  };
  return { transport, calls };
}

describe("StageClient.readStatus", () => {
  it("段のソケット（runner-<提供元>-<deviceId>.sock）へ GET /stage/status を送り、形の正しい応答を返す", async () => {
    const { transport, calls } = scriptedTransport([{ status: 200, body: JSON.stringify(STATUS) }]);
    const client = createStageClient({ socketDir: "/sockets", transport });

    const result = await client.readStatus({ provider: PROVIDER, deviceId: DEV });

    expect(result).toEqual({ ok: true, status: STATUS });
    expect(calls[0]).toMatchObject({ socketPath: `/sockets/runner-${PROVIDER}-${DEV}.sock`, method: "GET", path: "/stage/status" });
  });

  it("応答の形が違う（欠け・型違い・不正なアドレス）なら、失敗として返す", async () => {
    const bodies = [
      "not json",
      JSON.stringify({ ...STATUS, eth0Address: 5 }),
      JSON.stringify({ ...STATUS, eth1Address: "10.213.0.300" }),
      JSON.stringify({ ...STATUS, tunnelIface: "eth0" }),
      JSON.stringify({ ...STATUS, rulesPresent: "yes" }),
      JSON.stringify({ eth0Address: "10.212.0.5" }),
      "[]",
    ];
    for (const body of bodies) {
      const { transport } = scriptedTransport([{ status: 200, body }]);
      const client = createStageClient({ socketDir: "/sockets", transport });
      expect(await client.readStatus({ provider: PROVIDER, deviceId: DEV })).toEqual({ ok: false });
    }
  });

  it("応答の本文が正しくても、状態コードが 200 でなければ失敗として返す", async () => {
    const { transport } = scriptedTransport([{ status: 500, body: JSON.stringify(STATUS) }]);
    const client = createStageClient({ socketDir: "/sockets", transport });

    expect(await client.readStatus({ provider: PROVIDER, deviceId: DEV })).toEqual({ ok: false });
  });

  it("接続できない・応答の状態が 200 でなければ、失敗として返す", async () => {
    const unreachable = createStageClient({ socketDir: "/sockets", transport: scriptedTransport([new Error("ENOENT")]).transport });
    expect(await unreachable.readStatus({ provider: PROVIDER, deviceId: DEV })).toEqual({ ok: false });
    const failed = createStageClient({ socketDir: "/sockets", transport: scriptedTransport([{ status: 500, body: "{}" }]).transport });
    expect(await failed.readStatus({ provider: PROVIDER, deviceId: DEV })).toEqual({ ok: false });
  });
});

describe("StageClient.applyRules", () => {
  it("200 なら適用済み。POST /stage-rules に規則の本文を送る", async () => {
    const { transport, calls } = scriptedTransport([{ status: 200, body: '{"ok":true}' }]);
    const client = createStageClient({ socketDir: "/sockets", transport, retryDelayMs: 0 });

    expect(await client.applyRules({ provider: PROVIDER, deviceId: DEV }, RULES)).toEqual({ ok: true });
    expect(calls[0]).toMatchObject({ method: "POST", path: "/stage-rules" });
    expect(JSON.parse(calls[0]!.body!)).toEqual(RULES);
    // 段の適用は最悪 14 秒（期限 10 秒＋確認の猶予）かかるため、要求の期限はそれより長くする。
    expect(calls[0]!.timeoutMs).toBeGreaterThanOrEqual(15_000);
  });

  it("500 で blocked が真なら、遮断を確認できた失敗として返す", async () => {
    const { transport } = scriptedTransport([{ status: 500, body: '{"error":"stage_rules_failed","blocked":true}' }]);
    const client = createStageClient({ socketDir: "/sockets", transport, retryDelayMs: 0 });

    expect(await client.applyRules({ provider: PROVIDER, deviceId: DEV }, RULES)).toEqual({ ok: false, blocked: true, httpStatus: 500 });
  });

  it("409・422 は遮断を確認できない失敗として返し、再試行しない", async () => {
    for (const status of [409, 422]) {
      const { transport, calls } = scriptedTransport([{ status, body: "{}" }]);
      const client = createStageClient({ socketDir: "/sockets", transport, retryDelayMs: 0 });
      expect(await client.applyRules({ provider: PROVIDER, deviceId: DEV }, RULES)).toEqual({ ok: false, blocked: false, httpStatus: status });
      expect(calls).toHaveLength(1);
    }
  });

  it("429（段が混んでいる）は少し待って再試行し、成功すれば成功として返す", async () => {
    const { transport, calls } = scriptedTransport([
      { status: 429, body: '{"error":"stage_busy"}' },
      { status: 429, body: '{"error":"stage_busy"}' },
      { status: 200, body: '{"ok":true}' },
    ]);
    const client = createStageClient({ socketDir: "/sockets", transport, retryDelayMs: 0 });

    expect(await client.applyRules({ provider: PROVIDER, deviceId: DEV }, RULES)).toEqual({ ok: true });
    expect(calls).toHaveLength(3);
  });

  it("429 が続けば、再試行の上限で打ち切り、失敗として返す", async () => {
    const busy = Array.from({ length: 10 }, () => ({ status: 429, body: '{"error":"stage_busy"}' }));
    const { transport, calls } = scriptedTransport(busy);
    const client = createStageClient({ socketDir: "/sockets", transport, retryDelayMs: 0 });

    expect(await client.applyRules({ provider: PROVIDER, deviceId: DEV }, RULES)).toEqual({ ok: false, blocked: false, httpStatus: 429 });
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.length).toBeLessThanOrEqual(5);
  });

  it("通信が途中で切れた（応答が無い）場合は、遮断を確認できない失敗として返す", async () => {
    const { transport } = scriptedTransport([new Error("socket hang up")]);
    const client = createStageClient({ socketDir: "/sockets", transport, retryDelayMs: 0 });

    expect(await client.applyRules({ provider: PROVIDER, deviceId: DEV }, RULES)).toEqual({ ok: false, blocked: false, httpStatus: undefined });
  });
});

describe("StageClient の期限（要求全体の残り時間）", () => {
  it("渡された残り時間を、状態の取得と適用の期限として使う", async () => {
    const { transport, calls } = scriptedTransport([
      { status: 200, body: JSON.stringify(STATUS) },
      { status: 200, body: '{"ok":true}' },
    ]);
    const client = createStageClient({ socketDir: "/sockets", transport, retryDelayMs: 0 });

    await client.readStatus({ provider: PROVIDER, deviceId: DEV }, { ms: () => 1234 });
    await client.applyRules({ provider: PROVIDER, deviceId: DEV }, RULES, { ms: () => 777 });

    expect(calls.map((call) => call.timeoutMs)).toEqual([1234, 777]);
  });

  it("残り時間が尽きていれば（予算が例外を投げれば）、要求を送らずに例外を伝える", async () => {
    const { transport, calls } = scriptedTransport([{ status: 200, body: '{"ok":true}' }]);
    const client = createStageClient({ socketDir: "/sockets", transport, retryDelayMs: 0 });
    const exhausted = {
      ms: (): number => {
        throw new Error("deadline exceeded");
      },
    };

    await expect(client.applyRules({ provider: PROVIDER, deviceId: DEV }, RULES, exhausted)).rejects.toThrow("deadline exceeded");
    expect(calls).toHaveLength(0);
  });
});

describe("StageClient.probeMtu（分割禁止の ping の大きさ）", () => {
  it("POST /stage/mtu-probe に {payload} を送り、応答の passed を返す", async () => {
    const { transport, calls } = scriptedTransport([{ status: 200, body: '{"passed":true}' }]);
    const client = createStageClient({ socketDir: "/sockets", transport });

    expect(await client.probeMtu({ provider: PROVIDER, deviceId: DEV }, 1300)).toEqual({ ok: true, passed: true });
    expect(calls[0]).toMatchObject({ socketPath: `/sockets/runner-${PROVIDER}-${DEV}.sock`, method: "POST", path: "/stage/mtu-probe", body: '{"payload":1300}' });
  });

  it("通らなかった（passed が偽）は、ok のまま passed: false として返す", async () => {
    const { transport } = scriptedTransport([{ status: 200, body: '{"passed":false}' }]);
    const client = createStageClient({ socketDir: "/sockets", transport });

    expect(await client.probeMtu({ provider: PROVIDER, deviceId: DEV }, 1300)).toEqual({ ok: true, passed: false });
  });

  it("応答の形が違う・状態コードが 200 でない・通信が失敗したら、失敗として返す", async () => {
    const bodies = ["not json", '{"passed":"yes"}', "[]", "{}"];
    for (const body of bodies) {
      const { transport } = scriptedTransport([{ status: 200, body }]);
      expect(await createStageClient({ socketDir: "/sockets", transport }).probeMtu({ provider: PROVIDER, deviceId: DEV }, 1300)).toEqual({ ok: false });
    }
    const failed = createStageClient({ socketDir: "/sockets", transport: scriptedTransport([{ status: 500, body: "{}" }]).transport });
    expect(await failed.probeMtu({ provider: PROVIDER, deviceId: DEV }, 1300)).toEqual({ ok: false });
    const unreachable = createStageClient({ socketDir: "/sockets", transport: scriptedTransport([new Error("ENOENT")]).transport });
    expect(await unreachable.probeMtu({ provider: PROVIDER, deviceId: DEV }, 1300)).toEqual({ ok: false });
  });
});

describe("StageClient.setMtu（トンネルの MTU の設定）", () => {
  it("POST /stage/mtu に {mtu} を送り、200 なら成功として返す", async () => {
    const { transport, calls } = scriptedTransport([{ status: 200, body: '{"ok":true}' }]);
    const client = createStageClient({ socketDir: "/sockets", transport });

    expect(await client.setMtu({ provider: PROVIDER, deviceId: DEV }, 1500)).toEqual({ ok: true });
    expect(calls[0]).toMatchObject({ method: "POST", path: "/stage/mtu", body: '{"mtu":1500}' });
  });

  it("422（トンネルがない）や通信の失敗は、失敗として返す", async () => {
    const noTunnel = createStageClient({ socketDir: "/sockets", transport: scriptedTransport([{ status: 422, body: "{}" }]).transport });
    expect(await noTunnel.setMtu({ provider: PROVIDER, deviceId: DEV }, 1500)).toEqual({ ok: false });
    const unreachable = createStageClient({ socketDir: "/sockets", transport: scriptedTransport([new Error("ENOENT")]).transport });
    expect(await unreachable.setMtu({ provider: PROVIDER, deviceId: DEV }, 1500)).toEqual({ ok: false });
  });
});
