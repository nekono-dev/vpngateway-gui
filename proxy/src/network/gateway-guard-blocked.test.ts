// 責務: 遮断中の印があるときの GatewayGuard（起動時の遮断維持・設定反映での遮断維持・印の消去後の再評価）と、保護規則の LAN の扱いを検証する。

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBlockedMarkerStore } from "./blocked-marker.js";
import { GatewayGuard } from "./gateway-guard.js";
import { buildGuardBootstrapBatch, buildGuardLeaseRefreshBatch, buildGuardStateBatch } from "./guard-ruleset.js";
import type { NftResult } from "./nft-client.js";

const ok: NftResult = { exitCode: 0, stdout: "", stderr: "" };
const fail: NftResult = { exitCode: 1, stdout: "", stderr: "nft failed" };
const settings = (killSwitch: boolean, transparentGatewayEnabled: boolean) => ({ killSwitch, transparentGatewayEnabled });
const gatewayApplied = async () => true;
const DROP_LAN = `iifname "eth0" drop`;

const workRoot = fileURLToPath(new URL("../../../.cc-sdd-bootstrap/tmp/", import.meta.url));
let base: string;

beforeEach(() => {
  mkdirSync(workRoot, { recursive: true });
  base = mkdtempSync(join(workRoot, "guard-blocked-"));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(base, { recursive: true, force: true });
});

// 遮断中の印を、指定の値を返す偽の保存先にする（保存の真偽を試験ごとに切り替える）。
function fakeMarker(blocked: boolean | "throws") {
  return {
    isBlocked: vi.fn(async () => {
      if (blocked === "throws") throw new Error("marker unreadable");
      return blocked;
    }),
  };
}

describe("GatewayGuard と遮断中の印", () => {
  it("印があれば、設定が Kill Switch 切（通す）でも BLOCK を適用し、lease を更新しない", async () => {
    vi.useFakeTimers();
    const runNft = vi.fn(async (_script: string) => ok);
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: fakeMarker(true) });

    await expect(guard.applySettings(settings(false, true), gatewayApplied)).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(3000);

    expect(runNft.mock.calls.map(([batch]) => batch)).toEqual([buildGuardStateBatch("BLOCK", "eth0")]);
    expect(guard.getStatus()).toMatchObject({ state: "BLOCK", leaseValid: false });
    guard.close();
  });

  it("印があれば、設定が Kill Switch 入（LEASE）でも BLOCK を保つ", async () => {
    const runNft = vi.fn(async (_script: string) => ok);
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: fakeMarker(true) });

    await guard.applySettings(settings(true, true), gatewayApplied);

    expect(runNft).toHaveBeenCalledWith(buildGuardStateBatch("BLOCK", "eth0"));
    expect(guard.getStatus().state).toBe("BLOCK");
    guard.close();
  });

  it("印を読めない（例外）ときは、遮断中として BLOCK を適用する（fail-closed）", async () => {
    const runNft = vi.fn(async (_script: string) => ok);
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: fakeMarker("throws") });

    await guard.applySettings(settings(false, false), gatewayApplied);

    expect(runNft).toHaveBeenCalledWith(buildGuardStateBatch("BLOCK", "eth0"));
    guard.close();
  });

  it("印が無ければ、従来どおり設定に従う（OFF は drop を入れない）", async () => {
    const runNft = vi.fn(async (_script: string) => ok);
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: fakeMarker(false) });

    await guard.applySettings(settings(false, true), gatewayApplied);

    expect(runNft).toHaveBeenCalledWith(buildGuardStateBatch("OFF", "eth0"));
    expect(guard.getStatus().state).toBe("OFF");
    guard.close();
  });

  it("起動時に印があれば、API の設定を待たずに BLOCK を適用する", async () => {
    const runNft = vi.fn(async (_script: string) => ok);
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: fakeMarker(true) });

    await expect(guard.holdBlockedIfMarked()).resolves.toBe(true);

    expect(runNft).toHaveBeenCalledWith(buildGuardStateBatch("BLOCK", "eth0"));
    expect(guard.getStatus().state).toBe("BLOCK");
    guard.close();
  });

  it("起動時に印が無ければ、nft に触らない（初回設定までは既存の状態を変えない）", async () => {
    const runNft = vi.fn(async (_script: string) => ok);
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: fakeMarker(false) });

    await expect(guard.holdBlockedIfMarked()).resolves.toBe(false);

    expect(runNft).not.toHaveBeenCalled();
    expect(guard.getStatus().state).toBe("UNKNOWN");
    guard.close();
  });

  it("印の消去後に再評価すると、保存された設定（通す）に戻り OFF を適用する", async () => {
    let blocked = true;
    const runNft = vi.fn(async (_script: string) => ok);
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: { isBlocked: async () => blocked } });
    await guard.applySettings(settings(false, true), gatewayApplied);
    expect(guard.getStatus().state).toBe("BLOCK");

    blocked = false;
    await expect(guard.reconcileBlockedMarker()).resolves.toBe(true);

    expect(runNft).toHaveBeenLastCalledWith(buildGuardStateBatch("OFF", "eth0"));
    expect(guard.getStatus()).toMatchObject({ state: "OFF", healthy: true });
    guard.close();
  });

  it("設定が無いときの再評価は nft に触らず失敗を返す（設定が来るまで通さない）", async () => {
    const runNft = vi.fn(async (_script: string) => ok);
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: fakeMarker(false) });

    await expect(guard.reconcileBlockedMarker()).resolves.toBe(false);

    expect(runNft).not.toHaveBeenCalled();
    guard.close();
  });

  it("再評価の nft 失敗は false を返し、健康ではないとする", async () => {
    const runNft = vi.fn().mockResolvedValueOnce(ok).mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "nft failed" });
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: fakeMarker(false) });
    await guard.applySettings(settings(false, true), gatewayApplied);

    await expect(guard.reconcileBlockedMarker()).resolves.toBe(false);

    expect(guard.getStatus().healthy).toBe(false);
    guard.close();
  });

  it("Kill Switch 切で遮断中の状態から proxy を作り直しても、設定だけが反映された時点で LAN は遮断のまま（実際の印の保存を使う）", async () => {
    // 1 回目の proxy: 遮断を適用する前に印を保存する（ChainGateway と同じ保存先）。
    await createBlockedMarkerStore(base).markBlocked();

    // 作り直した proxy: 起動時に印を読み、設定（Kill Switch 切）が届いても BLOCK を保つ。
    const runNft = vi.fn(async (_script: string) => ok);
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: createBlockedMarkerStore(base) });
    await guard.holdBlockedIfMarked();
    await guard.applySettings(settings(false, false), gatewayApplied);

    const lastBatch = runNft.mock.calls.at(-1)?.[0] as string;
    expect(lastBatch).toBe(buildGuardStateBatch("BLOCK", "eth0"));
    expect(lastBatch).toContain(DROP_LAN);
    expect(guard.getStatus().state).toBe("BLOCK");
    guard.close();
  });
});

