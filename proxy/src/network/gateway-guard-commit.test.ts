// 責務: GatewayGuard の nft 書き込みの唯一の入口（commitState）の試験。印の読み取り中の失敗・停止・例外で LEASE を書かないこと、印由来の BLOCK の健康を確かめる。

import { afterEach, describe, expect, it, vi } from "vitest";
import { GatewayGuard } from "./gateway-guard.js";
import { buildGuardLeaseRefreshBatch, buildGuardStateBatch } from "./guard-ruleset.js";
import type { NftResult } from "./nft-client.js";

const ok: NftResult = { exitCode: 0, stdout: "", stderr: "" };
const settings = (killSwitch: boolean, transparentGatewayEnabled: boolean) => ({ killSwitch, transparentGatewayEnabled });
const gatewayApplied = async () => true;
const LEASE = buildGuardStateBatch("LEASE", "eth0");
const BLOCK = buildGuardStateBatch("BLOCK", "eth0");
const REFRESH = buildGuardLeaseRefreshBatch("eth0");

afterEach(() => {
  vi.useRealTimers();
});

// 印の読み取りを、試験が指定するまで止められる偽の印（読み取り中の失敗・停止を再現する）。
function pausableMarker() {
  const pending: Array<(value: boolean) => void> = [];
  const pausing = { on: false };
  const marker = {
    isBlocked: vi.fn(() => {
      if (!pausing.on) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => pending.push(resolve));
    }),
  };
  return {
    marker,
    pausing,
    // 止めている読み取りを、指定の値で完了させる。
    finishRead(value: boolean) {
      const resolve = pending.shift();
      if (resolve === undefined) throw new Error("no paused read");
      resolve(value);
    },
  };
}

function batchesOf(runNft: { mock: { calls: unknown[][] } }): string[] {
  return runNft.mock.calls.map(([script]) => script as string);
}

describe("GatewayGuard: 印の読み取り中の失敗・停止で LEASE を書かない（commitState）", () => {
  it("回復の印読み取り中に listener が止まっても、LEASE の batch は流れない（BLOCK だけを書く）", async () => {
    const reader = pausableMarker();
    const runNft = vi.fn(async (_script: string) => ok);
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: reader.marker });
    await guard.applySettings(settings(true, true), gatewayApplied);
    const before = reader.marker.isBlocked.mock.calls.length;
    guard.markUnhealthy("gateway_reconcile_failed");
    reader.pausing.on = true;

    guard.handleGatewayReconcileResult(true);
    await vi.waitFor(() => expect(reader.marker.isBlocked.mock.calls.length).toBeGreaterThan(before));
    guard.setListenerAvailable(false);
    reader.finishRead(false);
    await vi.waitFor(() => expect(batchesOf(runNft)).toContain(BLOCK));

    expect(batchesOf(runNft).filter((batch) => batch === LEASE)).toHaveLength(1);
    expect(guard.getStatus()).toMatchObject({ state: "BLOCK", healthy: false, leaseValid: false });
    guard.close();
  });

  it("印の再評価の読み取り中に markUnhealthy が起きたら、LEASE の batch は 1 件も流れず false を返す", async () => {
    const reader = pausableMarker();
    const runNft = vi.fn(async (_script: string) => ok);
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: reader.marker });
    await guard.applySettings(settings(true, true), gatewayApplied);
    const before = reader.marker.isBlocked.mock.calls.length;
    reader.pausing.on = true;

    const reconciling = guard.reconcileBlockedMarker();
    await vi.waitFor(() => expect(reader.marker.isBlocked.mock.calls.length).toBeGreaterThan(before));
    guard.markUnhealthy("gateway_reconcile_failed");
    reader.finishRead(false);

    await expect(reconciling).resolves.toBe(false);
    expect(batchesOf(runNft).filter((batch) => batch === LEASE)).toHaveLength(1);
    expect(batchesOf(runNft)).not.toContain(REFRESH);
    expect(guard.getStatus()).toMatchObject({ healthy: false, leaseValid: false });
    guard.close();
  });

  it("設定が LEASE でも listener が停止中なら、LEASE を書かず BLOCK にし、健康でないと記録して false を返す", async () => {
    const runNft = vi.fn(async (_script: string) => ok);
    const guard = new GatewayGuard("eth0", runNft, { listenerAvailable: false, blockedMarker: { isBlocked: async () => false } });
    await guard.applySettings(settings(true, true), gatewayApplied);

    await expect(guard.reconcileBlockedMarker()).resolves.toBe(false);

    expect(batchesOf(runNft)).not.toContain(LEASE);
    expect(batchesOf(runNft).at(-1)).toBe(BLOCK);
    expect(guard.getStatus()).toMatchObject({ state: "BLOCK", healthy: false, leaseValid: false });
    guard.close();
  });

  it("印の読み取りが例外なら、遮断中として BLOCK を書き、false を返す（fail-closed）", async () => {
    const runNft = vi.fn(async (_script: string) => ok);
    const marker = { isBlocked: vi.fn(async () => false) };
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: marker });
    await guard.applySettings(settings(true, true), gatewayApplied);
    marker.isBlocked.mockRejectedValueOnce(new Error("marker unreadable"));

    await expect(guard.reconcileBlockedMarker()).resolves.toBe(false);

    expect(batchesOf(runNft).at(-1)).toBe(BLOCK);
    expect(guard.getStatus()).toMatchObject({ state: "BLOCK", healthy: false, leaseValid: false });
    guard.close();
  });

  it("印の読み取り中に停止が始まったら、何も書かずに false を返す", async () => {
    const reader = pausableMarker();
    const runNft = vi.fn(async (_script: string) => ok);
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: reader.marker });
    await guard.applySettings(settings(true, true), gatewayApplied);
    const before = reader.marker.isBlocked.mock.calls.length;
    reader.pausing.on = true;

    const reconciling = guard.reconcileBlockedMarker();
    await vi.waitFor(() => expect(reader.marker.isBlocked.mock.calls.length).toBeGreaterThan(before));
    const draining = guard.beginShutdown();
    reader.finishRead(false);

    await expect(reconciling).resolves.toBe(false);
    await draining;
    expect(batchesOf(runNft)).toEqual([LEASE]);
    guard.close();
  });
});

