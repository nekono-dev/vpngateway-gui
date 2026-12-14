// 責務: POST /net/connection-checks（今の内容の再適用）の試験。ホストの既定経路には触れず、GatewayController の再適用結果を応答に反映し、失敗時は GatewayGuard の lease 更新を止めることを確かめる。

import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleConnectionCheck } from "./connection-check.js";
import { GatewayController } from "../network/gateway-controller.js";
import { GatewayGuard } from "../network/gateway-guard.js";
import { buildGuardLeaseRefreshBatch, buildGuardStateBatch } from "../network/guard-ruleset.js";
import type { NftResult } from "../network/nft-client.js";

// 応答を受け取る最小の ServerResponse（状態とボディを記録する）。
function responseRecorder() {
  const state: { status?: number; body?: string } = {};
  const res = {
    destroyed: false,
    writeHead: (status: number) => {
      state.status = status;
    },
    end: (body: string) => {
      state.body = body;
    },
  };
  return { res: res as unknown as ServerResponse, state };
}

const ok: NftResult = { exitCode: 0, stdout: "", stderr: "" };
const fail: NftResult = { exitCode: 1, stdout: "", stderr: "boom" };

afterEach(() => {
  vi.useRealTimers();
});

describe("handleConnectionCheck（今の内容の再適用）", () => {
  it("成功時は再適用の結果を checked=true で返し、ホストの既定経路を書き換える処理を呼ばない", async () => {
    const reapply = vi.fn(async () => ({ succeeded: true, applied: true, vpnIface: undefined, reconciled: true, teardown: undefined, apply: ok }));
    const audit = vi.fn();
    const { res, state } = responseRecorder();

    await handleConnectionCheck({ reapply } as never, res, audit);

    expect(reapply).toHaveBeenCalledTimes(1);
    expect(state.status).toBe(200);
    expect(JSON.parse(state.body ?? "{}")).toEqual({ checked: true });
    expect(audit).not.toHaveBeenCalled();
  });

  it("再適用の nft が失敗していれば checked=false を返す（遮断の状態は GatewayController が保つ）", async () => {
    const reapply = vi.fn(async () => ({ succeeded: false, applied: false, vpnIface: undefined, reconciled: true, teardown: undefined, apply: fail }));
    const { res, state } = responseRecorder();

    await handleConnectionCheck({ reapply } as never, res, vi.fn());

    expect(state.status).toBe(200);
    expect(JSON.parse(state.body ?? "{}")).toEqual({ checked: false });
  });

  it("再適用が例外になったら、監査ログへ記録して checked=false を返す", async () => {
    const reapply = vi.fn(async () => {
      throw new Error("runNft crashed");
    });
    const audit = vi.fn();
    const { res, state } = responseRecorder();

    await handleConnectionCheck({ reapply } as never, res, audit);

    expect(state.status).toBe(200);
    expect(JSON.parse(state.body ?? "{}")).toEqual({ checked: false });
    expect(audit).toHaveBeenCalledWith({ event: "gateway_reconcile_error", message: "runNft crashed" });
  });

  it("再適用の失敗で lease 更新を止め、成功後の再適用でだけ再発行する（旧監視の試験の移行）", async () => {
    vi.useFakeTimers();
    const results: NftResult[] = [ok, fail, ok];
    const guardBatches: string[] = [];
    const guard = new GatewayGuard("eth0", async (script) => {
      guardBatches.push(script);
      return ok;
    });
    const controller = new GatewayController("eth0", "eth0", async () => results.shift() ?? ok, {
      onReconcileResult: ({ ok: succeeded, error }) => { void guard.handleGatewayReconcileResult(succeeded, error); },
    });
    await guard.applySettings(
      { killSwitch: true, transparentGatewayEnabled: true },
      async () => (await controller.applySettings({ killSwitch: true, transparentGatewayEnabled: true })).succeeded,
    );
    const audit = vi.fn();

    const failed = responseRecorder();
    await handleConnectionCheck(controller, failed.res, audit);
    expect(JSON.parse(failed.state.body ?? "{}")).toEqual({ checked: false });
    expect(controller.getStatus().state).toBe("error");
    // 健康でない間は lease を有効と見せない（healthy=false かつ leaseValid=true を作らない）。
    expect(guard.getStatus()).toMatchObject({ state: "LEASE", healthy: false, leaseValid: false });

    await vi.advanceTimersByTimeAsync(4000);
    expect(guardBatches).toHaveLength(1);
    expect(guard.getStatus()).toMatchObject({ state: "LEASE", healthy: false, leaseValid: false });

    const recovered = responseRecorder();
    await handleConnectionCheck(controller, recovered.res, audit);
    await vi.advanceTimersByTimeAsync(0);
    expect(JSON.parse(recovered.state.body ?? "{}")).toEqual({ checked: true });
    expect(controller.getStatus().state).toBe("active");
    expect(guard.getStatus()).toMatchObject({ state: "LEASE", healthy: true, leaseValid: true });
    expect(guardBatches).toEqual([
      buildGuardStateBatch("LEASE", "eth0"),
      buildGuardStateBatch("LEASE", "eth0"),
    ]);

    await vi.advanceTimersByTimeAsync(1000);
    expect(guardBatches.at(-1)).toBe(buildGuardLeaseRefreshBatch("eth0"));
    guard.close();
  });
});
