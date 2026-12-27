// 責務: Kill Switch の guard の動作確認。設定を適用すると LEASE（通過を許す状態）になり、健康な間は lease を更新し続けることを確かめる。

import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGuardLeaseRefreshBatch } from "./guard-ruleset.js";
import { GatewayGuard } from "./gateway-guard.js";
import type { NftResult } from "./nft-client.js";

const ok: NftResult = { exitCode: 0, stdout: "", stderr: "" };
const settings = (killSwitch: boolean, transparentGatewayEnabled: boolean) => ({ killSwitch, transparentGatewayEnabled });
const gatewayApplied = vi.fn(async () => true);

describe("GatewayGuard", () => {
  afterEach(() => vi.useRealTimers());

  it("健康時だけ1秒周期で4秒 lease を更新する", async () => {
    vi.useFakeTimers();
    const runNft = vi.fn(async () => ok);
    const guard = new GatewayGuard("eth0", runNft);
    await guard.applySettings(settings(true, true), gatewayApplied);
    await vi.advanceTimersByTimeAsync(1000);

    expect(runNft).toHaveBeenNthCalledWith(2, buildGuardLeaseRefreshBatch("eth0"));
    expect(guard.getStatus()).toMatchObject({ state: "LEASE", healthy: true });
    guard.close();
  });
});