describe("GatewayGuard: 設定反映でも、listener が止まっていれば LEASE を書かない", () => {
  it("applySettings（Kill Switch 入）は、listener 停止中なら LEASE を書かず BLOCK にし、false を返す", async () => {
    const runNft = vi.fn(async (_script: string) => ok);
    const guard = new GatewayGuard("eth0", runNft, { listenerAvailable: false });

    await expect(guard.applySettings(settings(true, true), gatewayApplied)).resolves.toBe(false);

    expect(batchesOf(runNft)).not.toContain(LEASE);
    expect(batchesOf(runNft)).toEqual([BLOCK]);
    expect(guard.getStatus()).toMatchObject({ state: "BLOCK", healthy: false, leaseValid: false });
    guard.close();
  });
});

describe("GatewayGuard: 印由来の BLOCK と lease 更新", () => {
  it("holdBlockedIfMarked の後は、lease の更新（refresh）の batch を流さない", async () => {
    vi.useFakeTimers();
    let marked = false;
    const runNft = vi.fn(async (_script: string) => ok);
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: { isBlocked: async () => marked } });
    await guard.applySettings(settings(true, true), gatewayApplied);

    marked = true;
    await expect(guard.holdBlockedIfMarked()).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(3000);

    expect(batchesOf(runNft)).not.toContain(REFRESH);
    expect(guard.getStatus()).toMatchObject({ state: "BLOCK", healthy: false, leaseValid: false });
    guard.close();
  });

  it("印由来の BLOCK は健康でない（healthy=false）。設定反映は、適用できた BLOCK を失敗にしない", async () => {
    const runNft = vi.fn(async (_script: string) => ok);
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: { isBlocked: async () => true } });

    await expect(guard.applySettings(settings(true, true), gatewayApplied)).resolves.toBe(true);
    expect(guard.getStatus()).toMatchObject({ state: "BLOCK", healthy: false, leaseValid: false });
    guard.close();
  });

  it("holdBlocked は印の有無に関わらず BLOCK を書く（保存できなかった遮断の fail-closed）", async () => {
    const runNft = vi.fn(async (_script: string) => ok);
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: { isBlocked: async () => false } });

    await expect(guard.holdBlocked()).resolves.toBe(true);
    expect(batchesOf(runNft)).toEqual([BLOCK]);
    guard.close();
  });
});

