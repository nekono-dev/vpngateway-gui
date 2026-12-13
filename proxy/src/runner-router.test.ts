// 責務: ランナーの HTTP 振り分け（runner-router.ts）が、GET /stage/status と POST /stage-rules を本番の段の処理へ渡し、
// それ以外を 404 にすることを試験する。外部コマンドだけを偽段コンテナで模擬し、ハンドラは本番のものを使う。

import { describe, expect, it } from "vitest";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { createRunnerHandler } from "./runner-router.js";
import { FakeStageContainer, generatedRules, STAGE_SCENARIOS } from "./exec/stage-fake-container.test-helper.js";

function call(handler: ReturnType<typeof createRunnerHandler>, method: string, path: string, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      const req = request({ host: "127.0.0.1", port, path, method, headers: body === undefined ? {} : { "content-length": Buffer.byteLength(body) } }, (res) => {
        let data = "";
        res.on("data", (chunk: Buffer) => (data += chunk.toString("utf8")));
        res.on("end", () => {
          server.close();
          resolve({ status: res.statusCode ?? 0, body: data });
        });
      });
      req.on("error", reject);
      req.end(body);
    });
  });
}

describe("createRunnerHandler（段の処理への振り分け）", () => {
  it("GET /stage/status は本番の状態取得へ渡り、段の実状態を返す", async () => {
    const scenario = STAGE_SCENARIOS[6]!;
    const fake = new FakeStageContainer(scenario.container);
    const result = await call(createRunnerHandler({ stageRun: fake.run, isRoot: () => true }), "GET", "/stage/status");
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body)).toMatchObject({ eth0Address: "10.213.0.19", tunnelIface: "wg0" });
  });

  it("POST /stage-rules は本番の規則適用へ渡り、2.6 の生成結果を適用する", async () => {
    const scenario = STAGE_SCENARIOS[6]!;
    const fake = new FakeStageContainer(scenario.container);
    const body = JSON.stringify(generatedRules(scenario));
    const result = await call(createRunnerHandler({ stageRun: fake.run, isRoot: () => true }), "POST", "/stage-rules", body);
    expect(result.status).toBe(200);
    expect(fake.table()).toBe(generatedRules(scenario).nftScript);
  });

  it("POST /stage-rules の形が違えば 400 で、何も実行しない", async () => {
    const scenario = STAGE_SCENARIOS[6]!;
    const fake = new FakeStageContainer(scenario.container);
    const legacy = JSON.stringify({ teardownCommands: [], nftRules: "add table inet vpngw_multihop_x\n", ipCommands: [] });
    const result = await call(createRunnerHandler({ stageRun: fake.run, isRoot: () => true }), "POST", "/stage-rules", legacy);
    expect(result.status).toBe(400);
    expect(fake.events).toEqual([]);
  });

  it("対応しない組み合わせ（メソッドの違い・未知のパス）は 404 にして、段の処理を呼ばない", async () => {
    const scenario = STAGE_SCENARIOS[6]!;
    const fake = new FakeStageContainer(scenario.container);
    const handler = createRunnerHandler({ stageRun: fake.run, isRoot: () => true });
    for (const [method, path] of [["POST", "/stage/status"], ["GET", "/stage-rules"], ["GET", "/stage/status/extra"], ["DELETE", "/stage/status"]] as const) {
      expect((await call(handler, method, path)).status).toBe(404);
    }
    expect(fake.events).toEqual([]);
  });
});
