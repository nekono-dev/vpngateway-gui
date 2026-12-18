// 責務: 起動時の出口の準備と HTTP の入口の API が、同じ登録（devices.json の内容）を共有することを確かめる。別々に登録を持つと、入口の登録が出口の登録を上書きして消すため、その回帰を防ぐ。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "chain-devices-shared-"));
process.env.VENDORS_DIR = join(import.meta.dirname, "../../../vendors");
process.env.ENABLED_PROVIDERS = "adguardvpn";
process.env.STATE_DIR = dir;
process.env.AUDIT_LOG_FILE = join(dir, "audit.log");

// 段コンテナの依頼の口を偽物にする（常に配置できたとする）。本番の依頼の置き場は試験で使えないため。
const { fakeSlot } = vi.hoisted(() => ({
  fakeSlot: { place: async () => ({ status: "done" as const }), remove: async () => ({ status: "done" as const }) },
}));
vi.mock("../multihop/device-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../multihop/device-service.js")>()),
  productionSlotRequest: () => fakeSlot,
}));

const { buildApp } = await import("../app.js");
const { withAuthenticatedInject } = await import("../auth/test-support.js");
const { createProductionDeviceService } = await import("../multihop/device-wiring.js");
const { deviceIdFor } = await import("../multihop/device-service.js");

const exitId = deviceIdFor({ provider: "adguardvpn", role: "exit" });

describe("起動時の出口の準備と HTTP の入口の API の登録の共有", () => {
  beforeEach(() => {
    rmSync(join(dir, "devices.json"), { force: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("HTTP の一覧を出口の登録の前に読み、出口を登録してから入口を準備しても、出口は一覧に残る", async () => {
    const app = withAuthenticatedInject(buildApp({ logger: false }));
    expect((await app.inject({ method: "GET", url: "/v1/connection/chain/devices" })).json()).toEqual([]);

    // main.ts と同じ呼び出し（起動時の出口の準備）。
    await createProductionDeviceService().prepareExits();
    const prepared = await app.inject({
      method: "POST",
      url: "/v1/connection/chain/devices",
      payload: { provider: "adguardvpn", hopId: "hop-1" },
    });
    expect(prepared.statusCode).toBe(200);

    const list = (await app.inject({ method: "GET", url: "/v1/connection/chain/devices" })).json() as Array<{ deviceId: string }>;
    expect(list.map((device) => device.deviceId).sort()).toEqual([exitId, deviceIdFor({ provider: "adguardvpn", role: "hop", hopId: "hop-1" })].sort());
    await app.close();
  });
});
