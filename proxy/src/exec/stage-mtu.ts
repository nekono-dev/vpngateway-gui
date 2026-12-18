// 責務: 段コンテナの通信サイズの操作を行う。分割禁止の ping で大きさが通るかを答える（POST /stage/mtu-probe）と、トンネルの MTU を設定する（POST /stage/mtu）。
// 値は stage-input.ts で検査し、外部コマンドは未確認のプロセスグループが残っていれば起動せず、起動は 2.7 と同じ権限の扱い（非 root は sudo -n）で行う。

import type { IncomingMessage, ServerResponse } from "node:http";
import { sendJson } from "../lib/http-json.js";
import { readStageState, toStageStatus } from "./stage-endpoints.js";
import { readSmallJsonBody, type SmallJsonBody } from "./stage-body.js";
import { parseMtuProbeRequest, parseMtuRequest, PROBE_DESTINATION } from "./stage-input.js";
import { StageQueueFullError, withStageLock } from "./stage-rules.js";
import {
  defaultIsRoot,
  isStageCommandUnconfirmed,
  runStageCommand,
  StageCommandTimeoutError,
  StageCommandUnconfirmedError,
  type StageCommandRunner,
} from "./stage-shared.js";

// 未確認のプロセスグループが残っているため、外部コマンドを起動しなかった。
class UnconfirmedBeforeLaunchError extends Error {
  constructor() {
    super("stage command unconfirmed before launch");
    this.name = "UnconfirmedBeforeLaunchError";
  }
}

// ping（分割禁止の測定）が実行中か。同時に 1 件だけ許す。
let probeRunning = false;

function isUnconfirmed(error: unknown): boolean {
  return error instanceof UnconfirmedBeforeLaunchError || error instanceof StageCommandUnconfirmedError;
}

// 起動の直前に、未確認の有無を同期で確かめてから起動する（確認と起動の間に await を挟まない）。非 root は sudo -n を経由する。
function launch(run: StageCommandRunner, isRoot: () => boolean, command: "ping" | "ip", args: string[]): Promise<string> {
  if (isStageCommandUnconfirmed()) return Promise.reject(new UnconfirmedBeforeLaunchError());
  return isRoot() ? run(command, args) : run("sudo", ["-n", command, ...args]);
}

/**
 * 目的: 指定の大きさの分割禁止の ping が、固定の宛先まで通るかを判定する。
 * 入力: payload(検査を通った ping の大きさ), run(外部コマンドの実行), isRoot(root かどうか)。
 * 出力: 応答があれば true。応答がない（終了コード非 0）・期限切れは false（通らなかった）。
 * 失敗時の方針: 起動できない失敗と、未確認のプロセスグループは例外のまま上へ返す（呼び出し側で 500 と 409 にする）。
 */
export async function probePayload(payload: number, run: StageCommandRunner = runStageCommand, isRoot: () => boolean = defaultIsRoot): Promise<boolean> {
  try {
    await launch(run, isRoot, "ping", ["-4", "-M", "do", "-c", "1", "-W", "1", "-s", String(payload), PROBE_DESTINATION]);
    return true;
  } catch (error) {
    if (isUnconfirmed(error)) throw error;
    if (error instanceof StageCommandTimeoutError) return false;
    // 終了コード非 0（応答がない・大きすぎる）は数値の code を持つ。起動の失敗（ENOENT など）は文字列の code で、通らなかったとは限らないため例外にする。
    if (typeof (error as { code?: unknown } | null)?.code === "number") return false;
    throw error;
  }
}

// 本文を読んで検査する共通の処理。失敗の応答を書いたら undefined を返す。
async function readBody(req: IncomingMessage, res: ServerResponse, parse: (value: unknown) => number | undefined): Promise<number | undefined> {
  const body: SmallJsonBody = await readSmallJsonBody(req);
  if (body.kind === "too_large") {
    sendJson(res, 413, { error: "body_too_large" });
    return undefined;
  }
  const value = body.kind === "ok" ? parse(body.value) : undefined;
  if (value === undefined) {
    sendJson(res, 400, { error: "invalid_request" });
    return undefined;
  }
  return value;
}

/**
 * 目的: POST /stage/mtu-probe の要求を処理する。大きさの検査、ping の実行、結果の応答。
 * 入力: req(受信リクエスト), res(応答先), run(外部コマンドの実行), isRoot(root かどうか)。
 * 出力: なし（副作用として応答を書く）。200 { passed }、400 検査の失敗、413 本文が大きすぎる、409 未確認、500 起動の失敗。
 */
export async function handleStageMtuProbe(req: IncomingMessage, res: ServerResponse, run: StageCommandRunner = runStageCommand, isRoot: () => boolean = defaultIsRoot): Promise<void> {
  const payload = await readBody(req, res, parseMtuProbeRequest);
  if (payload === undefined) return;
  // ping は同時に 1 件だけ。実行中に届いた測定は待たせず 429 で拒否する（子プロセスを増やさない）。
  if (probeRunning) {
    sendJson(res, 429, { error: "stage_busy" });
    return;
  }
  probeRunning = true;
  try {
    sendJson(res, 200, { passed: await probePayload(payload, run, isRoot) });
  } catch (error) {
    if (isUnconfirmed(error)) sendJson(res, 409, { error: "stage_command_unconfirmed" });
    else sendJson(res, 500, { error: "probe_failed" });
  } finally {
    probeRunning = false;
  }
}

/**
 * 目的: POST /stage/mtu の要求を処理する。対象は実状態で検出したトンネル 1 つだけ（eth0・eth1 は対象外）。
 * 入力: req(受信リクエスト), res(応答先), run(外部コマンドの実行), isRoot(root かどうか)。
 * 出力: なし（副作用として応答を書く）。200 { ok }、400 検査の失敗、413 本文が大きすぎる、409 未確認、422 トンネルがない、500 設定の失敗。
 * 排他: 規則の適用と同じ段の直列化の中で、トンネルの検出から設定までを行う。
 */
export async function handleStageMtu(req: IncomingMessage, res: ServerResponse, run: StageCommandRunner = runStageCommand, isRoot: () => boolean = defaultIsRoot): Promise<void> {
  // 要求の受け付けの最初から、応答が閉じられたかを見る。待機の後に切断済みなら、設定せずに終わる。
  let clientGone = false;
  res.once("close", () => {
    clientGone = true;
  });
  const mtu = await readBody(req, res, parseMtuRequest);
  if (mtu === undefined) return;
  try {
    const outcome = await withStageLock(async () => {
      if (clientGone) return "gone" as const;
      if (isStageCommandUnconfirmed()) throw new UnconfirmedBeforeLaunchError();
      const tunnel = toStageStatus(await readStageState(run, isRoot)).tunnelIface;
      if (tunnel === null) return "no_tunnel" as const;
      await launch(run, isRoot, "ip", ["link", "set", "dev", tunnel, "mtu", String(mtu)]);
      return "ok" as const;
    });
    if (outcome === "gone") return;
    if (outcome === "no_tunnel") sendJson(res, 422, { error: "no_tunnel" });
    else sendJson(res, 200, { ok: true });
  } catch (error) {
    if (error instanceof StageQueueFullError) sendJson(res, 429, { error: "stage_busy" });
    else if (isUnconfirmed(error)) sendJson(res, 409, { error: "stage_command_unconfirmed" });
    else sendJson(res, 500, { error: "mtu_failed" });
  }
}
