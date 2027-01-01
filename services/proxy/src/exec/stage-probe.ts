// 責務: 段コンテナの中から外へ小さな通信を送り、トンネルを通る通信に応答があるかを答える（GET /stage/probe）。経路や規則は変えない。

import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import type { ServerResponse } from "node:http";
import { sendJson } from "../lib/http-json.js";
import { PROBE_DESTINATION } from "./stage-input.js";
import { defaultIsRoot, isStageCommandUnconfirmed, runStageCommand, type StageCommandRunner } from "./stage-shared.js";

// 名前解決の問い合わせの宛先。1 つの事業者の障害を、トンネルの切断と取り違えないよう、複数を使う。
const FIRST_DNS = "8.8.8.8";
const OTHER_DNS = ["9.9.9.9", "1.1.1.1"];
const DNS_TIMEOUT_MS = 1_200;

// ping を 2 回送る。1 つでも応答があれば真（ping は、応答が 1 つも無いとき終了コード 1 を返す）。起動できない失敗は例外にする。
async function ping(destination: string, run: StageCommandRunner, isRoot: () => boolean): Promise<boolean> {
  const args = ["-4", "-n", "-q", "-c", "2", "-i", "0.2", "-W", "1", destination];
  try {
    await (isRoot() ? run("ping", args) : run("sudo", ["-n", "ping", ...args]));
    return true;
  } catch (error) {
    if (typeof (error as { code?: unknown } | null)?.code === "number") return false;
    throw error;
  }
}

/** 目的: 名前解決の問い合わせを送り、何らかの応答があれば真を返す。途中の保存済みの答えで済まないよう、毎回違う名前を使う。 */
export function dnsAnswers(destination: string, port = 53, timeoutMs = DNS_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createSocket("udp4");
    const finish = (answered: boolean): void => {
      clearTimeout(timer);
      socket.close();
      resolve(answered);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    const id = randomBytes(2);
    const labels = [randomBytes(6).toString("hex"), "example", "com"].map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)]));
    // 番号、再帰の要求、質問 1 件、名前、A レコード・インターネット。
    const query = Buffer.concat([id, Buffer.from([1, 0, 0, 1, 0, 0, 0, 0, 0, 0]), ...labels, Buffer.from([0, 0, 1, 0, 1])]);
    socket.on("message", (message) => {
      if (message.subarray(0, 2).equals(id)) finish(true);
    });
    socket.once("error", () => finish(false));
    socket.connect(port, destination, () => socket.send(query, () => undefined));
  });
}

/**
 * 目的: トンネルを通る通信に応答があるかを確かめる。ふだんは名前解決 1 件で済ませ、応答が無いときだけ、別の宛先への名前解決と ping でも確かめる。
 * ping を先に使わないのは、ping を通さない VPN（AdGuard VPN）があり、毎回の確認が遅くなるため。
 * 出力: どれか 1 つでも応答があれば true、どれも無ければ false。
 * 失敗時の方針: ping を起動できない、停止を確認できないコマンドが残っている場合は例外（応答なしと区別する）。
 */
export async function probeTunnel(run: StageCommandRunner = runStageCommand, isRoot: () => boolean = defaultIsRoot, dns: (destination: string) => Promise<boolean> = dnsAnswers): Promise<boolean> {
  if (isStageCommandUnconfirmed()) throw new Error("stage command unconfirmed");
  if (await dns(FIRST_DNS)) return true;
  const others = await Promise.all([...OTHER_DNS.map((destination) => dns(destination)), ping(PROBE_DESTINATION, run, isRoot)]);
  return others.includes(true);
}

/** 目的: GET /stage/probe を処理する。200 { alive }、確かめられなければ 500。 */
export async function handleStageProbe(res: ServerResponse, run: StageCommandRunner = runStageCommand, isRoot: () => boolean = defaultIsRoot): Promise<void> {
  try {
    sendJson(res, 200, { alive: await probeTunnel(run, isRoot) });
  } catch {
    sendJson(res, 500, { error: "probe_failed" });
  }
}
