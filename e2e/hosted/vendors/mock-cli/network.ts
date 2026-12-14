// 責務: モック CLI の接続・切断に伴う経路の操作。段コンテナの中にトンネル役のインターフェース（vpn0）を作り、既定経路をそこへ移す。切断で退避した既定経路に戻し、vpn0 を消す（要件 3.1・3.2 の模擬）。
// 段コンテナを作り直すと、中の経路とインターフェースは消える。接続の有無はカーネルの状態で確かめ、退避の保存は接続のたびに今の既定経路で更新する。

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** コマンドの実行の差し替え点（テストでは偽のカーネルに置き換える）。 */
export type RunIp = (args: readonly string[]) => string;

/**
 * 既定の実行: ip を呼ぶ。段コンテナのランナーは root で動くため、そのまま呼ぶ（root でなければ sudo。vendors の Dockerfile の sudoers で ip を許可）。
 */
export const runIpWithSudo: RunIp = (args) =>
  process.getuid?.() === 0
    ? execFileSync("ip", [...args], { encoding: "utf8" })
    : execFileSync("sudo", ["-n", "ip", ...args], { encoding: "utf8" });

/** トンネル役のインターフェース名（段コンテナの中。外の網の eth0 と段の間の網の eth1 とは別の名前）。 */
export const TUNNEL_DEVICE = "vpn0";
/** トンネルの端（モック側）のアドレスと、トンネルの出口側のアドレス（既定経路の次ホップ）。 */
export const TUNNEL_HOST_ADDRESS = "10.66.0.1/30";
export const TUNNEL_EXIT_ADDRESS = "10.66.0.2";

/**
 * 目的: 接続・切断の経路操作を行う Network を作る。
 * 入力: stateFile（退避した既定経路を保存する場所。状態の保存先と同じ場所でよい）、runIp（ip の実行。既定は ip を呼ぶ）。
 * 出力: connect（トンネルを作り既定経路を移す）と disconnect（既定経路を戻し、トンネルを消す）。
 * 失敗時の方針: ip が失敗すれば例外をそのまま投げる（経路が変わったまま成功扱いにしない）。
 */
export function createNetwork(stateFile: string, runIp: RunIp = runIpWithSudo) {
  const readSaved = (): string | undefined => (existsSync(stateFile) ? readFileSync(stateFile, "utf8").trim() : undefined);
  const currentDefault = (): string => (runIp(["-4", "route", "show", "default"]).split("\n")[0] ?? "").replace(/^default\s+/, "").trim();
  const tunnelExists = (): boolean => runIp(["-o", "link", "show"]).split("\n").some((line) => line.split(": ")[1] === TUNNEL_DEVICE);

  return {
    connect(): void {
      // 既に vpn0 経由なら何もしない（カーネルの状態で確かめる。コンテナの作り直しで消えていれば張り直す）
      if (currentDefault() === `via ${TUNNEL_EXIT_ADDRESS} dev ${TUNNEL_DEVICE}`) return;
      mkdirSync(dirname(stateFile), { recursive: true });
      writeFileSync(stateFile, `${currentDefault()}\n`, "utf8");
      if (!tunnelExists()) runIp(["link", "add", TUNNEL_DEVICE, "type", "dummy"]);
      runIp(["addr", "replace", TUNNEL_HOST_ADDRESS, "dev", TUNNEL_DEVICE]);
      runIp(["link", "set", TUNNEL_DEVICE, "up"]);
      runIp(["-4", "route", "replace", "default", "via", TUNNEL_EXIT_ADDRESS, "dev", TUNNEL_DEVICE]);
    },
    disconnect(): void {
      const saved = readSaved();
      if (saved === undefined) return; // 接続していなければ何もしない
      runIp(["-4", "route", "replace", "default", ...saved.split(/\s+/)]);
      if (tunnelExists()) runIp(["link", "del", TUNNEL_DEVICE]);
      rmSync(stateFile, { force: true });
    },
  };
}
