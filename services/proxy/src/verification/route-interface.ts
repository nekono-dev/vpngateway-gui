// 責務: 設定の動作検証が、宛先への通信の出口のインターフェースを`ip route get`で確かめる（迂回の印の経路・出口の網からの経路）。
// パケットは送らず、カーネルの経路選択の結果だけを読む。

import { spawn } from "node:child_process";

const IP_BIN = process.env.IP_BIN ?? "ip";

/**
 * 目的: `ip route get <宛先>`の標準出力から、経路が出力されるインターフェース名を抽出する。
 *      ネットワークI/Oを伴わない純粋関数。
 * 入力: output(`ip route get`の標準出力文字列。先頭行に経路、2行目以降にキャッシュ情報等が続きうる)。
 * 出力: 先頭の非空行の`dev <IF名>`部分。`dev`トークンが見当たらない場合はundefined。
 * 例: parseRouteGetInterface("1.1.1.1 dev tun0 table 880 src 172.16.219.2 uid 0\n    cache\n")
 *     // => "tun0"
 */
export function parseRouteGetInterface(output: string): string | undefined {
  const firstLine = output.split("\n").find((line) => line.trim().length > 0);
  if (!firstLine) return undefined;

  const tokens = firstLine.trim().split(/\s+/);
  const devIndex = tokens.indexOf("dev");
  if (devIndex === -1 || devIndex + 1 >= tokens.length) return undefined;
  return tokens[devIndex + 1];
}

/**
 * 目的: 宛先への通信が出ていくインターフェース名を、カーネルの経路選択結果から得る（`ip -4 route get <宛先>`。パケットは送らない）。
 * 入力: address(宛先のIPv4アドレス), fwmark(省略可。付けた場合は迂回の印の経路を問い合わせる),
 *       from(省略可。送信元アドレス。出口の網のホスト側アドレス発の通信の経路を問い合わせる)。
 * 出力: インターフェース名。取得できない場合はundefined。
 * 例: await getRouteInterface("203.0.113.5", 0x100) // => "eth0"
 */
export function getRouteInterface(address: string, fwmark?: number, from?: string): Promise<string | undefined> {
  const args = [
    "-4",
    "route",
    "get",
    address,
    ...(from === undefined ? [] : ["from", from]),
    ...(fwmark === undefined ? [] : ["mark", `0x${fwmark.toString(16)}`]),
  ];
  return new Promise((resolve) => {
    const child = spawn(IP_BIN, args, { stdio: ["ignore", "pipe", "ignore"] });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.on("error", () => resolve(undefined));
    child.on("exit", (code) => {
      resolve(code === 0 ? parseRouteGetInterface(stdout) : undefined);
    });
  });
}
