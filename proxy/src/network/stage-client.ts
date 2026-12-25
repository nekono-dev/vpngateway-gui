// 責務: 段コンテナ（UDS `runner-<提供元>-<deviceId>.sock`）への要求（GET /stage/status・POST /stage-rules・POST /stage/mtu-probe・POST /stage/mtu）を行い、応答を形の検査を通して返す。
// 再試行は、段が混んでいる（429）ときと、状態の取得で段が起動中のとき（接続そのものができない）だけ、上限つきで行う。外部の応答は信用せず、形が違えば失敗として返す。

import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { requireAddress, requireInterface, requireTunnel, type StageRules } from "./chain-rules.js";
import type { StageStatus } from "../exec/stage-endpoints.js";

// 段の識別子（提供元と段の deviceId）。ソケットのパスを作るために使う（検査は呼び出し側で済ませている）。
export interface StageRef {
  provider: string;
  deviceId: string;
}

export type StageReadResult = { ok: true; status: StageStatus } | { ok: false };

// 適用の結果。blocked は、段が遮断を確認できたことを表す（500 の本文）。409・422・通信の失敗では確認できない（false）。
export type StageApplyResult = { ok: true } | { ok: false; blocked: boolean; httpStatus: number | undefined };

// 要求全体の残り時間。ms() は残りのミリ秒を返し、尽きていれば例外を投げる（呼び出し側が期限を判定する）。
export interface TimeBudget {
  ms(): number;
}

// 分割禁止の ping の結果（通ったか）。通信の失敗は ok: false。
export type StageProbeResult = { ok: true; passed: boolean } | { ok: false };
// トンネルの MTU の設定の結果。
export type StageMtuResult = { ok: true } | { ok: false };

// 段の要求は、残り時間（budget）があればその範囲で行う。残りがなければ要求を送らず、予算の例外をそのまま伝える。
export interface StageClient {
  readStatus(ref: StageRef, budget?: TimeBudget): Promise<StageReadResult>;
  applyRules(ref: StageRef, rules: StageRules, budget?: TimeBudget): Promise<StageApplyResult>;
  // 出口の段から、指定の大きさの分割禁止の ping が通るかを問う（宛先は段コンテナ側の固定値）。
  probeMtu(ref: StageRef, payload: number, budget?: TimeBudget): Promise<StageProbeResult>;
  // 出口の段のトンネルの MTU を設定する（段コンテナが検出したトンネル 1 つだけ）。
  setMtu(ref: StageRef, mtu: number, budget?: TimeBudget): Promise<StageMtuResult>;
}

// 偽の転送の境界（試験で段コンテナを差し替える）。期限を超えたら例外にする。
export interface StageTransportResponse {
  status: number;
  body: string;
}
export type StageTransport = (
  socketPath: string,
  method: "GET" | "POST",
  path: string,
  body: string | undefined,
  timeoutMs: number,
) => Promise<StageTransportResponse>;

export interface StageClientOptions {
  // ソケットのあるディレクトリ（省略時は環境変数 CTL_SOCKET_DIR。呼び出しごとに読む）。
  socketDir?: string;
  transport?: StageTransport;
  // 429 のときの再試行の待ち時間と、適用要求の上限回数（省略時は 500 ミリ秒・5 回）。
  retryDelayMs?: number;
  // 段の起動を待つ上限（省略時は 5 秒）。
  startupWaitMs?: number;
}

// 状態の取得の期限。適用の期限は、段の適用（期限 10 秒＋確認の猶予）より長くする。
const STATUS_TIMEOUT_MS = 5_000;
const APPLY_TIMEOUT_MS = 20_000;
// ping（1 回あたり -W 1 の待ち）と MTU の設定の期限。
const MTU_TIMEOUT_MS = 5_000;
const MAX_APPLY_ATTEMPTS = 5;
const DEFAULT_RETRY_DELAY_MS = 500;
// 段の起動を待つ間隔と上限。段コンテナは作り直しの直後、受け口（ソケット）を開くまでに 1 秒ほどかかる提供元がある。
const STARTUP_POLL_MS = 200;
const STARTUP_WAIT_MS = 5_000;
// 応答の大きさの上限（段の応答は小さい。上限を超えたら接続を閉じる）。
const MAX_RESPONSE_BYTES = 64 * 1024;

