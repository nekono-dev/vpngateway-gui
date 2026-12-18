// 責務: ログイン・状態・ログアウトの経路サービス（session-service.ts）の単体テスト。
// 対象のデバイス（段コンテナ）を引数にして、CLI がそのデバイスで実行されること、結果の保持がデバイスごとに分かれること、
// 未ログインの出力で再ログインが必要と返ることを確かめる。プロキシ通信はモックする。

import { beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "vpngwgui-session-service-"));
process.env.VENDORS_DIR = join(import.meta.dirname, "../../../e2e/vendors");
process.env.ENABLED_PROVIDERS = "mockproton";
process.env.STATE_DIR = dir;
process.env.AUDIT_LOG_FILE = join(dir, "audit.log");

const { executeVendorCommandMock } = vi.hoisted(() => ({ executeVendorCommandMock: vi.fn() }));
vi.mock("../proxy-client/proxy-client.js", () => ({
  executeVendorCommand: executeVendorCommandMock,
  requestConnectionCheck: async () => true,
}));

const { exitTarget, sessionLogin, sessionLogout, sessionStatus } = await import("./session-service.js");
const { invalidateSessionInfo } = await import("./session-probe.js");
const { getProviders } = await import("../providers/provider-registry.js");
const { deviceIdFor } = await import("../multihop/device-service.js");

const provider = getProviders()[0];
const EXIT = deviceIdFor({ provider: provider.id, role: "exit" });
const HOP = deviceIdFor({ provider: provider.id, role: "hop", hopId: "hop1" });

const PAID_OUTPUT = "Setting  Value\nnetshield  off\nUse 'protonvpn config set <setting> <value>' to change settings.";
const NOT_LOGGED_IN = { exitCode: 2, stdout: "Error: Authentication required to view feature status.", stderr: "" };
const OTHER = "aaaaaaaaaaa";

beforeEach(() => {
  executeVendorCommandMock.mockReset();
  for (const id of [EXIT, HOP, OTHER]) invalidateSessionInfo(id);
});

describe("exitTarget", () => {
  it("今の画面の対象は、選択中の提供元の出口デバイス", () => {
    expect(exitTarget(provider)).toEqual({ provider, deviceId: EXIT });
  });
});

describe("sessionStatus", () => {
  it("状態の取得は、対象のデバイス（出口）に対して account を実行する", async () => {
    executeVendorCommandMock.mockResolvedValue({ exitCode: 0, stdout: PAID_OUTPUT, stderr: "" });
    const info = await sessionStatus(exitTarget(provider));
    expect(info.loggedIn).toBe(true);
    expect(executeVendorCommandMock.mock.calls[0][2]).toBe(EXIT);
    expect(executeVendorCommandMock.mock.calls[0][1].resolvedArgv).toEqual(["config", "list"]);
  });

  it("未ログインの出力なら loggedIn=false を返す（再ログインが必要）", async () => {
    executeVendorCommandMock.mockResolvedValue(NOT_LOGGED_IN);
    expect(await sessionStatus({ provider, deviceId: OTHER })).toEqual({ loggedIn: false });
  });
});

describe("sessionLogin", () => {
  it("ログインは、対象のデバイス（出口）に対して signin を実行する", async () => {
    executeVendorCommandMock.mockResolvedValue({ exitCode: 0, stdout: "Successfully signed in", stderr: "" });
    const response = await sessionLogin(exitTarget(provider), { username: "user@proton.me", password: "secret-pass" });
    expect(response.message).toBe("ログインしました。");
    expect(executeVendorCommandMock.mock.calls[0][2]).toBe(EXIT);
    expect(executeVendorCommandMock.mock.calls[0][1].resolvedArgv).toEqual(["signin", "--totp", "user@proton.me"]);
  });

  it("ユーザー名・パスワードが無いログインは、CLI を実行せず拒否する", async () => {
    await expect(sessionLogin(exitTarget(provider), null)).rejects.toThrow("username and password are required");
    expect(executeVendorCommandMock).not.toHaveBeenCalled();
  });
});

describe("sessionLogout", () => {
  it("ログアウトは対象のデバイスで行い、そのデバイスの結果だけ破棄する", async () => {
    executeVendorCommandMock.mockResolvedValue({ exitCode: 0, stdout: PAID_OUTPUT, stderr: "" });
    await sessionStatus({ provider, deviceId: EXIT });
    await sessionStatus({ provider, deviceId: HOP });
    executeVendorCommandMock.mockClear();

    executeVendorCommandMock.mockResolvedValueOnce({ exitCode: 0, stdout: "You have been signed out.", stderr: "" });
    const response = await sessionLogout({ provider, deviceId: HOP });
    expect(response.message).toBe("You have been signed out.");
    expect(executeVendorCommandMock.mock.calls[0][2]).toBe(HOP);
    expect(executeVendorCommandMock.mock.calls[0][1].resolvedArgv).toEqual(["signout"]);

    // HOP の結果は破棄されるが、EXIT の結果は残る（再判定しない）。
    executeVendorCommandMock.mockClear();
    await sessionStatus({ provider, deviceId: EXIT });
    expect(executeVendorCommandMock).not.toHaveBeenCalled();
    executeVendorCommandMock.mockResolvedValueOnce(NOT_LOGGED_IN);
    expect(await sessionStatus({ provider, deviceId: HOP })).toEqual({ loggedIn: false });
    expect(executeVendorCommandMock).toHaveBeenCalledTimes(1);
  });
});