describe("GatewayGuard: 印の読み取りの失敗は「印あり」とみなし、要求の途中で緩めない", () => {
  it("初回だけ印の読み取りが失敗しても、OFF/LEASE は書かず、Gateway 規則は BLOCK の後にだけ更新される", async () => {
    const calls: string[] = [];
    let firstRead = true;
    const marker = {
      isBlocked: vi.fn(async () => {
        if (firstRead) {
          firstRead = false;
          throw new Error("read failed");
        }
        return false;
      }),
    };
    const runNft = vi.fn(async (script: string) => {
      calls.push(script === BLOCK ? "nft:BLOCK" : "nft:other");
      return ok;
    });
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: marker });

    await guard.applySettings(settings(true, true), async () => {
      calls.push("gateway");
      return true;
    });

    expect(batchesOf(runNft)).not.toContain(LEASE);
    expect(batchesOf(runNft)).not.toContain(buildGuardStateBatch("OFF", "eth0"));
    expect(calls.indexOf("nft:BLOCK")).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf("nft:BLOCK")).toBeLessThan(calls.indexOf("gateway"));
    guard.close();
  });

  it("印の読み取りが期限内に返らなければ、印ありとみなして BLOCK を書く（読み取りの I/O に期限）", async () => {
    const runNft = vi.fn(async (_script: string) => ok);
    const guard = new GatewayGuard("eth0", runNft, {
      blockedMarker: { isBlocked: () => new Promise<boolean>(() => undefined) },
      markerReadTimeoutMs: 20,
    });

    await expect(guard.applySettings(settings(true, true), gatewayApplied)).resolves.toBe(true);

    expect(batchesOf(runNft)).toEqual([BLOCK]);
    expect(guard.getStatus()).toMatchObject({ state: "BLOCK", healthy: false, leaseValid: false });
    guard.close();
  });
});

describe("GatewayGuard: BLOCK の要求より前の書き込みは無効（P1）と、設定側の適用と BLOCK の直列化（項目 3）", () => {
  it("設定の Gateway 規則の適用中に BLOCK が発行されたら、その後に OFF を書かず、BLOCK を書く", async () => {
    const batches: string[] = [];
    const runNft = vi.fn(async (script: string) => {
      batches.push(script);
      return ok;
    });
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: { isBlocked: async () => false } });
    let finishGateway!: (value: boolean) => void;

    const applying = guard.applySettings(settings(false, false), () => new Promise<boolean>((resolve) => {
      finishGateway = resolve;
    }));
    await vi.waitFor(() => expect(finishGateway).toBeTypeOf("function"));
    const blocking = guard.holdBlocked();
    finishGateway(true);
    await applying;
    await blocking;

    expect(batches).not.toContain(buildGuardStateBatch("OFF", "eth0"));
    expect(batches.at(-1)).toBe(BLOCK);
    expect(guard.getStatus()).toMatchObject({ state: "BLOCK", healthy: false, leaseValid: false });
    guard.close();
  });

  it("OFF の書き込みの実行中に BLOCK が発行されたら、書き込みの後に BLOCK に戻す（遅れて成功した OFF を残さない）", async () => {
    const batches: string[] = [];
    let guardRef: GatewayGuard | undefined;
    const runNft = vi.fn(async (script: string) => {
      batches.push(script);
      if (script === buildGuardStateBatch("OFF", "eth0")) guardRef?.invalidatePendingWrites();
      return ok;
    });
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: { isBlocked: async () => false } });
    guardRef = guard;

    await expect(guard.applySettings(settings(false, false), gatewayApplied)).resolves.toBe(false);

    expect(batches).toEqual([buildGuardStateBatch("OFF", "eth0"), BLOCK]);
    expect(guard.getStatus()).toMatchObject({ state: "BLOCK", healthy: false, leaseValid: false });
    guard.close();
  });

  it("印の保存（BLOCK の要求）が Gateway 規則の適用の間に起きたら、設定側の LEASE は書かない", async () => {
    const batches: string[] = [];
    const marker = { blocked: false };
    const runNft = vi.fn(async (script: string) => {
      batches.push(script);
      return ok;
    });
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: { isBlocked: async () => marker.blocked } });

    let blocking: Promise<boolean> | undefined;
    const applying = guard.applySettings(settings(true, true), async () => {
      marker.blocked = true;
      blocking = guard.holdBlockedIfMarked();
      return true;
    });
    await applying;
    await blocking;

    expect(batches).not.toContain(LEASE);
    expect(guard.getStatus()).toMatchObject({ state: "BLOCK", healthy: false, leaseValid: false });
    guard.close();
  });
});

