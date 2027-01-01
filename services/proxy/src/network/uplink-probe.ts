// 責務: ホストの回線（VPN を通さない経路）が外へ通じているかを、外部のサーバへの TCP 接続で確かめる。

import { connect } from "node:net";

const DESTINATIONS = ["1.1.1.1", "8.8.8.8", "9.9.9.9"];
const PORT = 443;
const TIMEOUT_MS = 2_000;

/** 目的: 1 つの宛先から TCP の応答があるかを返す（接続を断る応答も含む）。接続したらすぐに閉じる。 */
export function tcpResponds(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: timeoutMs });
    const finish = (connected: boolean): void => {
      socket.destroy();
      resolve(connected);
    };
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    // 接続を断られた（応答が返った）なら、回線は通じている。
    socket.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ECONNREFUSED"));
  });
}

/** 目的: 回線が外へ通じているか。どれか 1 つの宛先から応答があれば真。 */
export async function isUplinkReachable(connects: (host: string) => Promise<boolean> = (host) => tcpResponds(host, PORT, TIMEOUT_MS)): Promise<boolean> {
  return Promise.any(DESTINATIONS.map(async (host) => {
    if (!(await connects(host))) throw new Error("unreachable");
    return true;
  })).catch(() => false);
}
