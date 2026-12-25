// 責務: ダッシュボード全体（App）の動作確認。生成 API クライアントをモックし、一覧で選んだ接続先への接続・切断と、段を通す多段の接続ができることを確かめる。

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  getV1Connection: vi.fn(),
  putV1Connection: vi.fn(),
  getV1ConnectionChain: vi.fn(),
  postV1ConnectionChain: vi.fn(),
  getV1ConnectionChainDevices: vi.fn(),
  getV1ConnectionChainDevicesDeviceIdSession: vi.fn(),
  getV1ConnectionChainDevicesDeviceIdLocations: vi.fn(),
  getV1Providers: vi.fn(),
  getV1ConnectionLocations: vi.fn(),
  getV1ConnectionLocationsCountries: vi.fn(),
  getV1ConnectionLocationsCountryCities: vi.fn(),
  postV1ConnectionLocationsCountryCitiesRefresh: vi.fn(),
  postV1ConnectionLocationsRefresh: vi.fn(),
  getV1ConnectionLocationsCityIdServers: vi.fn(),
  getV1ConnectionFavorites: vi.fn(),
  getV1ConnectionCityTab: vi.fn(),
  putV1ConnectionCityTab: vi.fn(),
  putV1ConnectionLocationsLocationIdFavorite: vi.fn(),
  deleteV1ConnectionLocationsLocationIdFavorite: vi.fn(),
  getV1ConnectionGateway: vi.fn(),
  getV1ConnectionConfig: vi.fn(),
  putV1ConnectionConfig: vi.fn(),
  getV1ConnectionLog: vi.fn(),
  postV1Session: vi.fn(),
  getV1SavedRoutes: vi.fn(),
  putV1SavedRoutes: vi.fn(),
}));
vi.mock("./generated/api/default/default", () => api);
// テーマの切り替えボタンは ThemeProvider を要するため、ここではスタブに置き換える（ボタンの挙動は ThemeToggleButton の単体テストで確かめる）。
vi.mock("./components/theme/ThemeToggleButton", async () => {
  const { createElement } = await import("react");
  return { ThemeToggleButton: () => createElement("button", { type: "button" }, "テーマ切替スタブ") };
});

const { App } = await import("./App");
const { ToastProvider } = await import("./notifications/ToastProvider");

const disconnected = { status: 200, data: { status: "disconnected" } };
// APIはping昇順で返す。lastConnectedは各テストで必要なときだけ立てる。
const location = (id: string, country: string, countryName: string, city: string, pingMs: number, extra = {}) => ({
  id, country, countryName, city, pingMs, favorite: false, lastConnected: false, ...extra,
});
const LOCATIONS = [
  location("jp-tokyo", "jp", "Japan", "Tokyo", 4),
  location("kr-seoul", "kr", "South Korea", "Seoul", 28),
  location("us-las-vegas", "us", "United States", "Las Vegas", 111),
];
// 国の行（GET /v1/connection/locations）。国を選ぶと、その国の都市の一覧（LOCATIONSの同じ国の行）に切り替わる。
const COUNTRY_ROWS = [
  { id: "jp", country: "jp", countryName: "Japan", hasServerStage: false, favorite: false, lastConnected: false },
  { id: "kr", country: "kr", countryName: "South Korea", hasServerStage: false, favorite: false, lastConnected: false },
  { id: "us", country: "us", countryName: "United States", hasServerStage: false, favorite: false, lastConnected: false },
];
// 都市名 → 国名（国の行の表示名）。都市を開くまでの手順をヘルパーが辿る。
const COUNTRY_OF_CITY: [string, RegExp][] = [["Tokyo", /Japan/], ["Seoul", /South Korea/], ["Las Vegas", /United States/]];

function renderApp() {
  return render(
    <ToastProvider>
      <App />
    </ToastProvider>,
  );
}

/**
 * 目的: 階層の画面で、都市名の行を選ぶ（国の一覧から国を開き、都市を選ぶ）。
 * 入力: city(都市名の正規表現)。別の国の都市の一覧が開いていれば、先に国の一覧へ戻る。
 * 出力: なし（選択の結果は画面に反映される。接続は行わない）。
 */
async function selectLocation(city: RegExp) {
  const [, countryName] = COUNTRY_OF_CITY.find(([name]) => city.test(name)) ?? [];
  if (!countryName) throw new Error(`都市の国が未定義: ${city}`);
  const back = screen.queryByRole("button", { name: "‹ 国一覧" });
  if (back) await userEvent.click(back);
  await userEvent.click(await screen.findByRole("button", { name: countryName }));
  await userEvent.click(await screen.findByRole("radio", { name: city }));
}

