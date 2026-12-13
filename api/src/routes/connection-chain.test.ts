// 責務: 経路 HTTP API の認証・TypeBox 検証・読み取り専用段の拒否・本番の既定接続（未接続の制御口）を確かめる。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildApp } from "../app.js";
import { withAuthenticatedInject } from "../auth/test-support.js";
import type { ChainStatus } from "../multihop/chain-state-store.js";
import type { ChainRouteService } from "./connection-chain.js";

const status: ChainStatus = { state: "connected", hops: [{ position: 1, locationId: "jp-tokyo", provider: "provider-a", selection: "random", state: "connected", onFailure: "blockAll" }] };
const chainSpec = { exit: { locationId: "jp-tokyo" }, hops: [{ selection: "random", hopId: "hop1", provider: "exit", onFailure: "blockAll" }] };
const dirs: string[] = [];

describe("connection chain route", () => {
  beforeEach(() => { process.env.STATE_DIR = mkdtempSync(join(tmpdir(), "chain-route-test-")); dirs.push(process.env.STATE_DIR); });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    delete process.env.STATE_DIR;
  });

  it("接続要求の結果と状態を返し、認証なしは拒否する", async () => {
    const service: ChainRouteService = { connect: vi.fn(async () => status), disconnect: vi.fn(async () => status), status: vi.fn(async () => status), changeHop: vi.fn() };
    const app = buildApp({ logger: false, chainService: service });
    const anonymous = await app.inject({ method: "GET", url: "/v1/connection/chain" });
    expect(anonymous.statusCode).toBe(401);
    const authenticated = withAuthenticatedInject(app);
    const response = await authenticated.inject({ method: "POST", url: "/v1/connection/chain", payload: chainSpec });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(status);
    expect(service.connect).toHaveBeenCalledOnce();
    expect((await authenticated.inject({ method: "GET", url: "/v1/connection/chain" })).json()).toEqual(status);
    expect((await authenticated.inject({ method: "DELETE", url: "/v1/connection/chain" })).json()).toEqual(status);
    await app.close();
  });

  it("読み取り専用段の変更理由を既存エラー形式で返す", async () => {
    const service: ChainRouteService = {
      connect: vi.fn(async () => status), disconnect: vi.fn(async () => status), status: vi.fn(async () => status),
      changeHop: vi.fn(async () => { throw Object.assign(new Error("ランダムで決まった段は変更できません"), { statusCode: 409, error: "hop_read_only" }); }),
    };
    const app = withAuthenticatedInject(buildApp({ logger: false, chainService: service }));
    const response = await app.inject({ method: "PATCH", url: "/v1/connection/chain/hops/1", payload: { selection: "manual" } });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: "hop_read_only", message: expect.stringContaining("変更できません") });
    await app.close();
  });

  it("本番の既定の接続では、状態の取得は未接続を返し、接続要求は 503 でなく制御口未接続の 501 を返す", async () => {
    const app = withAuthenticatedInject(buildApp({ logger: false }));
    const current = await app.inject({ method: "GET", url: "/v1/connection/chain" });
    expect(current.statusCode).toBe(200);
    expect(current.json()).toEqual({ state: "disconnected", hops: [] });
    const connect = await app.inject({ method: "POST", url: "/v1/connection/chain", payload: chainSpec });
    expect(connect.statusCode).toBe(501);
    expect(connect.json()).toMatchObject({ error: "chain_control_unavailable" });
    await app.close();
  });

  it("同じ段名を含む要求は 400 で拒否する", async () => {
    const app = withAuthenticatedInject(buildApp({ logger: false }));
    const response = await app.inject({ method: "POST", url: "/v1/connection/chain", payload: { exit: { locationId: "jp-tokyo" }, hops: [chainSpec.hops[0], chainSpec.hops[0]] } });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: "invalid_input" });
    await app.close();
  });
});
