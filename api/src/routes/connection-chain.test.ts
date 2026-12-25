// 責務: 多段経路の HTTP API の動作確認。接続・状態の取得・切断の要求が経路の処理へ渡り、その状態を返すことと、接続中の段の追加・並べ替え・削除がつなぎ直す範囲を確かめる。

import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildApp } from "../app.js";
import { withAuthenticatedInject } from "../auth/test-support.js";
import type { ChainStatus } from "../schemas/connection-chain.js";
import type { ChainRouteService } from "./connection-chain.js";
import { ChainService, type ExitOperations } from "../multihop/chain-service.js";
import type { HopPlan } from "../multihop/chain-planner.js";
import type { ChainSpec } from "../multihop/chain-spec.js";
import { saveRoute } from "../multihop/route-store.js";

const status: ChainStatus = {
  state: "connected",
  traffic: "open",
  hops: [{ position: 1, hopId: "exit", deviceId: "dev-exit", provider: "provider-a", selection: "random", onFailure: "blockAll", state: "connected" }],
};

describe("/v1/connection/chain", () => {
  const dir = mkdtempSync(join(tmpdir(), "chain-route-test-"));
  process.env.STATE_DIR = dir;
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("接続・状態の取得・切断の要求が経路の処理へ渡り、その状態を返す", async () => {
    const service: ChainRouteService = { connect: vi.fn(async () => status), disconnect: vi.fn(async () => status), status: vi.fn(async () => status), changeHop: vi.fn(), addHop: vi.fn(), retry: vi.fn(), arrangeHops: vi.fn() };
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

  it.each([0, 1])("接続中（入口 %i 段）の段の追加は、入口側の段を保ち、加えた段から出口までをつなぎ直す", async (count) => {
    const plan = (hopId: string, position: number, locationId: string): HopPlan => ({ position, hopId, deviceId: `dev-${hopId}`, provider: "adguardvpn", locationId, selection: "manual", onFailure: "blockAll" });
    const exit = plan("exit", count + 1, "jp-tokyo");
    const kept = [plan("hop-1", 1, "kr-seoul")].slice(0, count);
    const exitSpec = { provider: "adguardvpn", locationId: "jp-tokyo" };
    const toSpec = (hop: HopPlan) => ({ hopId: hop.hopId, provider: hop.provider, selection: "manual" as const, manualLocationId: hop.locationId!, onFailure: hop.onFailure });
    const spec: ChainSpec = { exit: exitSpec, hops: kept.map(toSpec) };
    saveRoute({ version: 1, intent: "connected", stageCount: count + 1, multiHop: count > 0, spec, plan: { hops: kept, exit } });
    const added = plan("hop-2", count + 1, "sg-singapore");
    const reroute = vi.fn(async () => ({ ok: true as const, status: { status: "connected" as const } }));
    const makePlan = vi.fn(async () => ({ ok: true as const, value: { hops: [...kept, added], exit } }));
    const service = new ChainService({ reroute } as unknown as ExitOperations, { killSwitch: () => false, plan: makePlan });
    const raw = buildApp({ logger: false, chainService: service });

    const response = await withAuthenticatedInject(raw).inject({ method: "POST", url: "/v1/connection/chain/hops", payload: toSpec(added) });
    expect(response.statusCode).toBe(200);
    const nextSpec = { exit: exitSpec, hops: [...kept, added].map(toSpec) };
    expect(makePlan).toHaveBeenCalledWith(nextSpec, [...kept, undefined]);
    expect(reroute).toHaveBeenCalledWith({ plan: { hops: [...kept, added], exit: { ...exit, position: count + 2 } }, spec: nextSpec, from: count + 1 });
    await raw.close();
  });

  it("接続中の段の並べ替えと削除は、最初に変わる段から出口までをつなぎ直し、見ている並びが古ければ断る", async () => {
    const plan = (hopId: string, position: number, locationId: string): HopPlan => ({ position, hopId, deviceId: `dev-${hopId}`, provider: "adguardvpn", locationId, selection: "manual", onFailure: "blockAll" });
    const hops = [plan("hop-1", 1, "kr-seoul"), plan("hop-2", 2, "sg-singapore"), plan("hop-3", 3, "us-miami")];
    const exit = plan("exit", 4, "jp-tokyo");
    const spec: ChainSpec = { exit: { provider: "adguardvpn", locationId: "jp-tokyo" }, hops: hops.map((hop) => ({ hopId: hop.hopId, provider: hop.provider, selection: "manual", manualLocationId: hop.locationId!, onFailure: hop.onFailure })) };
    saveRoute({ version: 1, intent: "connected", multiHop: true, stageCount: 4, spec, plan: { hops, exit } });
    const reroute = vi.fn(async () => ({ ok: true as const, status: { status: "connected" as const } }));
    const raw = buildApp({ logger: false, chainService: new ChainService({ reroute } as unknown as ExitOperations, { killSwitch: () => false }) });
    const arrange = async (from: string[], to: string[]) => (await withAuthenticatedInject(raw).inject({ method: "PUT", url: "/v1/connection/chain/hops", payload: { from, to } })).statusCode;

    expect(await arrange(["hop-1", "hop-3", "hop-2"], ["hop-1"])).toBe(409);
    expect(await arrange(["hop-1", "hop-2", "hop-3"], ["hop-1", "hop-1"])).toBe(400);
    expect(reroute).not.toHaveBeenCalled();
    expect(await arrange(["hop-1", "hop-2", "hop-3"], ["hop-1", "hop-3", "hop-2"])).toBe(200);
    expect(reroute).toHaveBeenLastCalledWith({ plan: { hops: [hops[0], { ...hops[2], position: 2 }, { ...hops[1], position: 3 }], exit }, spec: { ...spec, hops: [spec.hops[0], spec.hops[2], spec.hops[1]] }, from: 2 });
    expect(await arrange(["hop-1", "hop-2", "hop-3"], ["hop-1", "hop-3"])).toBe(200);
    expect(reroute).toHaveBeenLastCalledWith({ plan: { hops: [hops[0], { ...hops[2], position: 2 }], exit: { ...exit, position: 3 } }, spec: { ...spec, hops: [spec.hops[0], spec.hops[2]] }, from: 2 });
    await raw.close();
  });
});
