// 責務: `/runners/<ベンダーID>[/<段ID>]/*`の判定（matchRunnerPath）と、対応するランナーのUDSへの転送（forwardToRunner）の単体テスト。
// 転送先はテスト用の一時UDSサーバで模擬する。段の試験では、転送先に本番のランナー振り分け（createRunnerHandler）を使い、外部コマンドだけを偽段コンテナで置き換える。

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer as createHttpServer, request, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { forwardToRunner, matchRunnerPath } from "./runner-forward.js";
import { createRunnerHandler } from "../runner-router.js";
import { FakeStageContainer, generatedRules, isAllowScript, STAGE_SCENARIOS } from "../exec/stage-fake-container.test-helper.js";
import { overrideGroupProbeForTest } from "../exec/stage-shared.js";

describe("matchRunnerPath", () => {
  it("/runners/<ベンダーID>/<サブパス>に一致すれば取り出す", () => {
    expect(matchRunnerPath("/runners/adguardvpn/exec")).toEqual({ vendorId: "adguardvpn", runnerPath: "/exec" });
    expect(matchRunnerPath("/runners/mockproton/health")).toEqual({ vendorId: "mockproton", runnerPath: "/health" });
  });

  it("段の識別子つきパスではベンダー・slot・ランナー側パスを取り出す", () => {
    expect(matchRunnerPath("/runners/provider-a/slot-2/exec?mode=check")).toEqual({
      vendorId: "provider-a",
      slot: "slot-2",
      runnerPath: "/exec?mode=check",
    });
  });

  it("サブパスが無い・形式が異なる場合はundefined", () => {
    expect(matchRunnerPath("/runners/adguardvpn")).toBeUndefined();
    expect(matchRunnerPath("/net/status")).toBeUndefined();
    expect(matchRunnerPath(undefined)).toBeUndefined();
  });
});

describe("forwardToRunner", () => {
  const dir = mkdtempSync(join(tmpdir(), "vpngwgui-runner-forward-"));
  const socketPath = join(dir, "runner-testvendor.sock");
  const slotSocketPath = join(dir, "runner-testvendor-slot-a.sock");
  process.env.CTL_SOCKET_DIR = dir;

  let runnerServer: Server;
  let slotServer: Server;
  let receivedStageRules = "";

  beforeAll(async () => {
    const respond = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    };
    runnerServer = createHttpServer(respond);
    await new Promise<void>((resolve) => runnerServer.listen(socketPath, resolve));
    slotServer = createHttpServer((req, res) => {
      if (req.method === "POST" && req.url === "/stage-rules") {
        req.setEncoding("utf8");
        req.on("data", (chunk) => { receivedStageRules += chunk; });
        req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true })); });
        return;
      }
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ slot: "slot-a" }));
        return;
      }
      respond(req, res);
    });
    await new Promise<void>((resolve) => slotServer.listen(slotSocketPath, resolve));
  });

  afterAll(() => {
    runnerServer.close();
    slotServer.close();
  });

  /** 転送用のダミーフロントサーバ（forwardToRunnerをそのまま呼ぶ）へGETし、ステータス・本文を返す。 */
  function requestViaFrontend(): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const frontend = createHttpServer((req, res) => forwardToRunner("testvendor", "/health", req, res));
      frontend.listen(0, "127.0.0.1", () => {
        const port = (frontend.address() as AddressInfo).port;
        const req = request({ host: "127.0.0.1", port, path: "/anything", method: "GET" }, (res) => {
          let data = "";
          res.on("data", (chunk: Buffer) => (data += chunk.toString("utf8")));
          res.on("end", () => {
            frontend.close();
            resolve({ status: res.statusCode ?? 0, body: data });
          });
        });
        req.on("error", (error) => {
          frontend.close();
          reject(error);
        });
        req.end();
      });
    });
  }

  it("対応するランナーのUDSへ転送し、応答をそのまま中継する", async () => {
    const { status, body } = await requestViaFrontend();
    expect(status).toBe(200);
    expect(JSON.parse(body)).toEqual({ ok: true });
  });

  it("slot 指定時は対応する段ランナーの UDS へ転送する", async () => {
    const frontend = createHttpServer((req, res) => {
      const target = matchRunnerPath(req.url);
      if (target) forwardToRunner(target.vendorId, target.runnerPath, req, res, target.slot);
    });
    await new Promise<void>((resolve) => frontend.listen(0, "127.0.0.1", resolve));
    const port = (frontend.address() as AddressInfo).port;
    const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/runners/testvendor/slot-a/health", method: "GET" }, (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on("error", reject);
      req.end();
    });
    frontend.close();
    expect(result).toEqual({ status: 201, body: JSON.stringify({ slot: "slot-a" }) });
  });

  it("stage-rules は Gateway 経由で slot runner の UDS だけへ転送される", async () => {
    receivedStageRules = "";
    const frontend = createHttpServer((req, res) => {
      const target = matchRunnerPath(req.url);
      if (target) forwardToRunner(target.vendorId, target.runnerPath, req, res, target.slot);
    });
    await new Promise<void>((resolve) => frontend.listen(0, "127.0.0.1", resolve));
    const port = (frontend.address() as AddressInfo).port;
    const body = JSON.stringify({ kind: "exit", routeCommands: [], nftScript: "rules\n" });
    const response = await new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/runners/testvendor/slot-a/stage-rules", method: "POST", headers: { "content-length": Buffer.byteLength(body) } }, (res) => {
        res.resume(); res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", reject); req.end(body);
    });
    frontend.close();
    expect(response).toBe(200);
    expect(receivedStageRules).toBe(body);
  });

  it("対応するソケットが無いベンダーは502を返す", async () => {
    const frontend = createHttpServer((req, res) => forwardToRunner("no-such-vendor", "/health", req, res));
    await new Promise<void>((resolve) => frontend.listen(0, "127.0.0.1", resolve));
    const port = (frontend.address() as AddressInfo).port;
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/anything", method: "GET" }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", reject);
      req.end();
    });
    frontend.close();
    expect(status).toBe(502);
  });
});

