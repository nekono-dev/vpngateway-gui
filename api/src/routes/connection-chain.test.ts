// 責務: 経路 HTTP API の認証・TypeBox 検証・読み取り専用段の拒否・本番の組み立て（段数 1 の操作と、入口のある指定の未対応での拒否）を確かめる。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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
    const response = await authenticated.inject({ method: "POST", url: "/v1/connection/chain", payload: { exit: { locationId: "jp-tokyo" }, hops: [] } });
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
      changeHop: vi.fn(async () => { throw Object.assign(new Error("ランダムで決まった段は変更できません"), { statusCode: 409, error: "hop-read-only", position: 1 }); }),
    };
    const app = withAuthenticatedInject(buildApp({ logger: false, chainService: service }));
    const response = await app.inject({ method: "PATCH", url: "/v1/connection/chain/hops/1", payload: { selection: "manual", provider: "exit", onFailure: "blockAll" } });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: "hop-read-only", position: 1, message: expect.stringContaining("変更できません") });
    await app.close();
  });

  it("本番の組み立てでは、状態の取得は切断を返し、通信は全体の Kill Switch に従う（既定の設定は入のため遮断）", async () => {
    const app = withAuthenticatedInject(buildApp({ logger: false }));
    const current = await app.inject({ method: "GET", url: "/v1/connection/chain" });
    expect(current.statusCode).toBe(200);
    expect(current.json()).toEqual({ state: "disconnected", traffic: "blocked", hops: [] });
    await app.close();
  });

  it("本番の組み立てでは、入口が未準備の接続要求を 422（not-prepared、位置 1）で拒否し、経路を保存しない", async () => {
    process.env.ENABLED_PROVIDERS = "adguardvpn";
    process.env.VENDORS_DIR = join(import.meta.dirname, "../../../vendors");
    try {
      const app = withAuthenticatedInject(buildApp({ logger: false }));
      const connect = await app.inject({ method: "POST", url: "/v1/connection/chain", payload: chainSpec });
      expect(connect.statusCode).toBe(422);
      expect(connect.json()).toMatchObject({ error: "not-prepared", position: 1 });
      expect(existsSync(join(process.env.STATE_DIR ?? "", "multihop", "route.json"))).toBe(false);
      await app.close();
    } finally {
      delete process.env.ENABLED_PROVIDERS;
      delete process.env.VENDORS_DIR;
    }
  });

  it("本番の組み立てでは、接続していない経路の切断は副作用なしで切断を返す", async () => {
    const app = withAuthenticatedInject(buildApp({ logger: false }));
    const response = await app.inject({ method: "DELETE", url: "/v1/connection/chain" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ state: "disconnected", traffic: "blocked", hops: [] });
    await app.close();
  });

  it("出口のログイン確認が失敗した接続要求は、固定の理由と position 1 つきの 422 を返す（command_failed にしない）", async () => {
    const { ChainService } = await import("../multihop/chain-service.js");
    const exit = {
      providerId: () => "adguardvpn",
      status: async () => ({ status: "disconnected" as const }),
      connect: async () => { throw new Error("unused"); },
      disconnect: async () => ({ status: "disconnected" as const }),
      blockForLogout: async () => undefined,
      establish: async () => ({ ok: false as const, reason: "relogin-required" as const, position: 1, error: new Error("raw") }),
      establishRoute: async () => { throw new Error("unused"); },
      reroute: async () => { throw new Error("unused"); },
      resume: async () => undefined,
    };
    const app = withAuthenticatedInject(buildApp({ logger: false, chainService: new ChainService(exit) }));
    const response = await app.inject({ method: "POST", url: "/v1/connection/chain", payload: { exit: { locationId: "jp-tokyo" }, hops: [] } });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: "relogin-required", position: 1 });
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
