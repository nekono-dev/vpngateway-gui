// 責務: 経路の保存が一時ファイルからの置き換えで行われ、再読み込み後も指定・計画（接続名と国を含む）・意図・直近の切断・段ごとの切断時の動作が変わらず、読めない・整合しないときは切断として扱い、旧形式を読まないことを確かめる。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadRoute, routeFile, saveRoute, singleExitRoute, type RouteRecord } from "./route-store.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "route-store-"));
  process.env.STATE_DIR = dir;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.STATE_DIR;
});

// 総段数 3（入口 2 段＋出口）。入口は切断時に段を外し、中の段は遮断する。
const threeStageRoute: RouteRecord = {
  version: 1,
  intent: "connected",
  multiHop: true,
  stageCount: 3,
  spec: {
    exit: { provider: "protonvpn", locationId: "US-seattle" },
    hops: [
      { selection: "manual", hopId: "entry", provider: "adguardvpn", manualLocationId: "JP-tokyo", onFailure: "dropHop" },
      { selection: "random", hopId: "near", provider: "protonvpn", onFailure: "blockAll" },
    ],
  },
  plan: {
    hops: [
      { position: 1, locationId: "JP-tokyo", name: "Tokyo", country: "JP", provider: "adguardvpn", hopId: "entry", deviceId: "0a1b2c3d4e5", selection: "manual", onFailure: "dropHop" },
      { position: 2, locationId: "CH-zurich", name: "Zurich", country: "CH", provider: "protonvpn", hopId: "near", deviceId: "1a1b2c3d4e5", selection: "random", onFailure: "blockAll" },
    ],
    exit: { position: 3, locationId: "US-seattle", name: "Seattle", country: "US", provider: "protonvpn", hopId: "exit", deviceId: "3a1b2c3d4e5", selection: "manual", onFailure: "blockAll" },
  },
  lastDrop: { position: 1, hopId: "entry", action: "continued", at: "2026-12-14T00:00:00.000Z" },
};

