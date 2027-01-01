// 責務: モック CLI の接続・切断に伴う経路の操作。段コンテナの中にトンネル（WireGuard の vpn0）を作り、外への通信をそこへ向ける。切断で vpn0 を消す。
// トンネルの相手は、ホスト側の検証用の出口役（vpnexit の名前空間。topology.sh）で、段コンテナの外の網（eth0）の上を通る。出口役が ISP 側へ送るため、ISP からは出口役の IP に見える。
// 段コンテナを作り直すと、中の経路とインターフェースは消える。接続の有無はカーネルの状態で確かめる。

import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** コマンドの実行の差し替え点（テストでは偽のカーネルに置き換える）。 */
export type RunIp = (args: readonly string[]) => string;
/** wg（WireGuard の設定）の実行の差し替え点。 */
export type RunWg = (args: readonly string[]) => string;

/**
 * 既定の実行: ip を呼ぶ。段コンテナのランナーは root で動くため、そのまま呼ぶ（root でなければ sudo。vendors の Dockerfile の sudoers で ip を許可）。
 */
export const runIpWithSudo: RunIp = (args) =>
  process.getuid?.() === 0
    ? execFileSync("ip", [...args], { encoding: "utf8" })
    : execFileSync("sudo", ["-n", "ip", ...args], { encoding: "utf8" });

/** 既定の実行: wg を呼ぶ（sudo の許可は Dockerfile の sudoers の wg）。 */
export const runWgWithSudo: RunWg = (args) =>
  process.getuid?.() === 0
    ? execFileSync("wg", [...args], { encoding: "utf8" })
    : execFileSync("sudo", ["-n", "wg", ...args], { encoding: "utf8" });

/** トンネル役のインターフェース名（段コンテナの中。外の網の eth0 と段の間の網の eth1 とは別の名前）。 */
export const TUNNEL_DEVICE = "vpn0";
/** トンネルの端（モック側）のアドレスと、トンネルの出口側のアドレス（経路の次ホップ）。 */
export const TUNNEL_HOST_ADDRESS = "10.66.0.1/30";
export const TUNNEL_EXIT_ADDRESS = "10.66.0.2";
/** トンネルの相手（出口役）のアドレスと、WireGuard の待受ポート（env.sh の E2E_WG_ENDPOINT・E2E_WG_PORT に一致させる）。段の外の網の外に置く（実際の VPN サーバと同じく、2 段目からの通信が 1 段目のトンネルを通るように）。 */
export const TUNNEL_ENDPOINT = "10.214.250.1";
export const TUNNEL_PORT = 51820;
/**
 * E2E 専用の試験用の鍵（本番では使わない。topology.sh の E2E_WG_* と一致させる）。
 * 段コンテナ側（この鍵）と出口役側（topology.sh）の公開鍵を、互いに登録する。
 */
export const TUNNEL_CLIENT_PRIVATE_KEY = "WFHqBtGpScQXaTJcG8L5wqm1y6xuYxDzNa//f71BF0c=";
/** AdGuard VPN のモックが使う、2 本目のトンネル（2 段の経路で、提供元ごとに別のサーバへトンネルを張るため。topology.sh の vpn0y と一致させる）。 */
export const SECOND_TUNNEL = { hostAddress: "10.66.1.1/30", exitAddress: "10.66.1.2", endpoint: "10.214.250.2", port: 51821, privateKey: "EBdFHS+P/w9QHAYeePbGrNcNMDIPkW49kOKCOjTBBkk=" } as const;
export const TUNNEL_EXIT_PUBLIC_KEY = "v3Ylye4pRsPFRultQNBjKpgq8XNfFr8nGpJSVIxONBk=";

/**
 * 目的: 接続・切断の経路操作を行う Network を作る。
 * 入力: stateDir（鍵の一時ファイルの置き場）、second（2 本目のトンネルを使うか）、runIp（ip の実行）、runWg（wg の実行）。
 * 出力: connect（トンネルを作り、外への通信を向ける）と disconnect（トンネルを消す）。
 * 失敗時の方針: ip・wg が失敗すれば例外をそのまま投げる（経路が変わったまま成功扱いにしない）。
 */
export function createNetwork(stateDir: string, second = false, runIp: RunIp = runIpWithSudo, runWg: RunWg = runWgWithSudo) {
  const tunnel = second ? SECOND_TUNNEL : { hostAddress: TUNNEL_HOST_ADDRESS, exitAddress: TUNNEL_EXIT_ADDRESS, endpoint: TUNNEL_ENDPOINT, port: TUNNEL_PORT, privateKey: TUNNEL_CLIENT_PRIVATE_KEY };
  const currentDefault = (): string => (runIp(["-4", "route", "show", "default"]).split("\n")[0] ?? "").replace(/^default\s+/, "").trim();
  const tunnelExists = (): boolean => runIp(["-o", "link", "show"]).split("\n").some((line) => line.split(": ")[1] === TUNNEL_DEVICE);

  return {
    connect(): void {
      // 既にトンネルがあれば何もしない（カーネルの状態で確かめる。コンテナの作り直しで消えていれば張り直す）
      if (tunnelExists()) return;
      mkdirSync(stateDir, { recursive: true });
      const keyFile = join(stateDir, `${TUNNEL_DEVICE}.key`);
      writeFileSync(keyFile, `${tunnel.privateKey}\n`, { encoding: "utf8", mode: 0o600 });
      // 相手への通信は、トンネルを通さず今の既定経路（2 段目なら 1 段目の段）で出す。
      runIp(["-4", "route", "replace", `${tunnel.endpoint}/32`, ...currentDefault().split(/\s+/)]);
      runIp(["link", "add", TUNNEL_DEVICE, "type", "wireguard"]);
      runWg(["set", TUNNEL_DEVICE, "private-key", keyFile, "peer", TUNNEL_EXIT_PUBLIC_KEY, "endpoint", `${tunnel.endpoint}:${tunnel.port}`, "allowed-ips", "0.0.0.0/0"]);
      rmSync(keyFile, { force: true });
      runIp(["addr", "replace", tunnel.hostAddress, "dev", TUNNEL_DEVICE]);
      runIp(["link", "set", TUNNEL_DEVICE, "up"]);
      // 既定経路は製品（段の規則）が書き換えるため触らず、それより優先される 2 つの経路でトンネルへ向ける。
      for (const half of ["0.0.0.0/1", "128.0.0.0/1"]) runIp(["-4", "route", "replace", half, "via", tunnel.exitAddress, "dev", TUNNEL_DEVICE]);
    },
    disconnect(): void {
      if (!tunnelExists()) return; // 接続していなければ何もしない
      // トンネルへ向けた経路は、トンネルと一緒に消える。
      runIp(["link", "del", TUNNEL_DEVICE]);
      runIp(["-4", "route", "del", `${tunnel.endpoint}/32`]);
    },
  };
}