describe("GatewayGuard: 保持中の BLOCK（保存より先に確認された BLOCK を、印なしの判断で緩めない）と、読み取り後の比較（項目 2）", () => {
  it("BLOCK が確認されたあと、印がまだ無い（保存が遅い）間に設定処理が来ても、OFF/LEASE は書かず BLOCK のままにする", async () => {
    const batches: string[] = [];
    const runNft = vi.fn(async (script: string) => {
      batches.push(script);
      return ok;
    });
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: { isBlocked: async () => false } });

    await expect(guard.holdBlocked()).resolves.toBe(true);
    await expect(guard.applySettings(settings(false, false), gatewayApplied)).resolves.toBe(true);

    expect(batches).not.toContain(buildGuardStateBatch("OFF", "eth0"));
    expect(batches.at(-1)).toBe(BLOCK);
    expect(guard.holdsBlock()).toBe(true);
    guard.close();
  });

  it("保持中の BLOCK の間は、回復（handleGatewayReconcileResult）でも LEASE を書かない", async () => {
    const batches: string[] = [];
    const runNft = vi.fn(async (script: string) => {
      batches.push(script);
      return ok;
    });
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: { isBlocked: async () => false } });
    await guard.applySettings(settings(true, true), gatewayApplied);
    guard.markUnhealthy("gateway_reconcile_failed");
    await guard.holdBlocked();

    guard.handleGatewayReconcileResult(true);
    // 回復は非同期に走るので、その完了を待つ（BLOCK の確認だけでは、回復の書き込みを待ったことにならない）。
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(batches.slice(1)).not.toContain(LEASE);
    expect(batches.at(-1)).toBe(BLOCK);
    expect(guard.getStatus()).toMatchObject({ state: "BLOCK", healthy: false, leaseValid: false });
    guard.close();
  });

  it("起動時の印あり（holdBlockedIfMarked）でも保持が立ち、印が無いときは立たない（通常の経路は従来どおり）", async () => {
    const marked = { value: true };
    const runNft = vi.fn(async (_script: string) => ok);
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: { isBlocked: async () => marked.value } });

    await expect(guard.holdBlockedIfMarked()).resolves.toBe(true);
    expect(guard.holdsBlock()).toBe(true);

    marked.value = false;
    const plain = new GatewayGuard("eth0", runNft, { blockedMarker: { isBlocked: async () => false } });
    await expect(plain.holdBlockedIfMarked()).resolves.toBe(false);
    expect(plain.holdsBlock()).toBe(false);
    await expect(plain.applySettings(settings(true, true), gatewayApplied)).resolves.toBe(true);
    expect(plain.getStatus()).toMatchObject({ state: "LEASE", healthy: true });
    guard.close();
    plain.close();
  });

  it("印の消去の後の再評価で保持を下ろし、LEASE を書ける。再評価が失敗したら保持を戻す", async () => {
    const batches: string[] = [];
    let fail = false;
    const runNft = vi.fn(async (script: string) => {
      batches.push(script);
      return fail && script === LEASE ? fail_ : ok;
    });
    const fail_: NftResult = { exitCode: 1, stdout: "", stderr: "nft failed" };
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: { isBlocked: async () => false } });
    await guard.applySettings(settings(true, true), gatewayApplied);
    await guard.holdBlocked();
    expect(guard.holdsBlock()).toBe(true);

    fail = true;
    await expect(guard.reconcileBlockedMarker()).resolves.toBe(false);
    expect(guard.holdsBlock()).toBe(true);

    fail = false;
    await expect(guard.reconcileBlockedMarker()).resolves.toBe(true);
    expect(guard.holdsBlock()).toBe(false);
    expect(guard.getStatus()).toMatchObject({ state: "LEASE", healthy: true });
    guard.close();
  });

  it("印の読み取りの後に BLOCK が要求されていたら（読み取り中の割り込み）、Gateway 規則は BLOCK を確認した後にだけ適用する", async () => {
    const calls: string[] = [];
    let readsDone = 0;
    let releaseFirstRead!: (value: boolean) => void;
    const marker = {
      isBlocked: vi.fn(() => {
        readsDone += 1;
        if (readsDone === 1) return new Promise<boolean>((resolve) => { releaseFirstRead = resolve; });
        return Promise.resolve(false);
      }),
    };
    const runNft = vi.fn(async (script: string) => {
      calls.push(script === BLOCK ? "nft:BLOCK" : script === LEASE ? "nft:LEASE" : "nft:other");
      return ok;
    });
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: marker });

    const applying = guard.applySettings(settings(true, true), async () => {
      calls.push("gateway");
      return true;
    });
    await vi.waitFor(() => expect(releaseFirstRead).toBeTypeOf("function"));
    const blocking = guard.holdBlocked();
    releaseFirstRead(false);
    await applying;
    await blocking;

    expect(calls).not.toContain("nft:LEASE");
    expect(calls.indexOf("nft:BLOCK")).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf("nft:BLOCK")).toBeLessThan(calls.indexOf("gateway"));
    guard.close();
  });
});

