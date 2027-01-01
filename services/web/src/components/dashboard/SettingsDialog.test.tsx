// 責務: 設定ダイアログ（SettingsDialog）の動作確認。設定を変えて保存すると、保存してダイアログを閉じることを確かめる。

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  getV1ConnectionConfig: vi.fn(),
  putV1ConnectionConfig: vi.fn(),
  putV1Operator: vi.fn(),
  getV1UserLocation: vi.fn(),
  putV1UserLocation: vi.fn(),
  deleteV1UserLocation: vi.fn(),
}));
vi.mock("../../generated/api/default/default", () => api);

const { SettingsDialog } = await import("./SettingsDialog");


const BASE_SETTINGS = {
  killSwitch: true,
  killSwitchExitFallback: false,
  killSwitchAnyVpn: false,
  excludedDomains: [] as string[],
  transparentGatewayEnabled: true,
  explicitProxyEnabled: false,
  explicitProxyAllowedCidrs: [] as string[],
  dnsRelayEnabled: false,
  dnsUpstreamUrl: "",
  dnsUpstreamCaPem: "",
  dnsFailureMode: "failClosed",
  dnsFallbackServers: [] as string[],
  dnsClientNameServers: [] as string[],
  dnsRedirectEnabled: false,
  dnsRedirectExcludedCidrs: [] as string[],
  verifyEchoUrl: "https://api.ipify.org",
};

async function renderDialog(overrides: Partial<typeof BASE_SETTINGS> = {}, onClose = () => undefined) {
  api.getV1ConnectionConfig.mockResolvedValue({ status: 200, data: { ...BASE_SETTINGS, ...overrides } });
  render(<SettingsDialog open onClose={onClose} />);
  await screen.findByRole("tab", { name: "通信制御" });
}

async function openTab(name: string | RegExp) {
  await userEvent.click(screen.getByRole("tab", { name }));
}

describe("SettingsDialog: タブ", () => {
  beforeEach(() => {
    api.getV1UserLocation.mockResolvedValue({ status: 200, data: { source: "none", countries: [] } });
    api.getV1ConnectionConfig.mockReset();
    api.putV1ConnectionConfig.mockReset();
    api.putV1ConnectionConfig.mockResolvedValue({ status: 200, data: BASE_SETTINGS });
  });

  it("透過ゲートウェイの設定を変えて保存すると、保存して閉じる", async () => {
    const onClose = vi.fn();
    await renderDialog({
      transparentGatewayEnabled: false,
      explicitProxyEnabled: true,
      explicitProxyAllowedCidrs: ["192.168.3.0/24"],
    }, onClose);
    await openTab("ゲートウェイ");
    await userEvent.click(screen.getByRole("checkbox", { name: /透過ゲートウェイモード/ }));
    api.putV1ConnectionConfig.mockResolvedValue({ status: 200, data: { ...BASE_SETTINGS, transparentGatewayEnabled: false, explicitProxyEnabled: true, explicitProxyAllowedCidrs: ["192.168.3.0/24"] } });
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(api.putV1ConnectionConfig).toHaveBeenCalledOnce());
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("Kill Switch を 4 つから選んで保存する", async () => {
    await renderDialog();
    const select = screen.getByRole("combobox", { name: /^Kill Switch/ });
    expect(select).toHaveValue("Strict");
    await userEvent.selectOptions(select, "Any VPN");
    expect(select).toHaveAccessibleDescription(/1段でも通れば/);
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(api.putV1ConnectionConfig).toHaveBeenCalledWith(expect.objectContaining({ killSwitch: true, killSwitchAnyVpn: true, killSwitchExitFallback: false })));
  });

});
