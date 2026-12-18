// 責務: 経路の操作（network.ts）の単体テスト。段コンテナの中の ip を、状態を持つ偽のカーネルで置き換え、トンネルの作成・既定経路の退避と復元・トンネルの削除を確かめる（要件 3.1・3.2 の模擬）。

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createNetwork, TUNNEL_DEVICE, TUNNEL_EXIT_ADDRESS, TUNNEL_EXIT_PUBLIC_KEY, type RunIp, type RunWg } from "./network";

// 外の網の既定経路（段コンテナを作った直後の状態）。ip の表記（先頭の default を除く）で持つ。
const original = "via 10.0.128.1 dev eth0 proto dhcp src 10.0.130.3 metric 100";

/**
 * 偽のカーネル: 既定経路とトンネル（リンク）の有無だけを持つ。ip の引数を読んで状態を変える。
 * 段コンテナを作り直した直後（トンネルなし・既定経路は外の網）を既定の状態とする。
 */
function fakeKernel() {
  const kernel = { defaultRoute: original, links: new Set<string>() };
  const calls: string[][] = [];
  const runIp: RunIp = (args) => {
    calls.push([...args]);
    const line = args.join(" ");
    if (line === "-4 route show default") return `default ${kernel.defaultRoute}\n`;
    if (line === "-o link show") return [...kernel.links].map((name, i) => `${i + 1}: ${name}: <NOARP> mtu 1500\n`).join("");
    if (args[0] === "link" && args[1] === "add") kernel.links.add(args[2]!);
    if (args[0] === "link" && args[1] === "del") kernel.links.delete(args[2]!);
    if (args[0] === "-4" && args[1] === "route" && args[2] === "replace") kernel.defaultRoute = args.slice(4).join(" ");
    return "";
  };
  // wg の呼び出しは記録だけする（WireGuard の設定はカーネルの状態に含めない）
  const runWg: RunWg = (args) => {
    calls.push(["wg", ...args]);
    return "";
  };
  return { kernel, calls, runIp, runWg };
}

/** 状態を変えるカーネル呼び出し（読み取りの show と -o link show を除く）。 */
const changes = (calls: string[][]) => calls.filter((c) => !(c[0] === "-o" || (c[0] === "-4" && c[2] === "show")));

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "network-test-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("接続・切断の経路操作（段コンテナの中のトンネル）", () => {
  it("接続で既定経路を退避し、段コンテナ内に vpn0 を作って既定経路を vpn0 へ移す", () => {
    const { kernel, calls, runIp, runWg } = fakeKernel();
    createNetwork(join(dir, "route.txt"), runIp, runWg).connect();
    expect(calls).toContainEqual(["link", "add", TUNNEL_DEVICE, "type", "wireguard"]);
    expect(calls.find((c) => c[0] === "wg")).toEqual(expect.arrayContaining(["set", TUNNEL_DEVICE, "peer", TUNNEL_EXIT_PUBLIC_KEY]));
    expect(calls).toContainEqual(["addr", "replace", "10.66.0.1/30", "dev", TUNNEL_DEVICE]);
    expect(calls).toContainEqual(["link", "set", TUNNEL_DEVICE, "up"]);
    expect(calls.at(-1)).toEqual(["-4", "route", "replace", "default", "via", TUNNEL_EXIT_ADDRESS, "dev", TUNNEL_DEVICE]);
    expect(kernel.links.has(TUNNEL_DEVICE)).toBe(true);
    expect(kernel.defaultRoute).toBe(`via ${TUNNEL_EXIT_ADDRESS} dev ${TUNNEL_DEVICE}`);
    expect(readFileSync(join(dir, "route.txt"), "utf8")).toBe(`${original}\n`);
  });

  it("切断で退避した既定経路へ戻し、vpn0 を削除する", () => {
    const { kernel, calls, runIp, runWg } = fakeKernel();
    const network = createNetwork(join(dir, "route.txt"), runIp, runWg);
    network.connect();
    network.disconnect();
    expect(changes(calls).slice(-2)).toEqual([
      ["-4", "route", "replace", "default", "via", "10.0.128.1", "dev", "eth0", "proto", "dhcp", "src", "10.0.130.3", "metric", "100"],
      ["link", "del", TUNNEL_DEVICE],
    ]);
    expect(kernel.defaultRoute).toBe(original);
    expect(kernel.links.size).toBe(0);
    expect(existsSync(join(dir, "route.txt"))).toBe(false);
  });

  it("接続を二重に呼んでも、既定経路もトンネルも作り直さない（冪等）", () => {
    const { calls, runIp, runWg } = fakeKernel();
    const network = createNetwork(join(dir, "route.txt"), runIp, runWg);
    network.connect();
    const before = changes(calls).length;
    network.connect();
    expect(changes(calls).length).toBe(before);
  });

  it("接続していない状態の切断は、カーネルへ変更を要求しない", () => {
    const { calls, runIp, runWg } = fakeKernel();
    createNetwork(join(dir, "route.txt"), runIp, runWg).disconnect();
    expect(changes(calls)).toEqual([]);
  });

  it("コンテナを作り直した後（保存が残り、トンネルと経路は無い）の接続は、今の既定経路を退避し直して張る", () => {
    const { kernel, runIp, runWg } = fakeKernel();
    writeFileSync(join(dir, "route.txt"), "via 10.9.9.9 dev eth9\n", "utf8");
    createNetwork(join(dir, "route.txt"), runIp, runWg).connect();
    expect(kernel.defaultRoute).toBe(`via ${TUNNEL_EXIT_ADDRESS} dev ${TUNNEL_DEVICE}`);
    expect(readFileSync(join(dir, "route.txt"), "utf8")).toBe(`${original}\n`);
  });
});