describe("GatewayGuard: OFF/LEASE の書き込み中に健康が失われたら、同じ処理の中で BLOCK を確認し、false を返す（7 回目）", () => {
  // OFF の書き込みの最中に markUnhealthy を一度だけ起こす（書き込みは成功する）。
  function interruptingRunner(batches: string[], hook: { armed: boolean; guard?: GatewayGuard }) {
    return vi.fn(async (script: string) => {
      batches.push(script);
      if (hook.armed && script === buildGuardStateBatch("OFF", "eth0")) {
        hook.armed = false;
        hook.guard?.markUnhealthy("interrupted_by_test");
      }
      return ok;
    });
  }

  it("applySettings: OFF の書き込み中に markUnhealthy が割り込むと、false を返し、最後の記録は BLOCK で holdsBlock は true", async () => {
    const batches: string[] = [];
    const hook = { armed: true, guard: undefined as GatewayGuard | undefined };
    const guard = new GatewayGuard("eth0", interruptingRunner(batches, hook), { blockedMarker: { isBlocked: async () => false } });
    hook.guard = guard;

    await expect(guard.applySettings(settings(false, false), gatewayApplied)).resolves.toBe(false);

    expect(batches.at(-1)).toBe(BLOCK);
    expect(guard.holdsBlock()).toBe(true);
    expect(guard.getStatus()).toMatchObject({ state: "BLOCK", healthy: false, leaseValid: false });
    guard.close();
  });

  it("reconcileBlockedMarker: OFF の書き込み中に markUnhealthy が割り込むと、false を返し、最後の記録は BLOCK で holdsBlock は true", async () => {
    const batches: string[] = [];
    const hook = { armed: false, guard: undefined as GatewayGuard | undefined };
    const guard = new GatewayGuard("eth0", interruptingRunner(batches, hook), { blockedMarker: { isBlocked: async () => false } });
    hook.guard = guard;
    await guard.applySettings(settings(false, false), gatewayApplied);
    hook.armed = true;

    await expect(guard.reconcileBlockedMarker()).resolves.toBe(false);

    expect(batches.at(-1)).toBe(BLOCK);
    expect(guard.holdsBlock()).toBe(true);
    expect(guard.getStatus()).toMatchObject({ state: "BLOCK", healthy: false, leaseValid: false });
    guard.close();
  });

  it("回復（handleGatewayReconcileResult）: OFF の書き込み中に markUnhealthy が割り込むと、最後の記録は BLOCK で holdsBlock は true", async () => {
    const batches: string[] = [];
    const hook = { armed: false, guard: undefined as GatewayGuard | undefined };
    const guard = new GatewayGuard("eth0", interruptingRunner(batches, hook), { blockedMarker: { isBlocked: async () => false } });
    hook.guard = guard;
    await guard.applySettings(settings(false, false), gatewayApplied);
    guard.markUnhealthy("gateway_reconcile_failed");
    hook.armed = true;

    guard.handleGatewayReconcileResult(true);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(batches.at(-1)).toBe(BLOCK);
    expect(guard.holdsBlock()).toBe(true);
    expect(guard.getStatus()).toMatchObject({ state: "BLOCK", healthy: false, leaseValid: false });
    guard.close();
  });

  it("reconcileBlockedMarker: LEASE の書き込み中に markUnhealthy が割り込んでも、最後の記録は BLOCK で false を返す", async () => {
    const batches: string[] = [];
    const hook = { armed: false, guard: undefined as GatewayGuard | undefined };
    const runNft = vi.fn(async (script: string) => {
      batches.push(script);
      if (hook.armed && script === LEASE) {
        hook.armed = false;
        hook.guard?.markUnhealthy("interrupted_by_test");
      }
      return ok;
    });
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: { isBlocked: async () => false } });
    hook.guard = guard;
    await guard.applySettings(settings(true, true), gatewayApplied);
    hook.armed = true;

    await expect(guard.reconcileBlockedMarker()).resolves.toBe(false);

    expect(batches.at(-1)).toBe(BLOCK);
    expect(guard.holdsBlock()).toBe(true);
    guard.close();
  });
});

