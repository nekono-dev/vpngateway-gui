// 責務: DeviceService の入口デバイスの準備・一覧・ログイン操作・削除を確かめる。準備は待機で依頼し、削除はログアウトしてから行い、使用中と出口は拒否することを、偽の常駐処理・偽のセッションで確かめる。

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Provider } from "../providers/provider-registry.js";
import { DeviceRegistry } from "./device-registry.js";
import { DeviceError, DeviceService, deviceIdFor, macFor, type SessionPort } from "./device-service.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function workdir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "device-service-ops-"));
  directories.push(directory);
  return directory;
}

const provider = { id: "provider-a", profile: { loginMethod: "deviceUrl" } } as unknown as Provider;

interface Harness {
  service: DeviceService;
  log: string[];
  place: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
  session: { [K in keyof SessionPort]: ReturnType<typeof vi.fn> };
  exclusive: ReturnType<typeof vi.fn>;
  registry: DeviceRegistry;
  inUse: Set<string>;
}

// 常駐処理の応答（既定は成功）と、セッションの応答を差し替えられる偽の口を作る。呼び出しの順は log に残す。
function harness(directory: string, options: { placeResult?: unknown; removeResult?: unknown; logoutError?: Error; removeThrows?: Error } = {}): Harness {
  const log: string[] = [];
  const place = vi.fn(async (input: { deviceId: string }) => {
    log.push(`place:${input.deviceId}`);
    return options.placeResult ?? { status: "done" };
  });
  const remove = vi.fn(async (input: { deviceId: string }) => {
    log.push(`remove:${input.deviceId}`);
    if (options.removeThrows) throw options.removeThrows;
    return options.removeResult ?? { status: "done" };
  });
  const session = {
    status: vi.fn(async () => {
      log.push("status");
      return { loggedIn: true };
    }),
    login: vi.fn(async () => {
      log.push("login");
      return { message: "ログインしました。" };
    }),
    logout: vi.fn(async () => {
      log.push("logout");
      if (options.logoutError) throw options.logoutError;
      return { message: "ログアウトしました。" };
    }),
  };
  const exclusive = vi.fn(<T,>(task: () => Promise<T>): Promise<T> => task());
  const registry = new DeviceRegistry(join(directory, "devices.json"));
  const inUse = new Set<string>();
  const service = new DeviceService({
    registry,
    slot: { place, remove } as never,
    providerIds: () => ["provider-a"],
    findProvider: (id) => (id === "provider-a" ? provider : undefined),
    session: session as unknown as SessionPort,
    usedDeviceIds: () => inUse,
    exclusive: exclusive as never,
    fetchCandidates: async () => [],
  });
  return { service, log, place, remove, session, exclusive, registry, inUse };
}

const hop = { provider: "provider-a", role: "hop", hopId: "hop-1" } as const;
const hopId = deviceIdFor(hop);
const exitId = deviceIdFor({ provider: "provider-a", role: "exit" });

async function expectDeviceError(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(DeviceError);
  expect((error as DeviceError).code).toBe(code);
}

describe("入口デバイスの準備（prepareHop）", () => {
  it("同じ段の名前と提供元は同じ結果になり、待機（配置の指定なし）で準備する", async () => {
    const directory = await workdir();
    const h = harness(directory);

    const first = await h.service.prepareHop({ provider: "provider-a", hopId: "hop-1" });
    const second = await h.service.prepareHop({ provider: "provider-a", hopId: "hop-1" });

    expect(first).toEqual({ status: "ready", device: expect.objectContaining({ deviceId: hopId, role: "hop", hopId: "hop-1" }) });
    expect(second).toEqual(first);
    expect(h.place).toHaveBeenCalledTimes(2);
    // 待機の依頼には placement を付けない（外の網に直接つながる配置にする）。
    expect(h.place.mock.calls[0]?.[0]).not.toHaveProperty("placement");
    expect(h.place.mock.calls[0]?.[0]).toMatchObject({ deviceId: hopId, provider: "provider-a", role: "hop", mac: macFor(hopId) });
    expect(await h.registry.list()).toHaveLength(1);
    // 準備は routeQueue 相当の直列化の中で行う。
    expect(h.exclusive).toHaveBeenCalled();
  });

  it("常駐処理が完了を返さなければ、ホスト準備の案内を返す", async () => {
    const directory = await workdir();
    const h = harness(directory, { placeResult: { status: "failed", error: "x" } });
    const result = await h.service.prepareHop({ provider: "provider-a", hopId: "hop-1" });
    expect(result).toEqual({ status: "host_not_prepared", guidance: expect.stringContaining("ホスト準備") });
  });

  it("使用中の入口へ同じ指定を再送しても、待機へ置き直さず既存のデバイスを返す", async () => {
    const directory = await workdir();
    const h = harness(directory);
    await h.service.ensureDevice(hop);
    h.inUse.add(hopId);
    const result = await h.service.prepareHop({ provider: "provider-a", hopId: "hop-1" });
    expect(result).toEqual({ status: "ready", device: expect.objectContaining({ deviceId: hopId }) });
    expect(h.place).not.toHaveBeenCalled();
  });

  it("有効でない提供元は invalid として拒否し、依頼を出さない", async () => {
    const directory = await workdir();
    const h = harness(directory);
    await expectDeviceError(h.service.prepareHop({ provider: "provider-x", hopId: "hop-1" }), "invalid");
    expect(h.place).not.toHaveBeenCalled();
  });
});

describe("出口の準備（prepareExits）", () => {
  it("出口の準備は段コンテナの操作と同じ順番待ちの中で行う", async () => {
    const directory = await workdir();
    const h = harness(directory);
    await h.service.prepareExits();
    expect(h.exclusive).toHaveBeenCalled();
    expect(await h.registry.get(exitId)).toBeDefined();
  });
});

