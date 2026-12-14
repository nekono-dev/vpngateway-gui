// 責務: 経路サービスが状態の取得だけを行い、接続の要求は 501 を返し続けることを確かめる。proxy や段コンテナには一切触れない。

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChainRequestError, ChainService } from "./chain-service.js";
import { getChainStatus, saveChainStatus, type ChainStatus } from "./chain-state-store.js";
import type { ChainSpec } from "./chain-spec.js";

const dirs: string[] = [];
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "chain-service-"));
  dirs.push(dir);
  process.env.STATE_DIR = dir;
});
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  delete process.env.STATE_DIR;
});

const manualHop = { selection: "manual" as const, hopId: "hop1", provider: "provider-a", manualLocationId: "loc-hop", onFailure: "blockAll" as const };
const manualSpec: ChainSpec = { exit: { locationId: "loc-exit" }, hops: [manualHop] };
const connectedStatus: ChainStatus = {
  state: "connected",
  hops: [
    { position: 1, locationId: "loc-hop", provider: "provider-a", selection: "manual", state: "connected", onFailure: "blockAll" },
    { position: 2, locationId: "loc-exit", provider: "provider-a", selection: "manual", state: "connected", onFailure: "blockAll" },
  ],
  exitMtu: 1428,
};

async function captureError(promise: Promise<unknown>): Promise<ChainRequestError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ChainRequestError) return error;
    throw error;
  }
  throw new Error("expected a ChainRequestError");
}

describe("ChainService", () => {
  it("接続要求は、段名に問題がなければ何も始めずに 501 を返す", async () => {
    const service = new ChainService();
    const error = await captureError(service.connect(manualSpec));
    expect(error).toMatchObject({ statusCode: 501, error: "chain_control_unavailable" });
    expect(getChainStatus()).toBeUndefined();
  });

  it("同じ段名が二度あると 400 を返す", async () => {
    const service = new ChainService();
    const error = await captureError(service.connect({ ...manualSpec, hops: [manualHop, manualHop] }));
    expect(error).toMatchObject({ statusCode: 400, error: "invalid_input" });
  });

  it("経路が無いときの状態取得は切断を返す", async () => {
    const service = new ChainService();
    expect(await service.status()).toEqual({ state: "disconnected", hops: [] });
  });

  it("状態の取得は、保存された状態をそのまま返す", async () => {
    const service = new ChainService();
    saveChainStatus(connectedStatus);
    expect(await service.status()).toEqual(connectedStatus);
    expect(getChainStatus()).toEqual(connectedStatus);
  });

  it("接続済みの経路がないときの切断は、切断の状態を返す", async () => {
    const service = new ChainService();
    expect(await service.disconnect()).toEqual({ state: "disconnected", hops: [] });
    saveChainStatus({ state: "disconnected", hops: [] });
    expect(await service.disconnect()).toEqual({ state: "disconnected", hops: [] });
  });

  it("接続中の経路の切断は 501 を返し、保存された状態を変えない", async () => {
    const service = new ChainService();
    saveChainStatus(connectedStatus);
    const error = await captureError(service.disconnect());
    expect(error).toMatchObject({ statusCode: 501, error: "chain_control_unavailable" });
    expect(getChainStatus()).toEqual(connectedStatus);
  });

  it("読み取り専用の段（ランダム・プロバイダ選択）の変更は理由つきで拒否する", async () => {
    const service = new ChainService();
    saveChainStatus({ state: "connected", hops: [{ position: 1, locationId: "loc-hop", provider: "provider-a", selection: "random", state: "connected", onFailure: "blockAll" }] });
    const error = await captureError(service.changeHop(1, "manual"));
    expect(error).toMatchObject({ statusCode: 409, error: "hop_read_only" });
    expect(error.message).toContain("変更できません");
  });

  it("手動選択の段の変更は、再接続が必要な理由を返す", async () => {
    const service = new ChainService();
    saveChainStatus({ state: "connected", hops: [{ position: 1, locationId: "loc-hop", provider: "provider-a", selection: "manual", state: "connected", onFailure: "blockAll" }] });
    const error = await captureError(service.changeHop(1, "random"));
    expect(error).toMatchObject({ statusCode: 409, error: "chain_reconnect_required" });
  });

  it("存在しない段の変更は 404 を返す", async () => {
    const service = new ChainService();
    saveChainStatus({ state: "connected", hops: [] });
    const error = await captureError(service.changeHop(3, "manual"));
    expect(error).toMatchObject({ statusCode: 404, error: "hop_not_found" });
  });
});

describe("ChainService の出口の操作（順番待ち）", () => {
  it("接続と切断が同時に来ても、前の操作が終わってから次を実行する", async () => {
    const events: string[] = [];
    let finishConnect: () => void = () => {};
    const exit = {
      status: async () => ({ status: "disconnected" as const }),
      connect: () =>
        new Promise<{ status: "connected" }>((resolve) => {
          events.push("connect:start");
          finishConnect = () => {
            events.push("connect:end");
            resolve({ status: "connected" });
          };
        }),
      disconnect: async () => {
        events.push("disconnect");
        return { status: "disconnected" as const };
      },
    };
    const service = new ChainService(exit);
    const connecting = service.exitConnect({ connect: true, locationId: "jp-tokyo" });
    const disconnecting = service.exitDisconnect();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events).toEqual(["connect:start"]);
    finishConnect();
    await connecting;
    await disconnecting;
    expect(events).toEqual(["connect:start", "connect:end", "disconnect"]);
  });

  it("前の操作が失敗しても、後の操作は実行される", async () => {
    const exit = {
      status: async () => ({ status: "disconnected" as const }),
      connect: async () => {
        throw new Error("boom");
      },
      disconnect: async () => ({ status: "disconnected" as const }),
    };
    const service = new ChainService(exit);
    await expect(service.exitConnect({ connect: true, locationId: "jp-tokyo" })).rejects.toThrow("boom");
    expect(await service.exitDisconnect()).toEqual({ status: "disconnected" });
  });
});
