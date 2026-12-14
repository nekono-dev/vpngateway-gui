// 責務: DeviceRegistry がデバイスの識別の項目を永続化し、登録後の変更を拒否することを確かめる。
import { mkdtemp, readFile, rm } from "node:fs/promises";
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

const exitA = { deviceId: "0a1b2c3d4e5", provider: "provider-a", role: "exit" as const, hopId: "exit", mac: "02:00:00:00:00:01" };
const hopA = { deviceId: "1f2e3d4c5b6", provider: "provider-a", role: "hop" as const, hopId: "hop-1", mac: "02:00:00:00:00:02" };

describe("DeviceRegistry", () => {
  it("識別の項目だけを保存し、再起動後も同じ内容を復元する", async () => {
    const { registry: first, filePath } = await registry();
    await first.register(exitA);
    await first.register(hopA);

    const restored = new DeviceRegistry(filePath);
    expect(await restored.list("provider-a")).toEqual([{ ...exitA }, { ...hopA }]);
    expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual([{ ...exitA }, { ...hopA }]);
  });

  it("同じ内容の再登録は既存の記録を返し、件数を増やさない", async () => {
    const { registry: store } = await registry();
    await store.register(exitA);
    await expect(store.register(exitA)).resolves.toEqual(exitA);
    expect(await store.list()).toHaveLength(1);
  });

  it("登録後の MAC・提供元・役割・段の名前の変更を拒否する", async () => {
    const { registry: store } = await registry();
    await store.register(hopA);
    await expect(store.register({ ...hopA, mac: "02:00:00:00:00:03" })).rejects.toThrow();
    await expect(store.register({ ...hopA, provider: "provider-b" })).rejects.toThrow();
    await expect(store.register({ ...hopA, role: "exit" })).rejects.toThrow("役割");
    await expect(store.register({ ...hopA, hopId: "hop-2" })).rejects.toThrow();
  });

  it("別のデバイスに既存の MAC を登録できない", async () => {
    const { registry: store } = await registry();
    await store.register(exitA);
    await expect(store.register({ ...hopA, mac: exitA.mac })).rejects.toThrow("MAC");
  });

  it("役割に exit と hop 以外の値を受け付けない", async () => {
    const { registry: store } = await registry();
    await expect(store.register({ ...exitA, role: "standby" as unknown as "hop" })).rejects.toThrow("役割");
  });
});
