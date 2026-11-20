// 責務: 経路状態の単一保存、単段状態の互換変換、外側から内側への順序を検証する。

import { beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "vpngwgui-chain-state-"));
process.env.STATE_DIR = dir;
const { getChainStatus, saveChainStatus, toConnectionStatus } = await import("./chain-state-store.js");

describe("chain-state-store", () => {
  beforeEach(() => rmSync(join(dir, "multihop"), { recursive: true, force: true }));

  it("段数1の接続状態を既存の接続状態と同じ内容に変換する", () => {
    const status = {
      state: "connected" as const,
      hops: [{ position: 1, locationId: "jp-tokyo", provider: "provider-a", selection: "manual" as const, state: "connected" as const, onFailure: "blockAll" as const, country: "jp", location: "TOKYO" }],
    };
    saveChainStatus(status);
    expect(toConnectionStatus(getChainStatus()!, "provider-a")).toEqual({
      status: "connected", location: "TOKYO", country: "jp", locationId: "jp-tokyo",
    });
  });

  it("段の位置を外側から内側の昇順で保存して返す", () => {
    const hop = (position: number) => ({ position, locationId: `hop-${position}`, provider: "provider-a", selection: "random" as const, state: "connected" as const, onFailure: "blockAll" as const });
    saveChainStatus({ state: "connected", hops: [hop(3), hop(1), hop(2)] });
    expect(getChainStatus()?.hops.map(({ position }) => position)).toEqual([1, 2, 3]);
  });

  it.each([[0, 2], [1, 1], [1, 3]])("位置が1から連続しない段は拒否する: %j", (first, second) => {
    const hop = (position: number) => ({ position, locationId: `hop-${position}`, provider: "provider-a", selection: "random" as const, state: "connected" as const, onFailure: "blockAll" as const });
    expect(() => saveChainStatus({ state: "connected", hops: [hop(first), hop(second)] })).toThrow();
  });

  it("chain-status が無い場合に旧 provider 別接続状態を段数1として読み替える", () => {
    const legacyDir = join(dir, "providers", "provider-a");
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, "connection-state.json"), JSON.stringify({ country: "jp", locationId: "jp-tokyo", location: "TOKYO" }));
    expect(getChainStatus()).toMatchObject({
      hops: [{ position: 1, provider: "provider-a", country: "jp", locationId: "jp-tokyo", location: "TOKYO" }],
    });
  });
});