describe("保護規則（vpngwgui_guard）の LAN の扱い", () => {
  it("起動時の保護規則は BLOCK から始まり、LAN の転送を drop する", () => {
    expect(buildGuardBootstrapBatch("eth0")).toContain(DROP_LAN);
  });

  it("通す扱い（OFF）の保護規則は LAN の転送を drop せず、止めない", () => {
    const batch = buildGuardStateBatch("OFF", "eth0");

    expect(batch).not.toContain(" drop");
    expect(batch).not.toContain(DROP_LAN);
  });

  it("LEASE の保護規則は、期限付きの要素が生きている間だけ return し、期限が切れると drop に落ちる（proxy 停止の再現）", () => {
    const batch = buildGuardStateBatch("LEASE", "eth0");
    const returnIndex = batch.indexOf("iifname @healthy_lease4 return");
    const dropIndex = batch.indexOf(DROP_LAN);

    expect(batch).toContain('{ "eth0" timeout 4s }');
    expect(returnIndex).toBeGreaterThanOrEqual(0);
    expect(dropIndex).toBeGreaterThan(returnIndex);
    expect(buildGuardLeaseRefreshBatch("eth0")).toContain('{ "eth0" timeout 4s }');
  });

  it("proxy の通常停止では LEASE を BLOCK に切り替え、LAN を drop する", async () => {
    const runNft = vi.fn(async (_script: string) => ok);
    const guard = new GatewayGuard("eth0", runNft);
    await guard.applySettings(settings(true, true), gatewayApplied);

    await guard.expireLeaseForShutdown();

    expect(runNft).toHaveBeenLastCalledWith(buildGuardStateBatch("BLOCK", "eth0"));
    expect(String(runNft.mock.calls.at(-1)?.[0])).toContain(DROP_LAN);
    guard.close();
  });
});

describe("印があるときの設定反映: guard の BLOCK を確認してから Gateway 規則を更新する", () => {
  it("印があれば、Gateway 規則の更新より前に guard を BLOCK にする（nft の順序）", async () => {
    const calls: string[] = [];
    const runNft = vi.fn(async (script: string) => {
      calls.push(script === buildGuardStateBatch("BLOCK", "eth0") ? "guard:BLOCK" : "other");
      return ok;
    });
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: fakeMarker(true) });

    await expect(guard.applySettings(settings(false, false), async () => { calls.push("gateway"); return true; })).resolves.toBe(true);

    expect(calls).toEqual(["guard:BLOCK", "gateway"]);
    guard.close();
  });

  it("起動時の BLOCK が失敗していたら、設定反映は Gateway 規則を更新せず、開放側の nft を一切入れずに失敗を返す", async () => {
    const runNft = vi.fn(async (_script: string) => fail);
    const gatewayApplied = vi.fn(async () => true);
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: fakeMarker(true) });
    await guard.holdBlockedIfMarked();

    await expect(guard.applySettings(settings(false, false), gatewayApplied)).resolves.toBe(false);

    expect(gatewayApplied).not.toHaveBeenCalled();
    const batches = runNft.mock.calls.map(([script]) => script);
    expect(batches.every((script) => script === buildGuardStateBatch("BLOCK", "eth0"))).toBe(true);
    expect(guard.getStatus()).toMatchObject({ healthy: false });
    guard.close();
  });

  it("設定反映で guard の BLOCK が失敗したら、Gateway 規則を更新せずに失敗を返す（開放側へ変えない）", async () => {
    const runNft = vi.fn(async (_script: string) => fail);
    const gatewayApplied = vi.fn(async () => true);
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: fakeMarker(true) });

    await expect(guard.applySettings(settings(false, true), gatewayApplied)).resolves.toBe(false);

    expect(gatewayApplied).not.toHaveBeenCalled();
    expect(runNft.mock.calls.map(([script]) => script)).not.toContain(buildGuardStateBatch("OFF", "eth0"));
    guard.close();
  });
});

