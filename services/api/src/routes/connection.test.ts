// 責務: 接続と切断の動作確認（プロキシ通信はモック）。接続後の GET が接続先を返し、切断後は返らないことを確かめる。

import { describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "vpngwgui-test-"));
process.env.VENDORS_DIR = join(import.meta.dirname, "../../../../vendors");
process.env.ENABLED_PROVIDERS = "adguardvpn";
process.env.AUDIT_LOG_FILE = join(dir, "audit.log");
process.env.STATE_DIR = dir;

const { executeVendorCommandMock } = vi.hoisted(() => ({ executeVendorCommandMock: vi.fn() }));
// 第1引数を入力、第2引数をベンダーIDとして記録する（呼び出し内容の検証を、入力を先頭にして書けるようにするため）。
vi.mock("../proxy-client/proxy-client.js", () => ({
  executeVendorCommand: (providerId: string, input: unknown) => executeVendorCommandMock(input, providerId),
  requestConnectionCheck: async () => true,
  checkRunnerHealth: async () => true,
}));

const { buildApp: buildRawApp } = await import("../app.js");
const { withAuthenticatedInject } = await import("../auth/test-support.js");
const { createTestChainService } = await import("../multihop/chain-test-support.js");
// /v1/* は認可が必要なため、ログイン済み Cookie 付きの inject で呼び出す。
function buildApp() {
  return withAuthenticatedInject(buildRawApp({ connectionService: createTestChainService() }));
}

const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
const statusOutput = (city: string) => `Connected to \x1B[1m${city}\x1B[0m in \x1B[1mTUN\x1B[0m mode, running on \x1B[1mtun0\x1B[0m`;

const LIST_OUTPUT =
  "\x1B[1mISO   COUNTRY              CITY                           PING ESTIMATE\n\x1B[0m" +
  "JP    Japan                Tokyo                          4         \n" +
  "CN    China                Shanghai (Virtual)             59        \n" +
  "US    United States        Las Vegas                      111       \n";

// CLI の振る舞いをサブコマンドごとに模擬する。connect は指定名を大文字化して接続した体で応答する。
let currentStatus = "VPN is disconnected";
function fakeCli({ resolvedArgv }: { resolvedArgv: string[] }) {
  if (resolvedArgv[0] === "list-locations") return Promise.resolve(ok(LIST_OUTPUT));
  if (resolvedArgv[0] === "connect") {
    const name = resolvedArgv[2];
    currentStatus = statusOutput(name.toUpperCase());
    return Promise.resolve(ok(`Successfully Connected to \x1B[1m${name.toUpperCase()}\x1B[0m\nYou are now connected.`));
  }
  if (resolvedArgv[0] === "disconnect") {
    currentStatus = "VPN is disconnected";
    return Promise.resolve(ok("VPN stopped"));
  }
  return Promise.resolve(ok(currentStatus));
}

const putConnection = (app: ReturnType<typeof buildApp>, payload: object) =>
  app.inject({ method: "PUT", url: "/v1/connection", payload });

describe("/v1/connection", () => {
  it("接続すると GET が接続先を返し、切断すると返らなくなる", async () => {
    executeVendorCommandMock.mockImplementation(fakeCli);
    mkdirSync(join(dir, "providers", "adguardvpn", "cities"), { recursive: true });
    writeFileSync(join(dir, "providers", "adguardvpn", "cities", "jp.json"), JSON.stringify({ country: "jp", cities: ["Tokyo"] }));
    const app = buildApp();

    const put = await putConnection(app, { connect: true, locationId: "jp-tokyo" });
    expect(put.json()).toEqual({ status: "connected", location: "TOKYO", country: "jp", locationId: "jp-tokyo" });
    const connected = await app.inject({ method: "GET", url: "/v1/connection" });
    expect(connected.json()).toMatchObject({ status: "connected", locationId: "jp-tokyo" });

    const disconnected = await putConnection(app, { connect: false });
    expect(disconnected.json()).toEqual({ status: "disconnected" });
  });
});