describe("GatewayGuard: 健康でない再評価は、保持を下ろさない（7 回目 a）", () => {
  it("listener が停止したままの再評価は、OFF が書けても保持を下ろさず、次の設定処理は BLOCK のまま", async () => {
    const batches: string[] = [];
    const runNft = vi.fn(async (script: string) => {
      batches.push(script);
      return ok;
    });
    const guard = new GatewayGuard("eth0", runNft, { listenerAvailable: false, blockedMarker: { isBlocked: async () => false } });
    await guard.applySettings(settings(false, false), gatewayApplied);
    await guard.holdBlocked();

    await expect(guard.reconcileBlockedMarker()).resolves.toBe(false);
    await guard.applySettings(settings(false, false), gatewayApplied);

    expect(batches.at(-1)).toBe(BLOCK);
    expect(guard.holdsBlock()).toBe(true);
    guard.close();
  });
});

describe("GatewayGuard: listener 停止中は BLOCK 以外を書かない（8 回目 1）と、書いた値を状態に残す（8 回目 2）", () => {
  it("listener 停止中の再評価は、設定が OFF でも BLOCK を書いて false を返す（次の設定適用を挟まず、最後の記録は BLOCK）", async () => {
    const batches: string[] = [];
    const runNft = vi.fn(async (script: string) => {
      batches.push(script);
      return ok;
    });
    const guard = new GatewayGuard("eth0", runNft, { listenerAvailable: false, blockedMarker: { isBlocked: async () => false } });
    await guard.applySettings(settings(false, false), gatewayApplied);
    await guard.holdBlocked();

    await expect(guard.reconcileBlockedMarker()).resolves.toBe(false);

    expect(batches).not.toContain(buildGuardStateBatch("OFF", "eth0"));
    expect(batches).not.toContain(LEASE);
    expect(batches.at(-1)).toBe(BLOCK);
    expect(guard.holdsBlock()).toBe(true);
    guard.close();
  });

  it("listener 停止中の設定適用は BLOCK だけを書き、false を返す", async () => {
    const batches: string[] = [];
    const runNft = vi.fn(async (script: string) => {
      batches.push(script);
      return ok;
    });
    const guard = new GatewayGuard("eth0", runNft, { listenerAvailable: false, blockedMarker: { isBlocked: async () => false } });

    await expect(guard.applySettings(settings(false, false), gatewayApplied)).resolves.toBe(false);

    expect(batches).toEqual([BLOCK]);
    guard.close();
  });

  it("OFF の書き込みは成功し、直後の BLOCK の再適用が失敗したら、state は OFF（実際の適用）のままで holdsBlock は false、reconcile は false", async () => {
    const batches: string[] = [];
    const hook = { guard: undefined as GatewayGuard | undefined, armed: false, failBlock: false };
    const runNft = vi.fn(async (script: string) => {
      batches.push(script);
      if (hook.armed && script === buildGuardStateBatch("OFF", "eth0")) {
        // OFF は成功し、その最中に健康が失われる。直後の BLOCK の再適用だけを失敗させる。
        hook.armed = false;
        hook.failBlock = true;
        hook.guard?.markUnhealthy("interrupted_by_test");
        return ok;
      }
      if (hook.failBlock && script === BLOCK) return { exitCode: 1, stdout: "", stderr: "nft failed" };
      return ok;
    });
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: { isBlocked: async () => false } });
    hook.guard = guard;
    await guard.applySettings(settings(false, false), gatewayApplied);
    // 直前の状態は BLOCK（書き込み前の値）。OFF が書けた後に BLOCK が失敗したら、この BLOCK が残ってはいけない。
    await guard.holdBlocked();
    hook.armed = true;

    await expect(guard.reconcileBlockedMarker()).resolves.toBe(false);

    expect(guard.getStatus().state).toBe("OFF");
    expect(guard.holdsBlock()).toBe(false);
    guard.close();
  });

  it("書き込みの結果が不明（実行例外）なら、state は UNKNOWN で、holdsBlock は false", async () => {
    // 結果不明の書き込みと、その直後の BLOCK の試行の両方が不明になる（UNKNOWN のまま残る場合）。
    let throwCount = 0;
    const runNft = vi.fn(async (_script: string) => {
      if (throwCount > 0) {
        throwCount -= 1;
        throw new Error("nft process lost");
      }
      return ok;
    });
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: { isBlocked: async () => false } });
    await guard.applySettings(settings(false, false), gatewayApplied);
    await guard.holdBlocked();
    throwCount = 2;

    await expect(guard.reconcileBlockedMarker()).resolves.toBe(false);

    expect(guard.getStatus().state).toBe("UNKNOWN");
    expect(guard.holdsBlock()).toBe(false);
    guard.close();
  });
});