describe("App", () => {

  beforeEach(() => {
    localStorage.clear();
    Object.values(api).forEach((mock) => mock.mockReset());
    api.getV1Connection.mockResolvedValue(disconnected);
    api.getV1ConnectionLocations.mockResolvedValue({ status: 200, data: COUNTRY_ROWS });
    // 階層ブラウザ用 API は、個別テストで応答を指定しない限り空の有効な一覧を返す。
    api.getV1ConnectionLocationsCountryCities.mockResolvedValue({ status: 200, data: [] });
    api.postV1ConnectionLocationsCountryCitiesRefresh.mockResolvedValue({ status: 200, data: [] });
    api.getV1ConnectionLocationsCityIdServers.mockResolvedValue({ status: 200, data: [] });
    api.getV1ConnectionFavorites.mockResolvedValue({ status: 200, data: [] });
    api.getV1ConnectionCityTab.mockResolvedValue({ status: 200, data: { tab: "fastest" } });
    api.getV1ConnectionLocationsCountryCities.mockImplementation(async (country: string) => ({ status: 200, data: LOCATIONS.filter((item) => item.country === country).map((item) => ({ id: item.id, country: item.country, countryName: item.countryName, city: item.city, favorite: item.favorite, lastConnected: item.lastConnected })) }));
    api.getV1ConnectionGateway.mockResolvedValue({
      status: 200,
      data: {
        transparentGateway: { state: "stopped", killSwitchBlocking: false },
        explicitProxy: { state: "stopped", restartCount: 0 },
      },
    });
  });

  it("リストで選択した接続先へlocationIdで接続し、APIが返す接続国（と接続先）を表示、切断で消える", async () => {
    api.putV1Connection.mockResolvedValueOnce({ status: 200, data: { status: "connected", country: "us", location: "LAS VEGAS", locationId: "us-las-vegas" } });
    renderApp();
    await screen.findByText("未接続");
    await selectLocation(/Las Vegas/);

    api.getV1Connection.mockResolvedValue({ status: 200, data: { status: "connected", country: "us", location: "LAS VEGAS", locationId: "us-las-vegas" } });
    await userEvent.click(screen.getByRole("button", { name: "接続" }));

    expect(api.putV1Connection).toHaveBeenCalledWith({ connect: true, locationId: "us-las-vegas" });
    expect(await screen.findByText("US / LAS VEGAS")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("接続しました");
    // 接続後は都市の行に「接続済み」が付く
    expect(screen.getByRole("radio", { name: /Las Vegas/ }).closest("li")).toHaveTextContent("接続済み");

    api.putV1Connection.mockResolvedValueOnce({ status: 200, data: { status: "disconnected" } });
    api.getV1Connection.mockResolvedValue(disconnected);
    await userEvent.click(screen.getByRole("button", { name: "切断" }));
    await waitFor(() => expect(screen.queryByText("US / LAS VEGAS")).not.toBeInTheDocument());
  });

  it("都市が1つだけの国は、国の一覧から直接選んで接続できる", async () => {
    api.getV1ConnectionLocations.mockResolvedValue({ status: 200, data: [
      { ...COUNTRY_ROWS[0], cities: ["Tokyo"], singleCity: { id: "jp-tokyo", city: "Tokyo", pingMs: 4, favorite: false } },
      { ...COUNTRY_ROWS[2], cities: ["Las Vegas", "Miami"] },
    ] });
    api.putV1Connection.mockResolvedValueOnce({ status: 200, data: { status: "connected", country: "jp", location: "TOKYO", locationId: "jp-tokyo" } });
    renderApp();
    await userEvent.click(await screen.findByRole("radio", { name: /Japan/ }));
    await userEvent.click(screen.getByRole("button", { name: "接続" }));

    expect(api.putV1Connection).toHaveBeenCalledWith({ connect: true, locationId: "jp-tokyo" });
    expect(screen.getByRole("button", { name: /United States/ })).toHaveTextContent("2都市");
  });

  it("段を足すと、段と出口の接続先を選び、まとめて経路として接続する", async () => {
    api.getV1Providers.mockResolvedValue({ status: 200, data: [{ id: "adguardvpn", displayName: "AdGuard VPN", active: true, available: true }] });
    api.getV1ConnectionChainDevices.mockResolvedValue({ status: 200, data: [{ deviceId: "d1", provider: "adguardvpn", role: "hop", hopId: "hop-1" }] });
    api.getV1ConnectionChainDevicesDeviceIdSession.mockResolvedValue({ status: 200, data: { loginMethod: "deviceUrl", loggedIn: true } });
    api.getV1ConnectionChainDevicesDeviceIdLocations.mockResolvedValue({ status: 200, data: LOCATIONS.map(({ id, country, countryName, city, pingMs }) => ({ id, country, countryName, city, pingMs })) });
    api.postV1ConnectionChain.mockResolvedValue({ status: 200, data: { state: "connected", traffic: "open", hops: [] } });
    renderApp();
    await selectLocation(/Tokyo/);
    await userEvent.click(screen.getByRole("button", { name: "＋ 段を追加" }));

    // 出口と同じ接続先は、すぐ手前の段では選べない。
    expect(await screen.findByRole("radio", { name: /Tokyo/ })).toBeDisabled();
    await userEvent.click(screen.getByRole("radio", { name: /Seoul/ }));
    await userEvent.click(screen.getByRole("button", { name: "← 経路に戻る" }));
    await userEvent.click(screen.getByRole("button", { name: "接続" }));

    expect(api.postV1ConnectionChain).toHaveBeenCalledWith({
      exit: { provider: "adguardvpn", locationId: "jp-tokyo" },
      hops: [{ hopId: "hop-1", provider: "adguardvpn", selection: "manual", manualLocationId: "kr-seoul", onFailure: "blockAll" }],
    });

    // 経路の保存は、接続中だけできる。
    await userEvent.click(screen.getByRole("button", { name: "保存した経路" }));
    expect(await screen.findByText("経路は、接続中に保存できます。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
  });

  it("接続中は、つながっている経路の内容を名前を付けて保存できる", async () => {
    api.getV1Providers.mockResolvedValue({ status: 200, data: [{ id: "adguardvpn", displayName: "AdGuard VPN", active: true, available: true }] });
    api.getV1Connection.mockResolvedValue({ status: 200, data: { status: "connected", country: "JP", city: "Tokyo" } });
    api.getV1ConnectionChain.mockResolvedValue({ status: 200, data: { state: "connected", traffic: "open", hops: [
      { position: 1, hopId: "hop-1", provider: "adguardvpn", selection: "manual", locationId: "kr-seoul", onFailure: "blockAll", state: "active" },
      { position: 2, hopId: "exit", provider: "adguardvpn", selection: "manual", locationId: "jp-tokyo", onFailure: "blockAll", state: "active" },
    ] } });
    api.getV1ConnectionChainDevices.mockResolvedValue({ status: 200, data: [] });
    api.getV1SavedRoutes.mockResolvedValue({ status: 200, data: [] });
    api.putV1SavedRoutes.mockResolvedValue({ status: 200, data: [] });
    renderApp();
    await userEvent.click(await screen.findByRole("button", { name: "保存した経路" }));
    await userEvent.type(await screen.findByRole("textbox", { name: /今の経路に名前/ }), "普段の経路");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(api.putV1SavedRoutes).toHaveBeenCalledWith({
      name: "普段の経路",
      route: {
        exit: { provider: "adguardvpn", locationId: "jp-tokyo" },
        hops: [{ hopId: "hop-1", provider: "adguardvpn", selection: "manual", manualLocationId: "kr-seoul", onFailure: "blockAll" }],
      },
    });
  });

  it("段の無い、出口だけの接続も名前を付けて保存できる", async () => {
    api.getV1Providers.mockResolvedValue({ status: 200, data: [{ id: "adguardvpn", displayName: "AdGuard VPN", active: true, available: true }] });
    api.getV1Connection.mockResolvedValue({ status: 200, data: { status: "connected", country: "us", location: "LAS VEGAS", locationId: "us-las-vegas" } });
    api.getV1SavedRoutes.mockResolvedValue({ status: 200, data: [] });
    api.putV1SavedRoutes.mockResolvedValue({ status: 200, data: [] });
    renderApp();
    await userEvent.click(await screen.findByRole("button", { name: "保存した経路" }));
    await userEvent.type(await screen.findByRole("textbox", { name: /今の経路に名前/ }), "出口だけ");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(api.putV1SavedRoutes).toHaveBeenCalledWith({ name: "出口だけ", route: { exit: { provider: "adguardvpn", locationId: "us-las-vegas" }, hops: [] } });
  });

});
