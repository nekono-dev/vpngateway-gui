// 責務: DeviceService がデバイスの番号と MAC を決めて登録し、出口の待機の依頼を出し、準備できないときはホスト準備の案内を返すことを確かめる。
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeviceRegistry } from "./device-registry.js";
import { DeviceService, deviceIdFor, macFor, type PrepareResult } from "./device-service.js";
import { SlotRequest } from "./slot-request.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function workdir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "device-service-"));
  directories.push(directory);
  return directory;
}

function serviceWith(place: (input: unknown) => Promise<unknown>, providerIds: string[], directory: string): DeviceService {
  return new DeviceService({
    registry: new DeviceRegistry(join(directory, "devices.json")),
    slot: { place } as unknown as SlotRequest,
    providerIds: () => providerIds,
    findProvider: () => undefined,
    session: {} as never,
    usedDeviceIds: () => new Set<string>(),
    exclusive: async (task) => task(),
    fetchCandidates: async () => [],
  });
}

describe("デバイスの番号と MAC", () => {
  it("同じ指定には同じ番号と MAC を返し、別の提供元や別の段には別の番号を返す", () => {
    const exitA = deviceIdFor({ provider: "provider-a", role: "exit" });
    expect(deviceIdFor({ provider: "provider-a", role: "exit" })).toBe(exitA);
    expect(exitA).toMatch(/^[0-9a-f]{11}$/);
    expect(macFor(exitA)).toBe(macFor(exitA));
    expect(macFor(exitA)).toMatch(/^02(:[0-9a-f]{2}){5}$/);

    const hopA1 = deviceIdFor({ provider: "provider-a", role: "hop", hopId: "hop-1" });
    const hopA2 = deviceIdFor({ provider: "provider-a", role: "hop", hopId: "hop-2" });
    const exitB = deviceIdFor({ provider: "provider-b", role: "exit" });
    expect(new Set([exitA, hopA1, hopA2, exitB]).size).toBe(4);
    expect(new Set([exitA, hopA1, hopA2, exitB].map(macFor)).size).toBe(4);
  });
});

describe("DeviceService の登録", () => {
  it("同じ指定は、何度呼んでも同じ番号と MAC の 1 件として登録される", async () => {
    const directory = await workdir();
    const service = serviceWith(vi.fn(), ["provider-a"], directory);
    const first = await service.ensureDevice({ provider: "provider-a", role: "hop", hopId: "hop-1" });
    const second = await service.ensureDevice({ provider: "provider-a", role: "hop", hopId: "hop-1" });
    expect(second).toEqual(first);
    expect(first).toEqual({
      deviceId: deviceIdFor({ provider: "provider-a", role: "hop", hopId: "hop-1" }),
      provider: "provider-a",
      role: "hop",
      hopId: "hop-1",
      mac: macFor(first.deviceId),
    });
    expect(await new DeviceRegistry(join(directory, "devices.json")).list()).toHaveLength(1);
  });

  it("同じ提供元の出口と入口は別のデバイスとして登録される", async () => {
    const directory = await workdir();
    const service = serviceWith(vi.fn(), ["provider-a"], directory);
    const exit = await service.ensureDevice({ provider: "provider-a", role: "exit" });
    const hop = await service.ensureDevice({ provider: "provider-a", role: "hop", hopId: "hop-1" });
    expect(exit.deviceId).not.toBe(hop.deviceId);
    expect(exit.mac).not.toBe(hop.mac);
  });
});

describe("出口の待機の準備", () => {
  it("有効な全提供元の出口を登録し、各出口に待機（配置の指定なし）の依頼を出す", async () => {
    const directory = await workdir();
    const place = vi.fn(async (_input: unknown) => ({ status: "done" as const }));
    const service = serviceWith(place, ["provider-a", "provider-b"], directory);

    const results = await service.prepareExits();

    expect(results).toEqual([
      { provider: "provider-a", status: "ready" },
      { provider: "provider-b", status: "ready" },
    ]);
    expect(place).toHaveBeenCalledTimes(2);
    for (const [index, provider] of ["provider-a", "provider-b"].entries()) {
      const input = place.mock.calls[index]?.[0] as Record<string, unknown>;
      expect(input).toEqual({
        requestId: expect.stringMatching(/^[A-Za-z0-9_-]{1,128}$/),
        deviceId: deviceIdFor({ provider, role: "exit" }),
        provider,
        role: "exit",
        mac: macFor(deviceIdFor({ provider, role: "exit" })),
      });
      expect(input).not.toHaveProperty("placement");
    }
  });

  it("依頼の書き込みが例外になっても案内を返し、残りの提供元の準備を続ける", async () => {
    const directory = await workdir();
    const place = vi.fn(async (input: unknown) => {
      if ((input as { provider: string }).provider === "provider-a") throw new Error("EACCES: 依頼の置き場に書けません");
      return { status: "done" as const };
    });
    const service = serviceWith(place, ["provider-a", "provider-b"], directory);

    const results = await service.prepareExits();

    expect(results).toEqual([
      { provider: "provider-a", status: "host_not_prepared", guidance: expect.stringContaining("ホスト準備") },
      { provider: "provider-b", status: "ready" },
    ]);
    expect(place).toHaveBeenCalledTimes(2);
  });

  it("準備できない出口にはホスト準備の案内を返す", async () => {
    const directory = await workdir();
    const place = vi.fn(async () => ({ status: "failed" as const, error: "docker が見つかりません" }));
    const service = serviceWith(place, ["provider-a"], directory);

    const results: PrepareResult[] = await service.prepareExits();

    expect(results).toEqual([
      { provider: "provider-a", status: "host_not_prepared", guidance: expect.stringContaining("ホスト準備") },
    ]);
  });

  it("実際の依頼の置き場に配置の依頼の形で書かれ、応答を受け取ると準備済みになる", async () => {
    const directory = await workdir();
    const requests = join(directory, "requests");
    const responses = join(directory, "responses");
    const slot = new SlotRequest(requests, responses, {
      intervalMs: 1,
      timeoutMs: 1_000,
      // 待ちの間に、常駐処理の役を演じて成功の応答を置く。
      sleep: async () => {
        const [file] = await readdir(requests);
        if (file === undefined) return;
        const request = JSON.parse(await readFile(join(requests, file), "utf8")) as { requestId: string };
        await mkdir(responses, { recursive: true });
        await writeFile(join(responses, `${request.requestId}.json`), JSON.stringify({ requestId: request.requestId, ok: true }));
      },
    });
    const service = new DeviceService({ registry: new DeviceRegistry(join(directory, "devices.json")), slot, providerIds: () => ["provider-a"], findProvider: () => undefined, session: {} as never, usedDeviceIds: () => new Set<string>(), exclusive: async (task) => task(), fetchCandidates: async () => [] });

    expect(await service.prepareExits()).toEqual([{ provider: "provider-a", status: "ready" }]);
    const [file] = await readdir(requests);
    const request = JSON.parse(await readFile(join(requests, file as string), "utf8")) as Record<string, unknown>;
    expect(request).toEqual({
      requestId: expect.any(String),
      action: "ensure",
      deviceId: deviceIdFor({ provider: "provider-a", role: "exit" }),
      provider: "provider-a",
      role: "exit",
      mac: macFor(deviceIdFor({ provider: "provider-a", role: "exit" })),
    });
  });
});