describe("デバイスの一覧", () => {
  it("出口と入口を含む全デバイスを返す", async () => {
    const directory = await workdir();
    const h = harness(directory);
    await h.service.ensureDevice({ provider: "provider-a", role: "exit" });
    await h.service.prepareHop({ provider: "provider-a", hopId: "hop-1" });
    const list = await h.service.listDevices();
    expect(list.map((device) => device.deviceId).sort()).toEqual([exitId, hopId].sort());
  });
});

describe("デバイスのログイン操作", () => {
  it("存在しないデバイスは not_found として拒否する", async () => {
    const directory = await workdir();
    const h = harness(directory);
    await expectDeviceError(h.service.sessionStatus("000000000000"), "not_found");
    await expectDeviceError(h.service.login("000000000000", null), "not_found");
    await expectDeviceError(h.service.logout("000000000000"), "not_found");
  });

  it("ログインは、待機で配置し直してから対象のデバイスで実行する", async () => {
    const directory = await workdir();
    const h = harness(directory);
    await h.service.prepareHop({ provider: "provider-a", hopId: "hop-1" });
    h.log.length = 0;

    const result = await h.service.login(hopId, null);

    expect(result).toEqual({ message: "ログインしました。" });
    expect(h.log).toEqual([`place:${hopId}`, "login"]);
    expect(h.session.login).toHaveBeenCalledWith({ provider, deviceId: hopId }, null);
  });

  it("状態の確認は対象のデバイスで実行し、提供元と状態を返す", async () => {
    const directory = await workdir();
    const h = harness(directory);
    await h.service.prepareHop({ provider: "provider-a", hopId: "hop-1" });
    const result = await h.service.sessionStatus(hopId);
    expect(result).toEqual({ provider, info: { loggedIn: true } });
    expect(h.session.status).toHaveBeenCalledWith({ provider, deviceId: hopId });
  });

  it("使用中のデバイスへのログイン・ログアウトは in_use として拒否する", async () => {
    const directory = await workdir();
    const h = harness(directory);
    await h.service.prepareHop({ provider: "provider-a", hopId: "hop-1" });
    h.inUse.add(hopId);
    await expectDeviceError(h.service.login(hopId, null), "in_use");
    await expectDeviceError(h.service.logout(hopId), "in_use");
    expect(h.session.login).not.toHaveBeenCalled();
    expect(h.session.logout).not.toHaveBeenCalled();
  });

  it("準備できなければ、ログインを始めずに host_not_prepared として拒否する", async () => {
    const directory = await workdir();
    const h = harness(directory, { placeResult: { status: "timeout" } });
    await h.service.ensureDevice(hop);
    await expectDeviceError(h.service.login(hopId, null), "host_not_prepared");
    expect(h.session.login).not.toHaveBeenCalled();
  });
});

describe("デバイスの削除（removeDevice）", () => {
  it("出口は exit として拒否し、ログアウトしない", async () => {
    const directory = await workdir();
    const h = harness(directory);
    await h.service.ensureDevice({ provider: "provider-a", role: "exit" });
    await expectDeviceError(h.service.removeDevice(exitId), "exit");
    expect(h.session.logout).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  });

  it("使用中の入口は in_use として拒否し、ログアウトもしない", async () => {
    const directory = await workdir();
    const h = harness(directory);
    await h.service.prepareHop({ provider: "provider-a", hopId: "hop-1" });
    h.inUse.add(hopId);
    await expectDeviceError(h.service.removeDevice(hopId), "in_use");
    expect(h.session.logout).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
    expect(await h.registry.get(hopId)).toBeDefined();
  });

  it("ログアウトしてから容器を削除し、登録を消す", async () => {
    const directory = await workdir();
    const h = harness(directory);
    await h.service.prepareHop({ provider: "provider-a", hopId: "hop-1" });
    h.log.length = 0;

    await h.service.removeDevice(hopId);

    expect(h.log).toEqual(["logout", `remove:${hopId}`]);
    expect(await h.registry.get(hopId)).toBeUndefined();
  });

  it("ログアウトに失敗したら削除せず、登録も残す", async () => {
    const directory = await workdir();
    const h = harness(directory, { logoutError: new Error("logout failed") });
    await h.service.prepareHop({ provider: "provider-a", hopId: "hop-1" });
    await expectDeviceError(h.service.removeDevice(hopId), "logout_failed");
    expect(h.remove).not.toHaveBeenCalled();
    expect(await h.registry.get(hopId)).toBeDefined();
  });

  it("削除の依頼の書き込みが失敗したら remove_failed として拒否し、登録を残す", async () => {
    const directory = await workdir();
    const h = harness(directory, { removeThrows: new Error("EACCES") });
    await h.service.prepareHop({ provider: "provider-a", hopId: "hop-1" });
    await expectDeviceError(h.service.removeDevice(hopId), "remove_failed");
    expect(await h.registry.get(hopId)).toBeDefined();
  });

  it("容器の削除が完了しなければ remove_failed として拒否し、登録を残す", async () => {
    const directory = await workdir();
    const h = harness(directory, { removeResult: { status: "failed", error: "busy" } });
    await h.service.prepareHop({ provider: "provider-a", hopId: "hop-1" });
    await expectDeviceError(h.service.removeDevice(hopId), "remove_failed");
    expect(await h.registry.get(hopId)).toBeDefined();
  });

  it("存在しないデバイスは not_found として拒否する", async () => {
    const directory = await workdir();
    const h = harness(directory);
    await expectDeviceError(h.service.removeDevice("000000000000"), "not_found");
  });
});
