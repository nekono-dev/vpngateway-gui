// 責務: 多段経路の HTTP API の動作確認。接続・状態の取得・切断の要求が経路の処理へ渡り、その状態を返すことを確かめる。

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildApp } from "../app.js";
import { withAuthenticatedInject } from "../auth/test-support.js";
import type { ChainStatus } from "../schemas/connection-chain.js";
import type { ChainRouteService } from "./connection-chain.js";

const status: ChainStatus = {
  state: "connected",
  traffic: "open",
  hops: [{ position: 1, hopId: "exit", deviceId: "dev-exit", provider: "provider-a", selection: "random", onFailure: "blockAll", state: "connected" }],
};

describe("/v1/connection/chain", () => {
  const dir = mkdtempSync(join(tmpdir(), "chain-route-test-"));
  process.env.STATE_DIR = dir;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("接続・状態の取得・切断の要求が経路の処理へ渡り、その状態を返す", async () => {
    const service: ChainRouteService = { connect: vi.fn(async () => status), disconnect: vi.fn(async () => status), status: vi.fn(async () => status), changeHop: vi.fn() };
    const raw = buildApp({ logger: false, chainService: service });
    const app = withAuthenticatedInject(raw);

    const response = await app.inject({ method: "POST", url: "/v1/connection/chain", payload: { exit: { locationId: "jp-tokyo" }, hops: [] } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(status);
    expect(service.connect).toHaveBeenCalledOnce();
    expect((await app.inject({ method: "GET", url: "/v1/connection/chain" })).json()).toEqual(status);
    expect((await app.inject({ method: "DELETE", url: "/v1/connection/chain" })).json()).toEqual(status);
    await raw.close();
  });
});
