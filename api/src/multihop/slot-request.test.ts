// 責務: SlotRequest が hop を識別する依頼を原子的に置き、定間隔で応答と timeout を判定することを確かめる。
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SlotRequest } from "./slot-request.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function paths(): Promise<{ root: string; requests: string; responses: string }> {
  const root = await mkdtemp(join(tmpdir(), "slot-request-"));
  directories.push(root);
  return { root, requests: join(root, "requests"), responses: join(root, "responses") };
}

describe("SlotRequest", () => {
  it("hopId・position・deviceId を含む依頼を一時名から改名して置き、応答を返す", async () => {
    const dirs = await paths();
    let now = 0;
    const request = new SlotRequest(dirs.requests, dirs.responses, { now: () => now, sleep: async (milliseconds) => { now += milliseconds; } });
    const resultPromise = request.request({ requestId: "req-1", chainId: "chain-1", hopId: "hop-a", position: 2, deviceId: "device-a", provider: "provider-a", mac: "02:00:00:00:00:01", volume: "vol-a", runnerSlot: "slot-a", runnerImage: "image-a", runnerNetwork: "net-a", dataPath: "/data", createdAt: "2026-11-20T00:00:00Z" });
    const requestPath = join(dirs.requests, "req-1.json");
    let requestData: string | undefined;
    for (let attempt = 0; attempt < 20 && requestData === undefined; attempt += 1) {
      try { requestData = await readFile(requestPath, "utf8"); } catch { await new Promise((resolve) => setTimeout(resolve, 2)); }
    }
    expect(JSON.parse(requestData ?? "{}")).toMatchObject({ hopId: "hop-a", position: 2, deviceId: "device-a" });
    await import("node:fs/promises").then(({ mkdir, writeFile }) => mkdir(dirs.responses, { recursive: true }).then(() => writeFile(join(dirs.responses, "req-1.json"), JSON.stringify({ status: "done" }))));
    await expect(resultPromise).resolves.toEqual({ status: "done" });
  });

  it("1 秒間隔で確認し、注入した時間が 180 秒を超えると timeout を返す", async () => {
    const dirs = await paths();
    let now = 0;
    const intervals: number[] = [];
    const request = new SlotRequest(dirs.requests, dirs.responses, {
      now: () => now,
      sleep: async (milliseconds) => { intervals.push(milliseconds); now += milliseconds; },
    });
    const result = await request.request({ requestId: "req-timeout", chainId: "chain-1", hopId: "hop-a", position: 1, deviceId: "device-a", provider: "provider-a", mac: "02:00:00:00:00:01", volume: "vol-a", runnerSlot: "slot-a", runnerImage: "image-a", runnerNetwork: "net-a", dataPath: "/data", createdAt: "2026-11-20T00:00:00Z" });
    expect(result).toEqual({ status: "timeout" });
    expect(intervals.length).toBe(181);
    expect(intervals.every((interval) => interval === 1_000)).toBe(true);
    expect(now).toBe(181_000);
  });

  it.each(["../escape", "a/b", "a\\b", "x".repeat(129)])("危険または長すぎる requestId %s を拒否する", async (requestId) => {
    const dirs = await paths();
    const request = new SlotRequest(dirs.requests, dirs.responses);
    await expect(request.request({ requestId, chainId: "chain-1", hopId: "hop-a", position: 1, deviceId: "device-a", provider: "provider-a", mac: "mac", volume: "vol", runnerSlot: "slot", runnerImage: "image", runnerNetwork: "network", dataPath: "/data", createdAt: "now" })).rejects.toThrow();
  });

  it("同一 requestId の既存依頼を上書きせず拒否する", async () => {
    const dirs = await paths();
    const request = new SlotRequest(dirs.requests, dirs.responses);
    const input = { requestId: "duplicate", chainId: "chain-1", hopId: "hop-a", position: 1, deviceId: "device-a", provider: "provider-a", mac: "mac", volume: "vol", runnerSlot: "slot", runnerImage: "image", runnerNetwork: "network", dataPath: "/data", createdAt: "now" };
    const pending = request.request(input);
    const requestPath = join(dirs.requests, "duplicate.json");
    for (let attempt = 0; attempt < 20; attempt += 1) { try { await readFile(requestPath, "utf8"); break; } catch { await new Promise((resolve) => setTimeout(resolve, 2)); } }
    await expect(request.request(input)).rejects.toThrow();
    expect(JSON.parse(await readFile(requestPath, "utf8"))).toMatchObject(input);
    void pending;
  });
});
