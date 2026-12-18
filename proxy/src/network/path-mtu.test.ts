import { describe, expect, it } from "vitest";
import { applyExitPathMtu, findPathMtu, measureExitMtu, PATH_MTU_FALLBACK, type PathMtuStage } from "./path-mtu.js";

const REF = { provider: "vendora", deviceId: "0123456789a" };

// 偽の出口の段（段コンテナの応答の代わり）。passMax 以下の大きさの ping だけ通る。設定の呼び出しを順に記録する。
function fakeExit(options: { passMax: number; probeFails?: boolean; setFailsAt?: number[] } = { passMax: 1372 }) {
  const sets: number[] = [];
  const probes: number[] = [];
  let setCalls = 0;
  const stage: PathMtuStage = {
    probeMtu: async (_ref, payload) => {
      probes.push(payload);
      if (options.probeFails === true) return { ok: false };
      return { ok: true, passed: payload <= options.passMax };
    },
    setMtu: async (_ref, mtu) => {
      setCalls += 1;
      if (options.setFailsAt?.includes(setCalls) === true) return { ok: false };
      sets.push(mtu);
      return { ok: true };
    },
  };
  return { stage, sets, probes };
}

describe("findPathMtu", () => {
  it("通った最大値と通らない最小値の間を探索する", async () => {
    const probes: number[] = [];
    const result = await findPathMtu(async (size) => {
      probes.push(size);
      return size <= 1200;
    }, { min: 0, max: 1472 });
    expect(result).toEqual({ payloadMax: 1200, firstFailingPayload: 1201 });
    expect(probes).toContain(1200);
    expect(probes).toContain(1201);
  });

  it("上限まで通るなら、上限を最大値として返す（上限の 1472 は 1500 の MTU に当たる）", async () => {
    const result = await findPathMtu(async () => true, { min: 1252, max: 1472 });
    expect(result).toEqual({ payloadMax: 1472, firstFailingPayload: 1473 });
  });

  it("下限が通らなければ探索できないとして返す", async () => {
    expect(await findPathMtu(async () => false, { min: 1252, max: 1472 })).toBeUndefined();
  });
});

describe("measureExitMtu（出口の段コンテナから測る）", () => {
  it("トンネルを 1500 にしてから二分探索し、通った最大の大きさ + 28 を tunnel MTU として返す", async () => {
    const fake = fakeExit({ passMax: 1372 });
    expect(await measureExitMtu(fake.stage, REF)).toBe(1400);
    expect(fake.sets[0]).toBe(1500);
    expect(Math.min(...fake.probes)).toBe(1252);
    expect(Math.max(...fake.probes)).toBe(1472);
  });

  it("上限の 1472 まで通れば、tunnel MTU は 1500", async () => {
    expect(await measureExitMtu(fakeExit({ passMax: 1472 }).stage, REF)).toBe(1500);
  });

  it("下限（1252）の ping が通らなければ、測定できないとして undefined を返す", async () => {
    expect(await measureExitMtu(fakeExit({ passMax: 1251 }).stage, REF)).toBeUndefined();
  });

  it("段コンテナへの ping が応答できなければ、測定できないとして undefined を返す（例外は投げない）", async () => {
    expect(await measureExitMtu(fakeExit({ passMax: 1472, probeFails: true }).stage, REF)).toBeUndefined();
  });

  it("トンネルを 1500 にできなければ、測定しない（undefined）", async () => {
    const fake = fakeExit({ passMax: 1372, setFailsAt: [1] });
    expect(await measureExitMtu(fake.stage, REF)).toBeUndefined();
    expect(fake.probes).toHaveLength(0);
  });
});

describe("applyExitPathMtu（測定して設定し、測れなければ 1280 にして警告を記録する）", () => {
  it("測定できたら、その値を出口のトンネルに設定し、警告は記録しない", async () => {
    const fake = fakeExit({ passMax: 1372 });
    const warnings: Record<string, unknown>[] = [];
    expect(await applyExitPathMtu(fake.stage, REF, undefined, (event) => warnings.push(event))).toEqual({ mtu: 1400, measured: true });
    expect(fake.sets).toEqual([1500, 1400]);
    expect(warnings).toEqual([]);
  });

  it("測れなければ 1280 を設定し、警告を記録する（失敗にはしない）", async () => {
    const fake = fakeExit({ passMax: 1000 });
    const warnings: Record<string, unknown>[] = [];
    expect(await applyExitPathMtu(fake.stage, REF, undefined, (event) => warnings.push(event))).toEqual({ mtu: PATH_MTU_FALLBACK, measured: false });
    expect(PATH_MTU_FALLBACK).toBe(1280);
    expect(fake.sets).toEqual([1500, 1280]);
    expect(warnings).toEqual([expect.objectContaining({ event: "path_mtu_fallback", mtu: 1280 })]);
  });

  it("1500 の設定に失敗しても、測れないものとして 1280 を設定する", async () => {
    const fake = fakeExit({ passMax: 1372, setFailsAt: [1] });
    const warnings: Record<string, unknown>[] = [];
    expect(await applyExitPathMtu(fake.stage, REF, undefined, (event) => warnings.push(event))).toEqual({ mtu: 1280, measured: false });
    expect(fake.sets).toEqual([1280]);
    expect(warnings).toHaveLength(1);
  });

  it("最後の設定（測定値または 1280）が失敗したら、undefined を返す（適用の失敗として呼び出し側が扱う）", async () => {
    const fake = fakeExit({ passMax: 1372, setFailsAt: [2] });
    expect(await applyExitPathMtu(fake.stage, REF, undefined, () => undefined)).toBeUndefined();
  });
});
