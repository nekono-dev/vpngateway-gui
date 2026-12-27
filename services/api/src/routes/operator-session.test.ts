// 責務: 管理者の作成からログインまでの動作確認。ログイン後の Cookie で保護された API を呼べることを確かめる。

import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "vpngwgui-test-"));
process.env.VENDORS_DIR = join(import.meta.dirname, "../../../../vendors");
process.env.ENABLED_PROVIDERS = "adguardvpn";
process.env.STATE_DIR = dir;
process.env.AUDIT_LOG_FILE = join(dir, "audit.log");

const { buildApp } = await import("../app.js");

describe("管理者のログイン", () => {
  it("管理者を作成してログインすると、その Cookie で保護された API を呼べる", async () => {
    const app = buildApp();
    await app.inject({ method: "POST", url: "/v1/operator", payload: { username: "admin", password: "correct-password" } });

    const login = await app.inject({ method: "POST", url: "/v1/operator/session", payload: { username: "admin", password: "correct-password" } });
    expect(login.statusCode).toBe(200);
    expect(login.json()).toEqual({ authenticated: true });

    const setCookie = login.headers["set-cookie"];
    const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)?.split(";")[0] ?? "";
    const providers = await app.inject({ method: "GET", url: "/v1/providers", headers: { cookie } });
    expect(providers.statusCode).toBe(200);
  });
});