const STATUS_KEYS = ["eth0Address", "eth1Address", "tunnelIface", "defaultRoute", "rulesPresent"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// 値を IPv4 アドレスとして検査する（null は許す）。形が違えば undefined。
function optionalAddress(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  try {
    return requireAddress(value);
  } catch {
    return undefined;
  }
}

function optionalInterface(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  try {
    return requireInterface(value);
  } catch {
    return undefined;
  }
}

// トンネル名は、網の名前（eth0・eth1）を含まない（requireTunnel の検査）。
function optionalTunnel(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  try {
    return requireTunnel(value);
  } catch {
    return undefined;
  }
}

/**
 * 目的: GET /stage/status の応答の本文を、形を検査して StageStatus にする。
 * 入力: body(応答の本文の文字列)。
 * 出力: 形が正しければ StageStatus、違えば undefined（欠け・余分な項目・型違い・不正なアドレスを含む）。
 */
export function parseStageStatusBody(body: string): StageStatus | undefined {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  if (Object.keys(value).length !== STATUS_KEYS.length || !STATUS_KEYS.every((key) => key in value)) return undefined;
  const eth0Address = optionalAddress(value.eth0Address);
  const eth1Address = optionalAddress(value.eth1Address);
  const tunnelIface = optionalTunnel(value.tunnelIface);
  if (eth0Address === undefined || eth1Address === undefined || tunnelIface === undefined) return undefined;
  if (typeof value.rulesPresent !== "boolean") return undefined;
  let defaultRoute: StageStatus["defaultRoute"] = null;
  if (value.defaultRoute !== null) {
    if (!isRecord(value.defaultRoute)) return undefined;
    const via = optionalAddress(value.defaultRoute.via);
    const dev = optionalInterface(value.defaultRoute.dev);
    if (via === undefined || dev === undefined || dev === null) return undefined;
    defaultRoute = { via, dev };
  }
  return { eth0Address, eth1Address, tunnelIface, defaultRoute, rulesPresent: value.rulesPresent };
}

// 分割禁止の ping の応答（{ passed: boolean }）から passed を読む。形が違えば undefined。
function parsePassedBody(body: string): boolean | undefined {
  try {
    const value: unknown = JSON.parse(body);
    return isRecord(value) && typeof value.passed === "boolean" ? value.passed : undefined;
  } catch {
    return undefined;
  }
}

// 段の受け口がまだ開いていない（ソケットがない・前のコンテナのソケットだけが残っている）失敗か。
function isNotListening(error: unknown): boolean {
  const code = isRecord(error) ? error.code : undefined;
  return code === "ENOENT" || code === "ECONNREFUSED";
}

// 遮断を確認できたかを、500 の本文から読む（真のときだけ確認できた）。
function reportedBlocked(body: string): boolean {
  try {
    const value: unknown = JSON.parse(body);
    return isRecord(value) && value.blocked === true;
  } catch {
    return false;
  }
}

/**
 * 目的: UDS へ HTTP 要求を送り、応答の本文を返す既定の転送。応答の大きさと期限を超えたら接続を閉じて例外にする。
 * 入力: socketPath・method・path・body（省略可）・timeoutMs。
 * 出力: 状態コードと本文。
 */
export const unixStageTransport: StageTransport = (socketPath, method, path, body, timeoutMs) =>
  new Promise((resolve, reject) => {
    const headers = body === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(body) };
    // 期限は要求全体の絶対時間（無通信時間ではない）。応答が少しずつ届き続けても、この時間で打ち切る。
    let timer: ReturnType<typeof setTimeout> | undefined;
    const req = httpRequest({ socketPath, path, method, headers }, (res) => {
      let data = "";
      let size = 0;
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        size += Buffer.byteLength(chunk);
        if (size > MAX_RESPONSE_BYTES) {
          req.destroy(new Error("stage response is too large"));
          return;
        }
        data += chunk;
      });
      res.on("end", () => {
        clearTimeout(timer);
        resolve({ status: res.statusCode ?? 0, body: data });
      });
      res.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    timer = setTimeout(() => req.destroy(new Error("stage request timed out")), timeoutMs);
    req.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    req.end(body);
  });

