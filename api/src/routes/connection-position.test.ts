// 責務: 今の接続系（PUT /v1/connection）の経路の失敗で、段の位置（position）と固定の理由が HTTP の応答に残ることを確かめる（応答スキーマで落とされないこと）。経路サービスは偽を入れる。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";
import { withAuthenticatedInject } from "../auth/test-support.js";
import type { ConnectionRouteService } from "./connection.js";

let stateDir = "";
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "connection-position-"));
  process.env.STATE_DIR = stateDir;
});
afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
  delete process.env.STATE_DIR;
});

describe("今の接続系の経路の失敗の応答（位置を含む）", () => {
  it("多段の出口の張り直しが失敗したら、固定の理由と position を HTTP の応答に含め、CLI の出力は含めない", async () => {
    const service: ConnectionRouteService = {
      exitStatus: vi.fn(async () => ({ status: "disconnected" as const })),
      exitConnect: vi.fn(async () => {
        throw Object.assign(new Error("接続に失敗しました"), { statusCode: 422, error: "connect-failed", position: 3 });
      }),
      exitDisconnect: vi.fn(async () => ({ status: "disconnected" as const })),
      disconnectOf: vi.fn(async () => undefined),
    };
    const app = withAuthenticatedInject(buildApp({ logger: false, connectionService: service }));
    const response = await app.inject({ method: "PUT", url: "/v1/connection", payload: { connect: true, locationId: "jp-tokyo" } });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: "connect-failed", position: 3 });
    expect(response.body).not.toContain("secret");
    await app.close();
  });
});
