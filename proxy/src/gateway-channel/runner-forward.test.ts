// 責務: `/runners/<ベンダーID>[/<段ID>]/*`の判定（matchRunnerPath）と、対応するランナーのUDSへの転送（forwardToRunner）の単体テスト。
// 転送先はテスト用の一時UDSサーバで模擬する。段の試験では、転送先に本番のランナー振り分け（createRunnerHandler）を使い、外部コマンドだけを偽段コンテナで置き換える。

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer as createHttpServer, request, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { forwardToRunner, matchRunnerPath } from "./runner-forward.js";
import { createRunnerHandler } from "../runner-router.js";
import { FakeStageContainer, generatedRules, isAllowScript, STAGE_SCENARIOS } from "../exec/stage-fake-container.test-helper.js";
import { FakeMtuContainer } from "../exec/stage-mtu.test-helper.js";
import { activeCacheStreams } from "../exec/stage-cache-file.js";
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

describe("段の通信サイズと一覧キャッシュの読み取り（本番のランナー振り分け＋偽の外部コマンド）", () => {
  // 段のデバイス ID 付きソケット（slot-c）へ、本番の振り分けを載せる。外部コマンドは ping と ip link set を含む偽の段コンテナで置き換える。
  const dir = mkdtempSync(join(tmpdir(), "vpngwgui-stage-probe-forward-"));
  const slotSocketPath = join(dir, "runner-testvendor-slot-c.sock");
  // 一覧キャッシュの置き場は、このワークツリーの .cc-sdd-bootstrap/tmp の下に作る（UDS の経路長の制限はないため、ソケットと違って置ける）。
  const projectTmp = fileURLToPath(new URL("../../../.cc-sdd-bootstrap/tmp/", import.meta.url));
  mkdirSync(projectTmp, { recursive: true });
  const cacheRoot = join(mkdtempSync(join(projectTmp, "forward-cache-")), "Proton");
  let active: FakeMtuContainer = new FakeMtuContainer(STAGE_SCENARIOS[0]!.container);
  let slotServer: Server;
  let previousCacheDir: string | undefined;

  beforeAll(async () => {
    process.env.CTL_SOCKET_DIR = dir;
    previousCacheDir = process.env.STAGE_CACHE_DIR;
    mkdirSync(join(cacheRoot, "VPN"), { recursive: true });
    writeFileSync(join(cacheRoot, "VPN", "serverlist.json"), '{"LogicalServers":[]}');
    // 途中切断の試験用の大きいファイル（上限いっぱいの 4 MiB）。
    writeFileSync(join(cacheRoot, "VPN", "large.json"), Buffer.alloc(4 * 1024 * 1024, 0x61));
    slotServer = createHttpServer(createRunnerHandler({ stageRun: (binary, args) => active.run(binary, args), isRoot: () => true }));
    await new Promise<void>((resolve) => slotServer.listen(slotSocketPath, resolve));
  });

  afterAll(() => {
    slotServer.close();
    rmSync(dirname(cacheRoot), { recursive: true, force: true });
    if (previousCacheDir === undefined) delete process.env.STAGE_CACHE_DIR;
    else process.env.STAGE_CACHE_DIR = previousCacheDir;
  });

  /** 利用者側の経路（matchRunnerPath と forwardToRunner、デバイス ID 付き）を通して、段のランナーへ POST を送る。 */
  function sendThroughProxy(path: string, body: string): Promise<{ status: number; body: Buffer }> {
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
        const req = request({ host: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            frontend.close();
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) });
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

  const base = "/runners/testvendor/slot-c";

  /**
   * 実際の転送経路（利用者側 → forwardToRunner → ランナー）へ POST し、クライアントに届いた結果を返す。
   * end: 最後まで届いた（本文つき）。aborted・error・close（終わりが届かない）は途中で閉じられた。stalled: 3 秒以内に終わらなかった。
   * onFirstData は、応答の最初の断片を受けたときに 1 回呼ぶ（途中で読み取り元を変える試験に使う）。
   */
  type FetchOutcome = { kind: "end"; body: Buffer } | { kind: "aborted" } | { kind: "error" } | { kind: "stalled" };
  function fetchThroughProxy(path: string, body: string, onFirstData?: () => void): Promise<FetchOutcome> {
    return new Promise((resolve) => {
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
        let settled = false;
        const finish = (outcome: FetchOutcome): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          req.destroy();
          frontend.close();
          resolve(outcome);
        };
        const req = request({ host: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
          const chunks: Buffer[] = [];
          let first = true;
          res.on("data", (chunk: Buffer) => {
            chunks.push(chunk);
            if (first) {
              first = false;
              onFirstData?.();
            }
          });
          res.on("end", () => finish({ kind: "end", body: Buffer.concat(chunks) }));
          res.on("aborted", () => finish({ kind: "aborted" }));
          res.on("error", () => finish({ kind: "error" }));
          res.on("close", () => finish({ kind: "aborted" }));
        });
        req.on("error", () => finish({ kind: "error" }));
        const timer = setTimeout(() => finish({ kind: "stalled" }), 3000);
        req.end(body);
      });
    });
  }

  /** 応答の最初の断片を受けたところで、クライアント側から要求を切断する（途中切断の再現）。 */
  function abortAfterFirstChunk(path: string, body: string): Promise<void> {
    return new Promise((resolve) => {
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
        const req = request({ host: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
          res.on("error", () => undefined);
          res.once("data", () => req.destroy());
        });
        req.on("error", () => undefined);
        req.on("close", () => {
          frontend.close();
          resolve();
        });
        req.end(body);
      });
    });
  }

  it("matchRunnerPath は 3 つの新しい POST を段のランナー側パスへ振り分ける", () => {
    expect(matchRunnerPath(`${base}/stage/mtu-probe`)).toEqual({ vendorId: "testvendor", slot: "slot-c", runnerPath: "/stage/mtu-probe" });
    expect(matchRunnerPath(`${base}/stage/mtu`)).toEqual({ vendorId: "testvendor", slot: "slot-c", runnerPath: "/stage/mtu" });
    expect(matchRunnerPath(`${base}/stage/cache-file`)).toEqual({ vendorId: "testvendor", slot: "slot-c", runnerPath: "/stage/cache-file" });
  });

  it("通信サイズの測定（ping）は、本番の振り分けを通って偽の ping まで届く", async () => {
    active = new FakeMtuContainer(STAGE_SCENARIOS[0]!.container);
    const result = await sendThroughProxy(`${base}/stage/mtu-probe`, JSON.stringify({ payload: 1300 }));
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body.toString("utf8"))).toEqual({ passed: true });
    expect(active.commands).toEqual(["ping -4 -M do -c 1 -W 1 -s 1300 1.1.1.1"]);
  });

  it("MTU の設定は、本番の振り分けを通ってトンネルの指定だけが設定される", async () => {
    active = new FakeMtuContainer(STAGE_SCENARIOS[0]!.container);
    const result = await sendThroughProxy(`${base}/stage/mtu`, JSON.stringify({ mtu: 1400 }));
    expect(result.status).toBe(200);
    expect(active.commands).toEqual(["ip link set dev wg0 mtu 1400"]);
  });

  it("範囲外の大きさと、大きすぎる本文は、外部コマンドを起動せずに拒否される", async () => {
    active = new FakeMtuContainer(STAGE_SCENARIOS[0]!.container);
    expect((await sendThroughProxy(`${base}/stage/mtu`, JSON.stringify({ mtu: 1501 }))).status).toBe(400);
    expect((await sendThroughProxy(`${base}/stage/mtu-probe`, JSON.stringify({ payload: 1473 }))).status).toBe(400);
    expect((await sendThroughProxy(`${base}/stage/mtu`, `{"mtu":1400${" ".repeat(5000)}}`)).status).toBe(413);
    expect(active.commands).toEqual([]);
  });

  it("宣言された置き場の下のファイルは、本番の振り分けを通って読める", async () => {
    process.env.STAGE_CACHE_DIR = cacheRoot;
    const result = await sendThroughProxy(`${base}/stage/cache-file`, JSON.stringify({ path: "VPN/serverlist.json" }));
    expect(result.status).toBe(200);
    expect(result.body.toString("utf8")).toBe('{"LogicalServers":[]}');
  });

  it("キャッシュ応答の途中で API 側が切断したら、ランナー側の接続も閉じて残らない", async () => {
    process.env.STAGE_CACHE_DIR = cacheRoot;
    await abortAfterFirstChunk(`${base}/stage/cache-file`, JSON.stringify({ path: "VPN/large.json" }));
    // ランナー側の読み取り（応答の書き込み）が、切断の後に終わって後始末されることを確かめる。残れば、ソケットと読み取りが残っている。
    const deadline = Date.now() + 3000;
    while (activeCacheStreams() > 0) {
      if (Date.now() > deadline) throw new Error("runner-side cache stream was not released after the client disconnected");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });

  it("読み取り中にファイルが縮むと、ランナーが応答を中止し、API 側の応答も途中で閉じられる", async () => {
    process.env.STAGE_CACHE_DIR = cacheRoot;
    const shrinking = join(cacheRoot, "VPN", "shrink.json");
    writeFileSync(shrinking, Buffer.alloc(4 * 1024 * 1024, 0x62));
    const outcome = await fetchThroughProxy(`${base}/stage/cache-file`, JSON.stringify({ path: "VPN/shrink.json" }), () => truncateSync(shrinking, 0));
    expect(["aborted", "error"]).toContain(outcome.kind);
  });

  it("正常な 192 KiB の応答は、最後まで届き、本文が一致する", async () => {
    process.env.STAGE_CACHE_DIR = cacheRoot;
    const content = Buffer.alloc(192 * 1024);
    for (let index = 0; index < content.length; index++) content[index] = index % 251;
    writeFileSync(join(cacheRoot, "VPN", "normal.json"), content);
    const outcome = await fetchThroughProxy(`${base}/stage/cache-file`, JSON.stringify({ path: "VPN/normal.json" }));
    expect(outcome.kind).toBe("end");
    if (outcome.kind === "end") expect(outcome.body.equals(content)).toBe(true);
  });

  it("置き場の外のパスは 400 で拒否され、宣言がなければ 404 になる", async () => {
    process.env.STAGE_CACHE_DIR = cacheRoot;
    expect((await sendThroughProxy(`${base}/stage/cache-file`, JSON.stringify({ path: "../secret" }))).status).toBe(400);
    delete process.env.STAGE_CACHE_DIR;
    expect((await sendThroughProxy(`${base}/stage/cache-file`, JSON.stringify({ path: "VPN/serverlist.json" }))).status).toBe(404);
  });
});