describe("guard の nft 更新は、途中で失敗が通知されたら健康を上書きせず、入った lease を外す（nft の記録で確かめる）", () => {
  it("印の消去後の再評価（reconcile）の LEASE 実行中に失敗が通知されたら、BLOCK に戻し、true を返さない", async () => {
    vi.useFakeTimers();
    let releaseLease!: (value: NftResult) => void;
    const batches: string[] = [];
    const runNft = vi.fn(async (script: string) => {
      batches.push(script);
      if (batches.length === 2) return new Promise<NftResult>((resolve) => { releaseLease = resolve; });
      return ok;
    });
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: { isBlocked: async () => false } });
    await guard.applySettings(settings(true, true), gatewayApplied);
    guard.handleGatewayReconcileResult(false, "first_failure");

    // 印が無くなった後の再評価（LEASE を入れる）。その実行中に失敗が通知される。
    const reconciling = guard.reconcileBlockedMarker();
    await vi.advanceTimersByTimeAsync(0);
    guard.handleGatewayReconcileResult(false, "during_reconcile");
    releaseLease(ok);

    await expect(reconciling).resolves.toBe(false);
    expect(batches).toEqual([
      buildGuardStateBatch("LEASE", "eth0"),
      buildGuardStateBatch("LEASE", "eth0"),
      buildGuardStateBatch("BLOCK", "eth0"),
    ]);
    expect(guard.getStatus()).toMatchObject({ state: "BLOCK", healthy: false, leaseValid: false });
    guard.close();
  });

  it("印の消去後の再評価の要求より後に失敗が通知されていたら、nft に入れずに false を返す", async () => {
    const runNft = vi.fn(async (_script: string) => ok);
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: { isBlocked: async () => false } });
    await guard.applySettings(settings(true, true), gatewayApplied);
    const before = runNft.mock.calls.length;
    guard.handleGatewayReconcileResult(false, "failure_before_start");
    const reconciling = guard.reconcileBlockedMarker();
    guard.handleGatewayReconcileResult(false, "failure_after_request");

    await expect(reconciling).resolves.toBe(false);
    expect(runNft.mock.calls.length).toBe(before);
    guard.close();
  });

  it("設定反映の途中で失敗が通知されたら、健康を上書きせず false を返し、入った lease を BLOCK で外す", async () => {
    vi.useFakeTimers();
    let releaseGateway!: (value: boolean) => void;
    const batches: string[] = [];
    const runNft = vi.fn(async (script: string) => {
      batches.push(script);
      return ok;
    });
    const guard = new GatewayGuard("eth0", runNft);
    const applying = guard.applySettings(settings(true, true), () => new Promise<boolean>((resolve) => { releaseGateway = resolve; }));
    await vi.advanceTimersByTimeAsync(0);
    guard.handleGatewayReconcileResult(false, "during_apply");
    releaseGateway(true);

    await expect(applying).resolves.toBe(false);
    // 途中で失敗が通知されたら、LEASE は書かず（入れず）、BLOCK だけを書く。
    expect(batches).toEqual([buildGuardStateBatch("BLOCK", "eth0")]);
    expect(guard.getStatus()).toMatchObject({ state: "BLOCK", healthy: false, leaseValid: false });
    guard.close();
  });

  it("lease 更新の実行中に失敗が通知されたら、更新の完了後に lease を BLOCK で外す", async () => {
    vi.useFakeTimers();
    let releaseRefresh!: (value: NftResult) => void;
    const batches: string[] = [];
    const runNft = vi.fn(async (script: string) => {
      batches.push(script);
      if (batches.length === 2) return new Promise<NftResult>((resolve) => { releaseRefresh = resolve; });
      return ok;
    });
    const guard = new GatewayGuard("eth0", runNft);
    await guard.applySettings(settings(true, true), gatewayApplied);
    await vi.advanceTimersByTimeAsync(1000);
    guard.handleGatewayReconcileResult(false, "during_refresh");
    releaseRefresh(ok);
    await vi.advanceTimersByTimeAsync(0);

    expect(batches.at(-1)).toBe(buildGuardStateBatch("BLOCK", "eth0"));
    expect(guard.getStatus()).toMatchObject({ state: "BLOCK", healthy: false, leaseValid: false });
    guard.close();
  });
});
