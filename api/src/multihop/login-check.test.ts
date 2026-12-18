// 責務: プロファイルの既存の未ログイン判定規則で段ごとのログイン状態を判定することを確かめる。
import { describe, expect, it } from "vitest";
import { findProvider, resetProviderRegistryForTest } from "../providers/provider-registry.js";
import { checkLoginOutput } from "./login-check.js";

process.env.VENDORS_DIR = `${import.meta.dirname}/../../../vendors`;
process.env.ENABLED_PROVIDERS = "adguardvpn,protonvpn";
resetProviderRegistryForTest();

describe("checkLoginOutput", () => {
  it("未ログイン文言に一致した段を未ログインと判定する", () => {
    expect(checkLoginOutput(findProvider("adguardvpn")!.profile, 1, "Please log in to continue")).toBe("notLoggedIn");
    expect(checkLoginOutput(findProvider("adguardvpn")!.profile, 1, "You are not logged in")).toBe("notLoggedIn");
    expect(checkLoginOutput(findProvider("protonvpn")!.profile, 1, "Authentication required to continue")).toBe("notLoggedIn");
  });

  it("明示的な成功・判定不能状態を返す", () => {
    expect(checkLoginOutput(findProvider("adguardvpn")!.profile, 0, "Account status: logged in")).toBe("loggedIn");
    expect(checkLoginOutput({ ...findProvider("adguardvpn")!.profile, actions: { disconnect: { argv: [], placeholders: {}, timeoutMs: 1000 } } } as never, 0, "unknown")).toBe("unknown");
  });
});
