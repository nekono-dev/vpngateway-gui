// 責務: 本番の ChainGateway の結線（部品の受け渡し・LAN 設定が無いときの扱い・起動時の DNS 中継の遮断）の試験。
// ChainGateway 本体の試験は chain-gateway.test.ts が受け持つ。ここでは、部品が本番の経路に渡ることと、起動時の印の扱いだけを確かめる。

import { describe, expect, it, vi } from "vitest";
import { createProductionChainGateway, holdDnsRouteIfMarked } from "./chain-wiring.js";

// 偽の部品（ip は成功、印は保存できる、guard・hostExit は成功を返す）。
function fakeParts(marked: boolean) {
  const blockedMarker = {
    isBlocked: vi.fn(async () => marked),
    markBlocked: vi.fn(async () => undefined),
    clear: vi.fn(async () => undefined),
  };
  const guard = {
    holdBlockedIfMarked: vi.fn(async () => true),
    holdBlocked: vi.fn(async () => true),
    reconcileBlockedMarker: vi.fn(async () => true),
    invalidatePendingWrites: vi.fn(),
    holdsBlock: vi.fn(() => true),
  };
  const hostExit = { setExitBridge: vi.fn(async () => ({ succeeded: true, applied: true })) };
  const runIp = vi.fn(async () => ({ exitCode: 0, stdout: "" }));
  return { blockedMarker, guard, hostExit, runIp };
}

describe("ChainGateway の本番の結線", () => {
  it("LAN の設定（インターフェース名・サブネット）が無いときは ChainGateway を作らない", () => {
    const parts = fakeParts(false);
    expect(createProductionChainGateway({ ...parts, lanIface: undefined, lanSubnet: "192.168.3.0/24" })).toBeUndefined();
    expect(createProductionChainGateway({ ...parts, lanIface: "enp1s0", lanSubnet: undefined })).toBeUndefined();
  });

  it("LAN の設定があれば、遮断の適用の前に渡した印の保存先へ印を保存する（部品が本番の経路に渡っている）", async () => {
    const parts = fakeParts(false);
    const gateway = createProductionChainGateway({ ...parts, lanIface: "enp1s0", lanSubnet: "192.168.3.0/24" });
    expect(gateway).toBeDefined();

    const result = await gateway!.apply({ stages: [], length: 1, traffic: "blocked" });

    expect(parts.blockedMarker.markBlocked).toHaveBeenCalled();
    expect(result.status).toBe(200);
  });
});

describe("起動時の DNS 中継の遮断", () => {
  it("遮断中の印が残っていれば、DNS 中継を blocked にする", async () => {
    const setRoute = vi.fn();
    const held = await holdDnsRouteIfMarked({ isBlocked: async () => true }, { setRoute });

    expect(held).toBe(true);
    expect(setRoute).toHaveBeenCalledWith({ traffic: "blocked" });
  });

  it("印の確認が終わるまで戻らず、確認の後に DNS 中継を blocked にしてから戻る（制御ソケットを開く前に遮断を済ませる）", async () => {
    const setRoute = vi.fn();
    let release: (blocked: boolean) => void = () => undefined;
    const pending = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    const hold = holdDnsRouteIfMarked({ isBlocked: () => pending }, { setRoute });

    // 印の確認がまだ返らない間は、経路にも触れず、呼び出し側も先へ進まない。
    await Promise.resolve();
    expect(setRoute).not.toHaveBeenCalled();

    release(true);
    await hold;
    expect(setRoute).toHaveBeenCalledWith({ traffic: "blocked" });
  });

  it("印が無ければ、DNS 中継の経路には触らない", async () => {
    const setRoute = vi.fn();
    const held = await holdDnsRouteIfMarked({ isBlocked: async () => false }, { setRoute });

    expect(held).toBe(false);
    expect(setRoute).not.toHaveBeenCalled();
  });
});
