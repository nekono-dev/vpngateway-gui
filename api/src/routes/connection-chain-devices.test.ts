// 責務: 経路のデバイス API（準備・一覧・ログイン操作・削除）の HTTP の応答と拒否（存在しない、使用中、出口、準備できない）を、偽の常駐処理と偽のセッションで確かめる。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildApp } from "../app.js";
import { withAuthenticatedInject } from "../auth/test-support.js";
import type { Provider } from "../providers/provider-registry.js";
import { DeviceRegistry } from "../multihop/device-registry.js";
import { DeviceService, deviceIdFor, type SessionPort } from "../multihop/device-service.js";

const provider = { id: "provider-a", profile: { loginMethod: "deviceUrl" } } as unknown as Provider;
const hopId = deviceIdFor({ provider: "provider-a", role: "hop", hopId: "hop-1" });
const exitId = deviceIdFor({ provider: "provider-a", role: "exit" });
const dirs: string[] = [];

// 偽の口で DeviceService を作る。使用中の段は inUse で、ログアウトの失敗は logoutFails で差し替える。
function serviceWith(options: { placed?: boolean; inUse?: string[]; logoutFails?: boolean } = {}): DeviceService {
  const directory = mkdtempSync(join(tmpdir(), "chain-devices-route-"));
  dirs.push(directory);
  const session: SessionPort = {
    status: vi.fn(async () => ({ loggedIn: true })),
    login: vi.fn(async () => ({ message: "ログインしました。" })),
    logout: vi.fn(async () => {
      if (options.logoutFails) throw new Error("logout failed");
      return { message: "ログアウトしました。" };
    }),
  };
  return new DeviceService({
    registry: new DeviceRegistry(join(directory, "devices.json")),
    slot: {
      place: vi.fn(async () => (options.placed === false ? { status: "timeout" } : { status: "done" })),
      remove: vi.fn(async () => ({ status: "done" })),
    } as never,
    providerIds: () => ["provider-a"],
    findProvider: (id) => (id === "provider-a" ? provider : undefined),
    session,
    usedDeviceIds: () => new Set(options.inUse ?? []),
    exclusive: async (task) => task(),
    fetchCandidates: async () => [],
  });
}

function appWith(devices: DeviceService) {
  return withAuthenticatedInject(buildApp({ logger: false, chainDevices: devices }));
}

describe("connection chain devices route", () => {
  beforeEach(() => {
    process.env.STATE_DIR = mkdtempSync(join(tmpdir(), "chain-devices-state-"));
    dirs.push(process.env.STATE_DIR);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    delete process.env.STATE_DIR;
  });

  it("認証なしは拒否する", async () => {
    const app = buildApp({ logger: false, chainDevices: serviceWith() });
    expect((await app.inject({ method: "GET", url: "/v1/connection/chain/devices" })).statusCode).toBe(401);
    await app.close();
  });

  it("入口の準備は同じ指定で同じ結果を返し、不正な指定は 400、準備できなければ 502", async () => {
    const app = appWith(serviceWith());
    const body = { provider: "provider-a", hopId: "hop-1" };
    const first = await app.inject({ method: "POST", url: "/v1/connection/chain/devices", payload: body });
    const second = await app.inject({ method: "POST", url: "/v1/connection/chain/devices", payload: body });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ deviceId: hopId, provider: "provider-a", role: "hop", hopId: "hop-1" });
    expect(second.json()).toEqual(first.json());

    const exitName = await app.inject({ method: "POST", url: "/v1/connection/chain/devices", payload: { provider: "provider-a", hopId: "exit" } });
    expect(exitName.statusCode).toBe(400);
    const unknownProvider = await app.inject({ method: "POST", url: "/v1/connection/chain/devices", payload: { provider: "provider-x", hopId: "hop-2" } });
    expect(unknownProvider.statusCode).toBe(400);
    await app.close();

    const notPrepared = appWith(serviceWith({ placed: false }));
    const response = await notPrepared.inject({ method: "POST", url: "/v1/connection/chain/devices", payload: body });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({ error: "host_not_prepared" });
    await notPrepared.close();
  });

  it("一覧は出口と入口を返す", async () => {
    const devices = serviceWith();
    await devices.ensureDevice({ provider: "provider-a", role: "exit" });
    await devices.prepareHop({ provider: "provider-a", hopId: "hop-1" });
    const app = appWith(devices);
    const response = await app.inject({ method: "GET", url: "/v1/connection/chain/devices" });
    expect(response.statusCode).toBe(200);
    expect(response.json().map((device: { deviceId: string }) => device.deviceId).sort()).toEqual([exitId, hopId].sort());
    await app.close();
  });

  it("ログイン・確認・ログアウトは /v1/session と同じ形の応答を返し、存在しないデバイスは 404", async () => {
    const devices = serviceWith();
    await devices.prepareHop({ provider: "provider-a", hopId: "hop-1" });
    const app = appWith(devices);

    const status = await app.inject({ method: "GET", url: `/v1/connection/chain/devices/${hopId}/session` });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual({ loginMethod: "deviceUrl", loggedIn: true });

    const login = await app.inject({ method: "POST", url: `/v1/connection/chain/devices/${hopId}/session` });
    expect(login.statusCode).toBe(200);
    expect(login.json()).toEqual({ message: "ログインしました。" });

    const logout = await app.inject({ method: "DELETE", url: `/v1/connection/chain/devices/${hopId}/session` });
    expect(logout.statusCode).toBe(200);
    expect(logout.json()).toEqual({ message: "ログアウトしました。" });

    const missing = await app.inject({ method: "GET", url: "/v1/connection/chain/devices/000000000000/session" });
    expect(missing.statusCode).toBe(404);
    await app.close();
  });

  it("削除は、出口・使用中・存在しない段を拒否し、入口はログアウトしてから消す", async () => {
    // 使用中の判定は経路の保存を読む。準備の後に使用中にして、接続中の経路が段を使っている状態を作る。
    const inUse: string[] = [];
    const devices = serviceWith({ inUse });
    await devices.ensureDevice({ provider: "provider-a", role: "exit" });
    await devices.prepareHop({ provider: "provider-a", hopId: "hop-1" });
    inUse.push(hopId);
    const app = appWith(devices);

    expect((await app.inject({ method: "DELETE", url: `/v1/connection/chain/devices/${exitId}` })).statusCode).toBe(409);
    expect((await app.inject({ method: "DELETE", url: `/v1/connection/chain/devices/${hopId}` })).statusCode).toBe(409);
    expect((await app.inject({ method: "DELETE", url: "/v1/connection/chain/devices/000000000000" })).statusCode).toBe(404);
    await app.close();

    const free = serviceWith();
    await free.prepareHop({ provider: "provider-a", hopId: "hop-1" });
    const freeApp = appWith(free);
    const removed = await freeApp.inject({ method: "DELETE", url: `/v1/connection/chain/devices/${hopId}` });
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({ deviceId: hopId });
    expect((await freeApp.inject({ method: "GET", url: "/v1/connection/chain/devices" })).json()).toEqual([]);
    await freeApp.close();
  });

  it("ログアウトに失敗した段は 502 で拒否し、登録を残す", async () => {
    const devices = serviceWith({ logoutFails: true });
    await devices.prepareHop({ provider: "provider-a", hopId: "hop-1" });
    const app = appWith(devices);
    const response = await app.inject({ method: "DELETE", url: `/v1/connection/chain/devices/${hopId}` });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({ error: "logout_failed" });
    expect((await app.inject({ method: "GET", url: "/v1/connection/chain/devices" })).json()).toHaveLength(1);
    await app.close();
  });
});
