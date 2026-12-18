// 責務: 経路の照会（route-interface.ts）の単体テスト。parseRouteGetInterface（純粋パース）と getRouteInterface（`ip route get`の実行）を検証する。
// getRouteInterfaceは実`ip`バイナリに依存せず、IP_BIN環境変数でスタブスクリプトに差し替えて検証する。

import { describe, expect, it, vi } from "vitest";
import { writeFileSync, mkdtempSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRouteGetInterface } from "./route-interface.js";

describe("parseRouteGetInterface", () => {
  it("通常経路（ゲートウェイ経由）からインターフェース名を抽出する", () => {
    const output = "1.1.1.1 via 192.0.2.1 dev eth0 src 192.0.2.10 uid 1000\n    cache\n";
    expect(parseRouteGetInterface(output)).toBe("eth0");
  });

  it("ポリシールーティング（専用テーブル経由）からインターフェース名を抽出する", () => {
    const output = "1.1.1.1 dev tun0 table 880 src 172.16.219.2 uid 0\n    cache\n";
    expect(parseRouteGetInterface(output)).toBe("tun0");
  });

  it("空出力の場合はundefinedを返す", () => {
    expect(parseRouteGetInterface("")).toBeUndefined();
  });

  it("devトークンが見当たらない不正な形式の場合はundefinedを返す", () => {
    expect(parseRouteGetInterface("RTNETLINK answers: Network is unreachable\n")).toBeUndefined();
  });
});

describe("getRouteInterface", () => {
  function stubIpScript(dir: string, body: string): string {
    const scriptPath = join(dir, "ip-stub.sh");
    writeFileSync(scriptPath, `#!/bin/sh\n${body}\n`);
    chmodSync(scriptPath, 0o755);
    return scriptPath;
  }

  it("fwmarkを指定すると、`mark`付きで経路を問い合わせる", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vpngwgui-test-"));
    process.env.IP_BIN = stubIpScript(dir, "[ \"$*\" = \"-4 route get 203.0.113.5 mark 0x100\" ] || exit 2\necho '203.0.113.5 dev eth0 src 10.0.0.2 uid 0'\nexit 0");

    vi.resetModules();
    const { getRouteInterface } = await import("./route-interface.js");
    expect(await getRouteInterface("203.0.113.5", 0x100)).toBe("eth0");
  });

  it("送信元アドレスを指定すると、`from`付きで経路を問い合わせる（出口の網のホスト側アドレス発の通信の経路）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vpngwgui-test-"));
    process.env.IP_BIN = stubIpScript(dir, "[ \"$*\" = \"-4 route get 203.0.113.5 from 10.212.0.1\" ] || exit 2\necho '203.0.113.5 dev vgw-out table 200 src 10.212.0.1 uid 0'\nexit 0");

    vi.resetModules();
    const { getRouteInterface } = await import("./route-interface.js");
    expect(await getRouteInterface("203.0.113.5", undefined, "10.212.0.1")).toBe("vgw-out");
  });

  it("ipコマンドが非ゼロ終了した場合はundefinedを返す", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vpngwgui-test-"));
    process.env.IP_BIN = stubIpScript(dir, "echo 'error' 1>&2\nexit 1");

    vi.resetModules();
    const { getRouteInterface } = await import("./route-interface.js");
    expect(await getRouteInterface("203.0.113.5")).toBeUndefined();
  });
});
