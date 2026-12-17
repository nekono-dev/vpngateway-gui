// 責務: 多段接続用の候補一覧に ping・Score を付け、Score のキャッシュを更新時刻で再利用することを確かめる。
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Provider } from "../providers/provider-registry.js";

const { fetchLocationsMock, readStageCacheFileMock } = vi.hoisted(() => ({ fetchLocationsMock: vi.fn(), readStageCacheFileMock: vi.fn() }));
vi.mock("./location-fetcher.js", () => ({ fetchLocations: fetchLocationsMock }));
vi.mock("../proxy-client/proxy-client.js", () => ({ readStageCacheFile: readStageCacheFileMock }));

const { buildLocationCatalog, fetchHopCandidates, resetLocationCatalogCacheForTest } = await import("./location-catalog.js");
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

describe("fetchHopCandidates（段のデバイスから候補を取る）", () => {
  const hopDeviceId = "0123456789a";
  const scoreDeclaration = { source: "cacheFile", value: "Score", direction: "min", file: "VPN/serverlist.json", list: "Servers", country: "Country", city: "City" } as const;

  it("一覧コマンドの値（ping）を、その段のデバイスで取得し、キャッシュは読まない", async () => {
    fetchLocationsMock.mockResolvedValue([location("jp-tokyo", "jp", "Tokyo", 12)]);
    const candidates = await fetchHopCandidates(provider("provider-b", { source: "listLocations", value: "ping", direction: "min" }), hopDeviceId);
    expect(fetchLocationsMock).toHaveBeenCalledWith(expect.objectContaining({ id: "provider-b" }), hopDeviceId);
    expect(candidates).toEqual([{ locationId: "jp-tokyo", provider: "provider-b", values: { ping: 12 } }]);
    expect(readStageCacheFileMock).not.toHaveBeenCalled();
  });

  it("Score は、その段のコンテナのキャッシュを読んで付け、候補の一覧は段のデバイスから取る", async () => {
    fetchLocationsMock.mockResolvedValue([location("jp-tokyo", "jp", "Tokyo"), location("us-seattle", "us", "Seattle")]);
    readStageCacheFileMock.mockResolvedValue(JSON.stringify({ Servers: [{ Country: "JP", City: "Tokyo", Score: 7 }] }));

    const candidates = await fetchHopCandidates(provider("provider-a", scoreDeclaration), hopDeviceId);

    expect(readStageCacheFileMock).toHaveBeenCalledWith("provider-a", hopDeviceId, "VPN/serverlist.json");
    expect(fetchLocationsMock).toHaveBeenCalledWith(expect.objectContaining({ id: "provider-a" }), hopDeviceId);
    expect(candidates).toEqual([
      { locationId: "jp-tokyo", provider: "provider-a", values: { Score: 7 } },
      { locationId: "us-seattle", provider: "provider-a", values: {} },
    ]);
  });

  it("段のキャッシュを読めなければ例外にする（位置は呼び出し側が付ける）", async () => {
    fetchLocationsMock.mockResolvedValue([location("jp-tokyo", "jp", "Tokyo")]);
    readStageCacheFileMock.mockRejectedValue(new Error("unexpected status from proxy: 404"));
    await expect(fetchHopCandidates(provider("provider-a", scoreDeclaration), hopDeviceId)).rejects.toThrow(/404/);
  });
});

describe("fetchHopCandidates（同梱の ProtonVPN の profile・国単位の一覧）", () => {
  const bundled = JSON.parse(readFileSync(new URL("../../../vendors/protonvpn/profile.json", import.meta.url), "utf8")) as Provider["profile"];
  const protonvpn = { id: "protonvpn", displayName: "ProtonVPN", profile: bundled } as Provider;

  it("国単位の候補には、その段のキャッシュの同じ国の有限な Score の最小を付け、行がない国は値なしにする", async () => {
    fetchLocationsMock.mockResolvedValue([
      { id: "jp", country: "jp", countryName: "Japan", connectName: "JP" },
      { id: "us", country: "us", countryName: "United States", connectName: "US" },
      { id: "fr", country: "fr", countryName: "France", connectName: "FR" },
    ]);
    readStageCacheFileMock.mockResolvedValue(JSON.stringify({ LogicalServers: [
      { ExitCountry: "JP", City: "Tokyo", Score: 7 },
      { ExitCountry: "JP", City: "Osaka", Score: 3 },
      { ExitCountry: "JP", City: "Kyoto", Score: "bad" },
      { ExitCountry: "US", City: "Seattle", Score: 9 },
    ] }));

    const candidates = await fetchHopCandidates(protonvpn, "0123456789a");

    expect(readStageCacheFileMock).toHaveBeenCalledWith("protonvpn", "0123456789a", "VPN/serverlist.json");
    expect(candidates).toEqual([
      { locationId: "jp", provider: "protonvpn", values: { Score: 3 } },
      { locationId: "us", provider: "protonvpn", values: { Score: 9 } },
      { locationId: "fr", provider: "protonvpn", values: {} },
    ]);
  });
});