describe("段の状態と規則の転送（本番のランナー振り分け＋偽の外部コマンド）", () => {
  // 段のデバイス ID 付きソケット（slot-b）へ、本番の振り分けを載せる。外部コマンドだけを偽段コンテナで置き換える。
  const dir = mkdtempSync(join(tmpdir(), "vpngwgui-stage-forward-"));
  const slotSocketPath = join(dir, "runner-testvendor-slot-b.sock");
  let active: FakeStageContainer = new FakeStageContainer(STAGE_SCENARIOS[0]!.container);
  let slotServer: Server;

  beforeAll(async () => {
    process.env.CTL_SOCKET_DIR = dir;
    slotServer = createHttpServer(createRunnerHandler({ stageRun: (binary, args) => active.run(binary, args), isRoot: () => true }));
    await new Promise<void>((resolve) => slotServer.listen(slotSocketPath, resolve));
  });

  afterAll(() => {
    slotServer.close();
  });

  /** 利用者側の経路（matchRunnerPath と forwardToRunner、デバイス ID 付き）を通して、段のランナーへ要求を送る。 */
  function sendThroughProxy(method: string, path: string, body?: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const frontend = createHttpServer((req, res) => {
        const target = matchRunnerPath(req.url);
        if (target) forwardToRunner(target.vendorId, target.runnerPath, req, res, target.slot);
        else {
          res.writeHead(404);
          res.end();
        }
      });
      frontend.listen(0, "127.0.0.1", () => {
        const port = (frontend.address() as AddressInfo).port;
        const headers = body === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(body) };
        const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
          let data = "";
          res.on("data", (chunk: Buffer) => (data += chunk.toString("utf8")));
          res.on("end", () => {
            frontend.close();
            resolve({ status: res.statusCode ?? 0, body: data });
          });
        });
        req.on("error", (error) => {
          frontend.close();
          reject(error);
        });
        req.end(body);
      });
    });
  }

  const rulesPath = "/runners/testvendor/slot-b/stage-rules";
  const statusPath = "/runners/testvendor/slot-b/stage/status";

  it("matchRunnerPath は段の状態の取得と規則の適用を段のランナー側パスへ振り分ける", () => {
    expect(matchRunnerPath(statusPath)).toEqual({ vendorId: "testvendor", slot: "slot-b", runnerPath: "/stage/status" });
    expect(matchRunnerPath(rulesPath)).toEqual({ vendorId: "testvendor", slot: "slot-b", runnerPath: "/stage-rules" });
  });

  it.each(STAGE_SCENARIOS.map((scenario) => [scenario.name, scenario] as const))("%s: 状態を取得でき、2.6 の生成結果を適用できる", async (_name, scenario) => {
    active = new FakeStageContainer(scenario.container);
    const status = await sendThroughProxy("GET", statusPath);
    expect(status.status).toBe(200);
    expect(JSON.parse(status.body)).toMatchObject({ eth0Address: scenario.container.addresses.eth0!.address, tunnelIface: scenario.input.tunnelIface });

    const request = generatedRules(scenario);
    const applied = await sendThroughProxy("POST", rulesPath, JSON.stringify(request));
    expect(applied.status).toBe(200);
    expect(active.table()).toBe(request.nftScript);
  });

  it("通常のリンク（種類なし）をトンネルとして報告せず、トンネル名の指定も実在しないものとして拒否する", async () => {
    const scenario = STAGE_SCENARIOS[6]!;
    active = new FakeStageContainer({ ...scenario.container, links: [{ name: "eth0" }, { name: "veth9" }] });
    expect(JSON.parse((await sendThroughProxy("GET", statusPath)).body).tunnelIface).toBeNull();
    const body = JSON.stringify(generatedRules({ ...scenario, input: { ...scenario.input, tunnelIface: "veth9" } }));
    const result = await sendThroughProxy("POST", rulesPath, body);
    expect(result.status).toBe(422);
    expect(JSON.parse(result.body)).toEqual({ error: "stage_rules_mismatch", reason: "tunnel_not_found" });
    expect(active.events).toEqual([]);
  });

  it("形の違う POST /stage-rules（表名の改変・旧形式の本体）は 400 で、段の表も経路も変えない", async () => {
    const scenario = STAGE_SCENARIOS[6]!;
    active = new FakeStageContainer(scenario.container);
    const generated = generatedRules(scenario);
    const renamed = JSON.stringify({ ...generated, nftScript: generated.nftScript.replaceAll("vpngw_stage", "vpngw_multihop_x") });
    const legacy = JSON.stringify({ teardownCommands: [], nftRules: "add table inet vpngw_multihop_x\n", ipCommands: [] });
    expect((await sendThroughProxy("POST", rulesPath, renamed)).status).toBe(400);
    expect((await sendThroughProxy("POST", rulesPath, legacy)).status).toBe(400);
    expect(active.events).toEqual([]);
  });

  it("経由先が網の外なら 422 で、何も変えない", async () => {
    const scenario = STAGE_SCENARIOS[4]!;
    active = new FakeStageContainer(scenario.container);
    const body = JSON.stringify(generatedRules({ ...scenario, input: { ...scenario.input, previousStageAddress: "10.99.0.2" } }));
    const result = await sendThroughProxy("POST", rulesPath, body);
    expect(result.status).toBe(422);
    expect(JSON.parse(result.body).reason).toBe("route_via_not_connected");
    expect(active.events).toEqual([]);
  });

  it("適用の途中で失敗したら 500 と blocked: true を返し、既定拒否の表を残す", async () => {
    const scenario = STAGE_SCENARIOS[6]!;
    active = new FakeStageContainer(scenario.container);
    active.fail = (operation, script) => operation === "nft-apply" && isAllowScript(script ?? "");
    const result = await sendThroughProxy("POST", rulesPath, JSON.stringify(generatedRules(scenario)));
    expect(result.status).toBe(500);
    expect(JSON.parse(result.body)).toEqual({ error: "stage_rules_failed", blocked: true });
    expect(isAllowScript(active.table() ?? "")).toBe(false);
    expect(active.table()).not.toBeNull();
  });

  it("遮断の確認まで失敗したら blocked: false を返す", async () => {
    const scenario = STAGE_SCENARIOS[4]!;
    active = new FakeStageContainer(scenario.container);
    let denyCalls = 0;
    active.fail = (operation, script) => operation === "route-replace" || (operation === "nft-apply" && !isAllowScript(script ?? "") && ++denyCalls >= 2);
    const result = await sendThroughProxy("POST", rulesPath, JSON.stringify(generatedRules(scenario)));
    expect(result.status).toBe(500);
    expect(JSON.parse(result.body)).toEqual({ error: "stage_rules_failed", blocked: false });
  });

  it("公開が期限切れで配下の終了を確認できなければ 500（blocked: false）、その後の要求は 409 で拒否され、確認後は処理できる", async () => {
    const scenario = STAGE_SCENARIOS[6]!;
    active = new FakeStageContainer(scenario.container);
    active.hangPublish = { timeoutMs: 500 };
    const body = JSON.stringify(generatedRules(scenario));
    const restore = overrideGroupProbeForTest(() => true);
    try {
      const first = await sendThroughProxy("POST", rulesPath, body);
      expect(first.status).toBe(500);
      expect(JSON.parse(first.body)).toEqual({ error: "stage_rules_failed", blocked: false });
      const second = await sendThroughProxy("POST", rulesPath, body);
      expect(second.status).toBe(409);
      expect(JSON.parse(second.body)).toEqual({ error: "stage_command_unconfirmed" });
    } finally {
      restore();
    }
    active.hangPublish = null;
    const recovered = await sendThroughProxy("POST", rulesPath, body);
    expect(recovered.status).toBe(200);
    expect(active.table()).toBe(generatedRules(scenario).nftScript);
  });

  it("同時に届いた 2 つの規則は、段で直列に適用される", async () => {
    const scenario = STAGE_SCENARIOS[6]!;
    active = new FakeStageContainer(scenario.container);
    active.delayMs = 10;
    const body = JSON.stringify(generatedRules(scenario));
    const results = await Promise.all([sendThroughProxy("POST", rulesPath, body), sendThroughProxy("POST", rulesPath, body)]);
    expect(results.map((result) => result.status)).toEqual([200, 200]);
    expect(active.maxActive).toBe(1);
    expect(active.table()).toBe(generatedRules(scenario).nftScript);
  });
});
