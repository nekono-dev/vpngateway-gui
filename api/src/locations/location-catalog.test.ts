// 責務: 多段接続用の候補一覧に ping・Score を付け、Score のキャッシュを更新時刻で再利用することを確かめる。
import { mkdtempSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Provider } from "../providers/provider-registry.js";

const { fetchLocationsMock } = vi.hoisted(() => ({ fetchLocationsMock: vi.fn() }));
vi.mock("./location-fetcher.js", () => ({ fetchLocations: fetchLocationsMock }));

const { buildLocationCatalog, resetLocationCatalogCacheForTest } = await import("./location-catalog.js");
const { deviceIdFor } = await import("../multihop/device-service.js");

let root = "";
const originalCacheDir = process.env.PROVIDER_CACHE_DIR;
afterEach(() => {
  vi.clearAllMocks();
  resetLocationCatalogCacheForTest();
  if (root) rmSync(root, { recursive: true, force: true });
  if (originalCacheDir === undefined) delete process.env.PROVIDER_CACHE_DIR;
  else process.env.PROVIDER_CACHE_DIR = originalCacheDir;
  root = "";
});

function provider(id: string, hopSelection?: Provider["profile"]["hopSelection"]): Provider {
  return {
    id,
    displayName: id,
    profile: {
      vendor: id,
      binary: id,
      outputFormat: "text",
      loginMethod: "credentials",
      actions: { disconnect: { argv: [], placeholders: {}, timeoutMs: 1000 } },
      ...(hopSelection === undefined ? {} : { hopSelection }),
    } as unknown as Provider["profile"],
  };
}

function location(id: string, country: string, city: string, pingMs?: number) {
  return { id, country, countryName: country, city, connectName: city, ...(pingMs === undefined ? {} : { pingMs }) };
}

describe("buildLocationCatalog", () => {
  it("提供元ごとの候補に ping と宣言済みキャッシュの Score を付け、空の提供元も含める", async () => {
    root = mkdtempSync(join(tmpdir(), "location-catalog-"));
    const dir = join(root, "cache", "provider-a", "VPN");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "serverlist.json"), JSON.stringify({ Servers: [
      { Country: "JP", City: "Tokyo", Score: 7 },
      { Country: "US", City: "Seattle", Score: 3 },
    ] }));
    process.env.PROVIDER_CACHE_DIR = join(root, "cache");
    fetchLocationsMock.mockImplementation(async (p: Provider) => p.id === "provider-a"
      ? [location("jp-tokyo", "jp", "Tokyo"), location("us-seattle", "us", "Seattle")]
      : p.id === "provider-b" ? [location("fr-paris", "fr", "Paris", 11)] : []);

    const catalog = await buildLocationCatalog([
      provider("provider-a", { source: "cacheFile", value: "Score", direction: "min", file: "VPN/serverlist.json", list: "Servers", country: "Country", city: "City" }),
      provider("provider-b", { source: "listLocations", value: "ping", direction: "min" }),
      provider("provider-c", { source: "listLocations", value: "ping", direction: "min" }),
    ]);

    expect(catalog).toEqual({
      "provider-a": [
        { locationId: "jp-tokyo", provider: "provider-a", values: { Score: 7 } },
        { locationId: "us-seattle", provider: "provider-a", values: { Score: 3 } },
      ],
      "provider-b": [{ locationId: "fr-paris", provider: "provider-b", values: { ping: 11 } }],
      "provider-c": [],
    });
    expect(fetchLocationsMock).toHaveBeenCalledTimes(3);
  });

  it("一覧は、各提供元の出口デバイスの番号で取得する", async () => {
    fetchLocationsMock.mockResolvedValue([]);
    await buildLocationCatalog([provider("provider-a")]);
    expect(fetchLocationsMock).toHaveBeenCalledWith(expect.objectContaining({ id: "provider-a" }), deviceIdFor({ provider: "provider-a", role: "exit" }));
  });

  it("キャッシュファイルの更新時刻が変わるまで Score のファイルを読み直さない", async () => {
    root = mkdtempSync(join(tmpdir(), "location-catalog-"));
    const dir = join(root, "cache", "provider-a", "VPN");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "serverlist.json");
    writeFileSync(file, JSON.stringify({ Servers: [{ Country: "JP", City: "Tokyo", Score: 7 }] }));
    const fixedTime = new Date("2026-01-01T00:00:00.000Z");
    utimesSync(file, fixedTime, fixedTime);
    const originalTime = statSync(file).mtime;
    process.env.PROVIDER_CACHE_DIR = join(root, "cache");
    fetchLocationsMock.mockResolvedValue([location("jp-tokyo", "jp", "Tokyo")]);
    const providers = [provider("provider-a", { source: "cacheFile", value: "Score", direction: "min", file: "VPN/serverlist.json", list: "Servers", country: "Country", city: "City" })];

    expect(await buildLocationCatalog(providers)).toMatchObject({ "provider-a": [{ values: { Score: 7 } }] });
    writeFileSync(file, JSON.stringify({ Servers: [{ Country: "JP", City: "Tokyo", Score: 2 }] }));
    utimesSync(file, originalTime, originalTime);
    expect(await buildLocationCatalog(providers)).toMatchObject({ "provider-a": [{ values: { Score: 7 } }] });
    utimesSync(file, new Date(), new Date(Date.now() + 2000));
    expect(await buildLocationCatalog(providers)).toMatchObject({ "provider-a": [{ values: { Score: 2 } }] });
  });

  it("Score が欠落または不正な候補を値なしとして返し、構造不正はエラーにする", async () => {
    root = mkdtempSync(join(tmpdir(), "location-catalog-"));
    const dir = join(root, "cache", "provider-a", "VPN");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "serverlist.json");
    writeFileSync(file, JSON.stringify({ Servers: [
      { Country: "JP", City: "Tokyo", Score: 7 },
      { Country: "US", City: "Seattle" },
      { Country: "FR", City: "Paris", Score: "bad" },
    ] }));
    process.env.PROVIDER_CACHE_DIR = join(root, "cache");
    fetchLocationsMock.mockResolvedValue([
      location("jp-tokyo", "jp", "Tokyo"), location("us-seattle", "us", "Seattle"), location("fr-paris", "fr", "Paris"),
    ]);
    const providers = [provider("provider-a", { source: "cacheFile", value: "Score", direction: "min", file: "VPN/serverlist.json", list: "Servers", country: "Country", city: "City" })];
    expect(await buildLocationCatalog(providers)).toMatchObject({ "provider-a": [
      { values: { Score: 7 } }, { values: {} }, { values: {} },
    ] });
    writeFileSync(file, JSON.stringify({ Servers: { invalid: true } }));
    utimesSync(file, new Date(), new Date(Date.now() + 2000));
    await expect(buildLocationCatalog(providers)).rejects.toThrow(/invalid.*list|list.*invalid/i);
  });
});
