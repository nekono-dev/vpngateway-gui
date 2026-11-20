// 責務: DeviceRegistry がデバイスごとの識別情報とログイン状態を永続化し、不変値を守ることを確かめる。
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DeviceRegistry } from "./device-registry.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function registry(): Promise<{ registry: DeviceRegistry; filePath: string }> {
  const directory = await mkdtemp(join(tmpdir(), "device-registry-"));
  directories.push(directory);
  const filePath = join(directory, "state", "devices.json");
  return { registry: new DeviceRegistry(filePath), filePath };
}

describe("DeviceRegistry", () => {
  it("同一 provider の複数デバイスを保持し、ログイン状態と登録値を再起動後も復元する", async () => {
    const { registry: first, filePath } = await registry();
    await first.register({ deviceId: "device-a", provider: "provider-a", mac: "02:00:00:00:00:01", volume: "vol-a", runnerSlot: "slot-a", runnerImage: "image-a", runnerNetwork: "net-a", dataPath: "/data" });
    await first.register({ deviceId: "device-b", provider: "provider-a", mac: "02:00:00:00:00:02", volume: "vol-b", runnerSlot: "slot-b", runnerImage: "image-b", runnerNetwork: "net-b", dataPath: "/data" });
    await first.setLoginState("device-a", "loggedIn");
    await first.setLoginState("device-b", "notLoggedIn");

    const restored = new DeviceRegistry(filePath);
    const records = await restored.list("provider-a");
    expect(records.map(({ deviceId, mac, volume, runnerSlot, runnerImage, runnerNetwork, dataPath, loginState }) => ({ deviceId, mac, volume, runnerSlot, runnerImage, runnerNetwork, dataPath, loginState }))).toEqual([
      { deviceId: "device-a", mac: "02:00:00:00:00:01", volume: "vol-a", runnerSlot: "slot-a", runnerImage: "image-a", runnerNetwork: "net-a", dataPath: "/data", loginState: "loggedIn" },
      { deviceId: "device-b", mac: "02:00:00:00:00:02", volume: "vol-b", runnerSlot: "slot-b", runnerImage: "image-b", runnerNetwork: "net-b", dataPath: "/data", loginState: "notLoggedIn" },
    ]);
  });

  it("登録後の MAC・volume の変更を拒否する", async () => {
    const { registry: store } = await registry();
    await store.register({ deviceId: "device-a", provider: "provider-a", mac: "02:00:00:00:00:01", volume: "vol-a", runnerSlot: "slot-a", runnerImage: "image-a", runnerNetwork: "net-a", dataPath: "/data" });
    await expect(store.register({ deviceId: "device-a", provider: "provider-a", mac: "02:00:00:00:00:03", volume: "vol-a", runnerSlot: "slot-a", runnerImage: "image-a", runnerNetwork: "net-a", dataPath: "/data" })).rejects.toThrow();
    await expect(store.register({ deviceId: "device-a", provider: "provider-a", mac: "02:00:00:00:00:01", volume: "vol-c", runnerSlot: "slot-a", runnerImage: "image-a", runnerNetwork: "net-a", dataPath: "/data" })).rejects.toThrow();
  });

  it("異なる deviceId で既存の runnerSlot を登録できない", async () => {
    const { registry: store } = await registry();
    await store.register({ deviceId: "device-a", provider: "provider-a", mac: "02:00:00:00:00:01", volume: "vol-a", runnerSlot: "slot-a", runnerImage: "image-a", runnerNetwork: "net-a", dataPath: "/data" });
    await expect(store.register({ deviceId: "device-b", provider: "provider-a", mac: "02:00:00:00:00:02", volume: "vol-b", runnerSlot: "slot-a", runnerImage: "image-a", runnerNetwork: "net-a", dataPath: "/data" })).rejects.toThrow();
  });
});