/**
 * 目的: 段コンテナへの要求のクライアントを作る。
 * 入力: options（ソケットのディレクトリ・転送・再試行の待ち時間）。
 * 出力: StageClient。
 * 失敗時の方針: 通信の失敗・応答の形の違いは、失敗（ok: false）として返す。例外は投げない。
 */
export function createStageClient(options: StageClientOptions = {}): StageClient {
  const transport = options.transport ?? unixStageTransport;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const startupWaitMs = options.startupWaitMs ?? STARTUP_WAIT_MS;
  const socketPathFor = (ref: StageRef): string => {
    const dir = options.socketDir ?? process.env.CTL_SOCKET_DIR ?? "/var/run/vpngw-ctl";
    return join(dir, `runner-${ref.provider}-${ref.deviceId}.sock`);
  };
  return {
    async readStatus(ref, budget) {
      const startupEnd = Date.now() + startupWaitMs;
      let response: StageTransportResponse;
      for (;;) {
        // 期限の計算は、通信の失敗とは別に行う（予算が尽きた例外は、失敗として握りつぶさない）。
        const timeoutMs = budget === undefined ? STATUS_TIMEOUT_MS : budget.ms();
        try {
          response = await transport(socketPathFor(ref), "GET", "/stage/status", undefined, timeoutMs);
          break;
        } catch (error) {
          // 起動中の段だけ、少し待って読み直す。上限を過ぎたら失敗にする。
          if (!isNotListening(error) || Date.now() >= startupEnd) return { ok: false };
          await new Promise((resolve) => setTimeout(resolve, STARTUP_POLL_MS));
        }
      }
      if (response.status !== 200) return { ok: false };
      const status = parseStageStatusBody(response.body);
      return status === undefined ? { ok: false } : { ok: true, status };
    },
    async applyRules(ref, rules, budget) {
      // 段の受け口の形（kind・routeCommands・nftScript だけ）に合わせる。
      const body = JSON.stringify({ kind: rules.kind, routeCommands: rules.routeCommands, nftScript: rules.nftScript });
      for (let attempt = 1; ; attempt += 1) {
        // 再試行のたびに残りの時間を計る（残りが尽きていれば、送らずに予算の例外を伝える）。
        const timeoutMs = budget === undefined ? APPLY_TIMEOUT_MS : budget.ms();
        let response: StageTransportResponse;
        try {
          response = await transport(socketPathFor(ref), "POST", "/stage-rules", body, timeoutMs);
        } catch {
          return { ok: false, blocked: false, httpStatus: undefined };
        }
        if (response.status === 200) return { ok: true };
        // 段が混んでいる（429）だけ、少し待って再試行する。上限に達したら失敗にする。
        if (response.status === 429 && attempt < MAX_APPLY_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
          continue;
        }
        return {
          ok: false,
          blocked: response.status === 500 && reportedBlocked(response.body),
          httpStatus: response.status,
        };
      }
    },
    async probeMtu(ref, payload, budget) {
      const timeoutMs = budget === undefined ? MTU_TIMEOUT_MS : budget.ms();
      let response: StageTransportResponse;
      try {
        response = await transport(socketPathFor(ref), "POST", "/stage/mtu-probe", JSON.stringify({ payload }), timeoutMs);
      } catch {
        return { ok: false };
      }
      if (response.status !== 200) return { ok: false };
      const passed = parsePassedBody(response.body);
      return passed === undefined ? { ok: false } : { ok: true, passed };
    },
    async setMtu(ref, mtu, budget) {
      const timeoutMs = budget === undefined ? MTU_TIMEOUT_MS : budget.ms();
      let response: StageTransportResponse;
      try {
        response = await transport(socketPathFor(ref), "POST", "/stage/mtu", JSON.stringify({ mtu }), timeoutMs);
      } catch {
        return { ok: false };
      }
      return response.status === 200 ? { ok: true } : { ok: false };
    },
  };
}