describe("GatewayGuard: 結果が不明（-1）の非 BLOCK の書き込みの後は BLOCK を試行する（9 回目）", () => {
  it("OFF の書き込み中に listener が止まり、適用後に結果不明（例外）になっても、同じ処理の中で BLOCK を書き、false を返す", async () => {
    const batches: string[] = [];
    const hook = { guard: undefined as GatewayGuard | undefined, armed: false };
    const runNft = vi.fn(async (script: string) => {
      batches.push(script);
      if (hook.armed && script === buildGuardStateBatch("OFF", "eth0")) {
        hook.armed = false;
        hook.guard?.setListenerAvailable(false);
        throw new Error("nft result lost");
      }
      return ok;
    });
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: { isBlocked: async () => false } });
    hook.guard = guard;
    await guard.applySettings(settings(false, false), gatewayApplied);
    hook.armed = true;

    await expect(guard.reconcileBlockedMarker()).resolves.toBe(false);

    expect(batches.at(-1)).toBe(BLOCK);
    expect(guard.getStatus().state).toBe("BLOCK");
    expect(guard.holdsBlock()).toBe(true);
    guard.close();
  });

  it("設定反映の OFF が結果不明（例外）でも、同じ処理の中で BLOCK を試行する（最後の記録は BLOCK）", async () => {
    const batches: string[] = [];
    let throwNext = true;
    const runNft = vi.fn(async (script: string) => {
      batches.push(script);
      if (throwNext && script === buildGuardStateBatch("OFF", "eth0")) {
        throwNext = false;
        throw new Error("nft result lost");
      }
      return ok;
    });
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: { isBlocked: async () => false } });

    await expect(guard.applySettings(settings(false, false), gatewayApplied)).resolves.toBe(false);

    expect(batches.at(-1)).toBe(BLOCK);
    expect(guard.getStatus().state).toBe("BLOCK");
    guard.close();
  });

  it("停止時、結果不明（UNKNOWN）のままなら BLOCK を書いて失効させる（停止の処理は LEASE/UNKNOWN で BLOCK を試行する）", async () => {
    const batches: string[] = [];
    let failNext = true;
    const runNft = vi.fn(async (script: string) => {
      batches.push(script);
      if (failNext && script === BLOCK) {
        failNext = false;
        throw new Error("nft result lost");
      }
      return ok;
    });
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: { isBlocked: async () => false } });
    await guard.applySettings(settings(true, true), gatewayApplied);
    await expect(guard.holdBlocked()).resolves.toBe(false);
    expect(guard.getStatus().state).toBe("UNKNOWN");

    await guard.expireLeaseForShutdown();

    expect(batches.at(-1)).toBe(BLOCK);
    expect(guard.getStatus().state).toBe("BLOCK");
    guard.close();
  });

  it("停止時の BLOCK の確認が失敗したら、停止の処理は失敗を返す（呼び出し側が扱える）", async () => {
    const runNft = vi.fn(async (script: string) => {
      if (script === BLOCK) throw new Error("nft still lost");
      return ok;
    });
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: { isBlocked: async () => false } });
    await guard.applySettings(settings(true, true), gatewayApplied);
    await expect(guard.holdBlocked()).resolves.toBe(false);

    await expect(guard.expireLeaseForShutdown()).rejects.toThrow();
    guard.close();
  });

  it("LEASE の更新の結果が不明になり、その直後の BLOCK も失敗しても、次の lease 更新の時刻に BLOCK を試行し、成功で BLOCK になる", async () => {
    vi.useFakeTimers();
    const batches: string[] = [];
    let failCount = 0;
    const runNft = vi.fn(async (script: string) => {
      batches.push(script);
      if (failCount > 0) {
        failCount -= 1;
        throw new Error("nft result lost");
      }
      return ok;
    });
    const guard = new GatewayGuard("eth0", runNft, { blockedMarker: { isBlocked: async () => false } });
    await guard.applySettings(settings(true, true), gatewayApplied);
    failCount = 2;

    await vi.advanceTimersByTimeAsync(1000);
    expect(guard.getStatus().state).toBe("UNKNOWN");

    await vi.advanceTimersByTimeAsync(1000);

    expect(batches.at(-1)).toBe(BLOCK);
    expect(guard.getStatus().state).toBe("BLOCK");
    guard.close();
  });
});

