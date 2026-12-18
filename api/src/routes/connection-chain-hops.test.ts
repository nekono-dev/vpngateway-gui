// 責務: 経路 HTTP API の入口を含む要求（PATCH の本文の形、拒否の状態と理由、位置の返し方）を確かめる。経路サービスは偽を入れ、業務の判断は経路サービスの試験に任せる。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
const dirs: string[] = [];

describe("connection chain route（入口を含む要求）", () => {
  beforeEach(() => {
    process.env.STATE_DIR = mkdtempSync(join(tmpdir(), "chain-route-hops-"));
    dirs.push(process.env.STATE_DIR);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    delete process.env.STATE_DIR;
  });

  function fakeService(overrides: Partial<ChainRouteService> = {}): ChainRouteService {
    return {
      connect: vi.fn(async () => status),
      disconnect: vi.fn(async () => status),
      status: vi.fn(async () => status),
      changeHop: vi.fn(async () => status),
      ...overrides,
    };
  }

  it("PATCH は、入口 1 段の指定（選び方・提供元・切断時の動作・接続先）を、位置と一緒にサービスへ渡す", async () => {
    const service = fakeService();
    const app = withAuthenticatedInject(buildApp({ logger: false, chainService: service }));
    const response = await app.inject({
      method: "PATCH",
      url: "/v1/connection/chain/hops/2",
      payload: { selection: "manual", provider: "adguardvpn", onFailure: "dropHop", manualLocationId: "jp-tokyo" },
    });
    expect(response.statusCode).toBe(200);
    expect(service.changeHop).toHaveBeenCalledWith(2, { selection: "manual", provider: "adguardvpn", onFailure: "dropHop", manualLocationId: "jp-tokyo" });
    await app.close();
  });

  it("hop-read-only は 409 で、理由（error）と位置（position）を返す", async () => {
    const service = fakeService({
      changeHop: vi.fn(async () => {
        throw Object.assign(new Error("ランダムで決まった段の接続先は変更できません"), { statusCode: 409, error: "hop-read-only", position: 1 });
      }),
    });
    const app = withAuthenticatedInject(buildApp({ logger: false, chainService: service }));
    const response = await app.inject({ method: "PATCH", url: "/v1/connection/chain/hops/1", payload: { selection: "random", provider: "exit", onFailure: "blockAll", manualLocationId: "jp-tokyo" } });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: "hop-read-only", position: 1 });
    await app.close();
  });

  it("入口の範囲にない位置は 404 の hop-not-found で返す", async () => {
    const service = fakeService({
      changeHop: vi.fn(async () => {
        throw Object.assign(new Error("段が見つかりません"), { statusCode: 404, error: "hop-not-found", position: 5 });
      }),
    });
    const app = withAuthenticatedInject(buildApp({ logger: false, chainService: service }));
    const response = await app.inject({ method: "PATCH", url: "/v1/connection/chain/hops/5", payload: { selection: "random", provider: "exit", onFailure: "blockAll" } });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: "hop-not-found" });
    await app.close();
  });

  it("POST の計画の拒否は、位置つきの 422 で返す（no-candidate）", async () => {
    const service = fakeService({
      connect: vi.fn(async () => {
        throw Object.assign(new Error("候補の接続先がありません"), { statusCode: 422, error: "no-candidate", position: 1 });
      }),
    });
    const app = withAuthenticatedInject(buildApp({ logger: false, chainService: service }));
    const response = await app.inject({
      method: "POST",
      url: "/v1/connection/chain",
      payload: { exit: { locationId: "jp-tokyo" }, hops: [{ selection: "random", hopId: "hop1", provider: "exit", onFailure: "blockAll" }] },
    });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: "no-candidate", position: 1 });
    await app.close();
  });

  it("PATCH の本文は、選び方と提供元と切断時の動作が必要で、余分な項目を受け付けない（400）", async () => {
    const service = fakeService();
    const app = withAuthenticatedInject(buildApp({ logger: false, chainService: service }));
    const response = await app.inject({ method: "PATCH", url: "/v1/connection/chain/hops/1", payload: { selection: "random" } });
    expect(response.statusCode).toBe(400);
    expect(service.changeHop).not.toHaveBeenCalled();
    await app.close();
  });
});
