// 責務: DeviceService が段ごとの接続先の候補を、その段のデバイスの番号で取得し、取得できない段を位置つきで返すことを確かめる。他の段や出口のログインは呼ばないことも確かめる。
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Provider } from "../providers/provider-registry.js";
import type { LocationCandidate } from "./hop-selector.js";
import { DeviceRegistry } from "./device-registry.js";
import { DeviceService, deviceIdFor, type SessionPort } from "./device-service.js";
import type { PlanInput } from "./chain-planner.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function providerNamed(id: string): Provider {
  return { id, displayName: id, profile: { vendor: id, binary: id } as unknown as Provider["profile"] };
}

const providers: Record<string, Provider> = { "provider-a": providerNamed("provider-a"), "provider-b": providerNamed("provider-b") };

interface Harness {
  service: DeviceService;
  fetchCandidates: ReturnType<typeof vi.fn>;
  session: { status: ReturnType<typeof vi.fn>; login: ReturnType<typeof vi.fn>; logout: ReturnType<typeof vi.fn> };
}

// 段のデバイスの取得を差し替えられる DeviceService を作る。既定の取得は、デバイスの番号を含む候補を 1 件返す。
async function harness(
  fetch?: (provider: Provider, deviceId: string) => Promise<LocationCandidate[]>,
  place: (request: { deviceId: string; placement?: unknown }) => Promise<{ status: string }> = async () => ({ status: "done" }),
): Promise<Harness> {
  const directory = await mkdtemp(join(tmpdir(), "device-candidates-"));
  directories.push(directory);
  const fetchCandidates = vi.fn(fetch ?? (async (provider: Provider, deviceId: string) => [
    { locationId: `${provider.id}-${deviceId}`, provider: provider.id, values: { ping: 5 } },
  ]));
  const session = { status: vi.fn(), login: vi.fn(), logout: vi.fn() };
  const service = new DeviceService({
    registry: new DeviceRegistry(join(directory, "devices.json")),
    slot: { place: vi.fn(place), remove: vi.fn() } as never,
    providerIds: () => Object.keys(providers),
    findProvider: (id) => providers[id],
    session: session as unknown as SessionPort,
    usedDeviceIds: () => new Set<string>(),
    exclusive: async (task) => task(),
    fetchCandidates,
  });
  return { service, fetchCandidates, session };
}

// 入口（provider-a の hop-1）と、出口の提供元（provider-b）を使う 2 段の指定。
const twoHops = {
  exitProvider: "provider-b",
  hops: [{ provider: "provider-a", hopId: "hop-1" }, { provider: "exit", hopId: "hop-2" }],
};

describe("DeviceService.hopCandidates（段ごとの候補）", () => {
  it("段ごとに、その段のデバイスの番号で候補を取得し、入口から順に返す（提供元 exit は出口の提供元）", async () => {
    const { service, fetchCandidates, session } = await harness();
    await service.ensureDevice({ provider: "provider-a", role: "hop", hopId: "hop-1" });
    await service.ensureDevice({ provider: "provider-b", role: "hop", hopId: "hop-2" });

    const result = await service.hopCandidates(twoHops);

    const hop1Id = deviceIdFor({ provider: "provider-a", role: "hop", hopId: "hop-1" });
    const hop2Id = deviceIdFor({ provider: "provider-b", role: "hop", hopId: "hop-2" });
    expect(result).toEqual({
      ok: true,
      value: [
        [{ locationId: `provider-a-${hop1Id}`, provider: "provider-a", values: { ping: 5 } }],
        [{ locationId: `provider-b-${hop2Id}`, provider: "provider-b", values: { ping: 5 } }],
      ],
    });
    expect(fetchCandidates).toHaveBeenCalledWith(providers["provider-a"], hop1Id);
    expect(fetchCandidates).toHaveBeenCalledWith(providers["provider-b"], hop2Id);
    // 他の段や出口のログインに依存しない。
    expect(session.status).not.toHaveBeenCalled();
    expect(session.login).not.toHaveBeenCalled();
  });

  it("未登録の段は、その位置（入口が 1）の device 失敗にし、後ろの段は取得しない", async () => {
    const { service, fetchCandidates } = await harness();
    await service.ensureDevice({ provider: "provider-a", role: "hop", hopId: "hop-1" });

    const result = await service.hopCandidates(twoHops);

    expect(result).toEqual({ ok: false, error: { position: 2, reason: "device" } });
    expect(fetchCandidates).toHaveBeenCalledTimes(1);
  });

  it("取得に失敗した段は、その位置の fetch 失敗にする", async () => {
    const { service } = await harness(async (provider) => {
      if (provider.id === "provider-a") throw new Error("list-locations command failed");
      return [];
    });
    await service.ensureDevice({ provider: "provider-a", role: "hop", hopId: "hop-1" });
    await service.ensureDevice({ provider: "provider-b", role: "hop", hopId: "hop-2" });

    expect(await service.hopCandidates(twoHops)).toEqual({ ok: false, error: { position: 1, reason: "fetch" } });
  });

  it("返す形は、計画器（planChain）の候補の入力と同じ（段ごとの候補の配列）", async () => {
    const { service } = await harness();
    await service.ensureDevice({ provider: "provider-a", role: "hop", hopId: "hop-1" });
    await service.ensureDevice({ provider: "provider-b", role: "hop", hopId: "hop-2" });

    const result = await service.hopCandidates(twoHops);
    if (!result.ok) throw new Error("候補の取得に失敗");
    const forPlanner: PlanInput["candidates"] = result.value;
    expect(forPlanner).toHaveLength(twoHops.hops.length);
  });

  it("候補の取得の前に、各段のデバイスを待機へ配置する（段ごとに、配置の依頼が取得より先）", async () => {
    const order: string[] = [];
    const { service } = await harness(
      async (provider, deviceId) => {
        order.push(`fetch:${deviceId}`);
        return [{ locationId: `${provider.id}-${deviceId}`, provider: provider.id, values: { ping: 5 } }];
      },
      async (request) => {
        order.push(`place:${request.deviceId}`);
        // 待機の依頼は配置の指定なし。
        expect(request.placement).toBeUndefined();
        return { status: "done" };
      },
    );
    await service.ensureDevice({ provider: "provider-a", role: "hop", hopId: "hop-1" });
    await service.ensureDevice({ provider: "provider-b", role: "hop", hopId: "hop-2" });
    const hop1Id = deviceIdFor({ provider: "provider-a", role: "hop", hopId: "hop-1" });
    const hop2Id = deviceIdFor({ provider: "provider-b", role: "hop", hopId: "hop-2" });

    await service.hopCandidates(twoHops);

    expect(order).toEqual([`place:${hop1Id}`, `fetch:${hop1Id}`, `place:${hop2Id}`, `fetch:${hop2Id}`]);
  });

  it("待機への配置に失敗した段は、その位置の fetch 失敗にし、その段の候補は取得しない", async () => {
    const { service, fetchCandidates } = await harness(undefined, async () => ({ status: "failed" }));
    await service.ensureDevice({ provider: "provider-a", role: "hop", hopId: "hop-1" });
    await service.ensureDevice({ provider: "provider-b", role: "hop", hopId: "hop-2" });

    expect(await service.hopCandidates(twoHops)).toEqual({ ok: false, error: { position: 1, reason: "fetch" } });
    expect(fetchCandidates).not.toHaveBeenCalled();
  });
});