describe("GatewayGuard: タイマー由来の lease 更新は、待機中・実行中の同種の処理が無いときだけ登録する（10 回目）", () => {
  it("BLOCK の確認が遅く失敗し続けても、tick ごとに更新を積まない（停止後に積み残しが実行されない）", async () => {
    vi.useFakeTimers();
    let blockCalls = 0;
    let refreshFailsOnce = false;
    const runNft = vi.fn(async (script: string) => {
      if (script === BLOCK) {
        blockCalls += 1;
        // 遅い BLOCK（210 ミリ秒）。失敗し続ける。
        await new Promise((resolve) => setTimeout(resolve, 210));
        throw new Error("block still failing");
      }
      if (refreshFailsOnce && script === buildGuardLeaseRefreshBatch("eth0")) {
        refreshFailsOnce = false;
        throw new Error("lease refresh result lost");
      }
      return ok;
    });
    const guard = new GatewayGuard("eth0", runNft, { intervalMs: 25, blockedMarker: { isBlocked: async () => false } });
    await guard.applySettings(settings(true, true), gatewayApplied);
    refreshFailsOnce = true;

    // 失敗の直後の 1 回（最初の BLOCK の待ち）の間に、更新を積まない。
    await vi.advanceTimersByTimeAsync(25 + 200);
    expect(blockCalls).toBe(1);

    // 失敗が続く間は、tick の間隔で 1 件ずつ再試行される（止まらない）。
    await vi.advanceTimersByTimeAsync(1000);
    const beforeClose = blockCalls;
    expect(beforeClose).toBeGreaterThan(1);

    // 停止（close）の後は、積み残しを含めて新しい BLOCK は起きない（待機中の 1 件まで）。
    guard.close();
    await vi.advanceTimersByTimeAsync(5000);
    expect(blockCalls - beforeClose).toBeLessThanOrEqual(1);
  });
});