describe("route-store", () => {
  it("総段数 3 の経路を保存し、再読み込み後も段数・接続名と国・段ごとの切断時の動作・直近の切断が変わらない", () => {
    saveRoute(threeStageRoute);
    const loaded = loadRoute();
    expect(loaded.warning).toBeUndefined();
    expect(loaded.route).toEqual(threeStageRoute);
    expect(loaded.route.stageCount).toBe(3);
    expect(loaded.route.multiHop).toBe(true);
    expect(loaded.route.plan?.hops.map((hop) => [hop.position, hop.hopId, hop.name, hop.country, hop.onFailure])).toEqual([
      [1, "entry", "Tokyo", "JP", "dropHop"],
      [2, "near", "Zurich", "CH", "blockAll"],
    ]);
    expect(loaded.route.plan?.exit.position).toBe(3);
    expect(loaded.route.lastDrop).toEqual(threeStageRoute.lastDrop);
  });

  it.each(["connected", "blocked", "disconnected"] as const)("総段数 1（出口だけ）で意図が %s の経路を保存し、再読み込みで同じ内容になる", (intent) => {
    const route: RouteRecord = {
      version: 1,
      intent,
      multiHop: false,
      stageCount: 1,
      spec: { exit: { locationId: "JP-tokyo" }, hops: [] },
      plan: { hops: [], exit: { position: 1, locationId: "JP-tokyo", provider: "adguardvpn", hopId: "exit", deviceId: "0a1b2c3d4e5", selection: "manual", onFailure: "blockAll" } },
    };
    saveRoute(route);
    const loaded = loadRoute();
    expect(loaded.warning).toBeUndefined();
    expect(loaded.route).toEqual(route);
  });

  it("入口を外して段数 1 になった多段の要求（多段のまま）を保存し、警告なしで読み込める", () => {
    const route: RouteRecord = { ...singleExitRoute("connected", { provider: "adguardvpn", deviceId: "0a1b2c3d4e5", locationId: "JP-tokyo" }), multiHop: true };
    saveRoute(route);
    const loaded = loadRoute();
    expect(loaded.warning).toBeUndefined();
    expect(loaded.route).toEqual(route);
  });

  it("保存していなければ、切断の経路として読み、警告は返さない", () => {
    const loaded = loadRoute();
    expect(loaded.route).toEqual({ version: 1, intent: "disconnected" });
    expect(loaded.warning).toBeUndefined();
  });

  it("後の保存は前の内容を置き換え、一時ファイルを残さない", () => {
    saveRoute(threeStageRoute);
    saveRoute({ version: 1, intent: "disconnected" });
    expect(loadRoute().route).toEqual({ version: 1, intent: "disconnected" });
    expect(readdirSync(join(dir, "multihop"))).toEqual(["route.json"]);
  });

  it("読めないファイルは切断として扱い、警告を返す", () => {
    saveRoute(threeStageRoute);
    writeFileSync(routeFile(), "{壊れた内容");
    const loaded = loadRoute();
    expect(loaded.route).toEqual({ version: 1, intent: "disconnected" });
    expect(loaded.warning).toEqual(expect.any(String));
  });

  it.each([
    ["版が違う", { version: 2, intent: "connected" }],
    ["意図が不明", { version: 1, intent: "unknown" }],
    ["段の提供元に any を含む", { version: 1, intent: "connected", spec: { exit: {}, hops: [{ selection: "random", hopId: "x", provider: "any", onFailure: "blockAll" }] } }],
  ])("形が合わないファイル（%s）は切断として扱い、警告を返す", (_label, content) => {
    mkdirSync(join(dir, "multihop"), { recursive: true });
    writeFileSync(routeFile(), JSON.stringify(content));
    const loaded = loadRoute();
    expect(loaded.route).toEqual({ version: 1, intent: "disconnected" });
    expect(loaded.warning).toEqual(expect.any(String));
  });

  it.each([
    ["接続なのに指定と計画が無い", { version: 1, intent: "connected" }],
    ["遮断なのに計画が無い", { ...threeStageRoute, plan: undefined }],
    ["段数が指定と合わない", { ...threeStageRoute, stageCount: 4 }],
    ["多段の要求と段数が合わない", { ...threeStageRoute, multiHop: false }],
    ["計画の段の並びが指定と合わない", { ...threeStageRoute, plan: { ...threeStageRoute.plan, hops: [threeStageRoute.plan?.hops[1], threeStageRoute.plan?.hops[0]] } }],
  ])("指定と計画が揃わない内容（%s）は切断として扱い、警告を返す", (_label, content) => {
    mkdirSync(join(dir, "multihop"), { recursive: true });
    writeFileSync(routeFile(), JSON.stringify(content));
    const loaded = loadRoute();
    expect(loaded.route).toEqual({ version: 1, intent: "disconnected" });
    expect(loaded.warning).toEqual(expect.any(String));
  });

  it("出口 1 段の接続・遮断の記録は、保存と読み込みで整合する（接続先の指定の有無で selection が変わる）", () => {
    saveRoute(singleExitRoute("connected", { provider: "adguardvpn", deviceId: "0a1b2c3d4e5", locationId: "JP-tokyo", name: "Tokyo", country: "JP" }));
    expect(loadRoute()).toEqual({
      route: {
        version: 1,
        intent: "connected",
        multiHop: false,
        stageCount: 1,
        spec: { exit: { provider: "adguardvpn", locationId: "JP-tokyo" }, hops: [] },
        plan: {
          hops: [],
          exit: { position: 1, locationId: "JP-tokyo", name: "Tokyo", country: "JP", provider: "adguardvpn", hopId: "exit", deviceId: "0a1b2c3d4e5", selection: "manual", onFailure: "blockAll" },
        },
      },
    });
    saveRoute(singleExitRoute("blocked", { provider: "adguardvpn", deviceId: "0a1b2c3d4e5" }));
    expect(loadRoute().route).toMatchObject({ intent: "blocked", spec: { exit: { provider: "adguardvpn" } }, plan: { exit: { selection: "random" } } });
    expect(loadRoute().route.spec?.exit.locationId).toBeUndefined();
  });

  it("旧形式の chain-status.json は読まず、切断として扱う", () => {
    mkdirSync(join(dir, "multihop"), { recursive: true });
    writeFileSync(join(dir, "multihop", "chain-status.json"), JSON.stringify({
      state: "connected",
      hops: [{ position: 1, locationId: "JP-tokyo", provider: "adguardvpn", selection: "manual", state: "connected", onFailure: "blockAll" }],
    }));
    const loaded = loadRoute();
    expect(loaded.route).toEqual({ version: 1, intent: "disconnected" });
    expect(loaded.warning).toBeUndefined();
  });
});
