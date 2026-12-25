// 責務: APIコンテナから、Gateway 制御 UDS（HTTP または任意 mTLS）へ、runner 宛（コマンド実行・利用可否）と
// ネットワーク機能宛（設定反映・稼働状況・接続状態の再確認）の要求を送信する。
// 「ゲートウェイとの内部通信仕様」参照。この経路はOpenAPI非公開の内部チャネル。
// API と Gateway は専用 UDS と1つのHTTP/1.1 keep-alive接続プールを共有し、runnerごとの個別プールは持たない。

import { Agent } from "undici";
import { connect as connectTls } from "node:tls";
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { GatewayStatusSchema, type GatewayStatus } from "../schemas/gateway.js";
import { GatewaySettingsResultSchema, type GatewaySettingsResult } from "../schemas/settings.js";
import { GatewayUnreachableError, ProxyUnavailableError, ProxyTimeoutError, GatewayProtectionMismatchError, HostControlUnavailableError, RebootAlreadyRequestedError } from "../errors.js";
import { loadGatewayTransportOptions } from "./gateway-tls-options.js";
import { getActiveProvider } from "../providers/active-provider-store.js";

const gatewayTransport = loadGatewayTransportOptions();

// Gateway は別コンテナ・別プロセスで動くため、TypeScriptの型だけでは実際のレスポンス形状を保証できない
// （バージョン不一致・実装ミス等でプロトコルが乖離する可能性がある）。UDS経由の内部通信とはいえ、
// 誤った形状のレスポンスをそのままExecResultとして扱うと後続処理で不可解な失敗を招くため、実行時に検証する。
const ExecResultSchema = Type.Object({
  exitCode: Type.Union([Type.Number(), Type.Null()]),
  stdout: Type.String(),
  stderr: Type.String(),
});

// 証明書ファイルの読み込みは、モジュール読み込み時ではなく初回リクエスト時まで遅延させる（証明書未配置の
// 環境でもモジュール自体は読み込めるようにするため。失敗時はProxyUnavailableError等へ変換される呼び出し元の
// try/catchが自然に効く）。
let gatewayAgent: Agent | undefined;
function getGatewayAgent(): Agent {
  if (!gatewayAgent) {
    gatewayAgent = new Agent({ connect: gatewayTransport.connect });
  }
  return gatewayAgent;
}

let reconnectDelayMs = 100;
let reconnectAt = 0;
// 失敗が続く間の再接続待機は100msから倍増し、負荷を抑えるため5秒で頭打ちにする。
const MAX_RECONNECT_DELAY_MS = 5000;

const GATEWAY_TLS_DIAGNOSTIC_CATEGORIES: Readonly<Record<string, string>> = {
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "certificate_authority_invalid",
  SELF_SIGNED_CERT_IN_CHAIN: "certificate_authority_invalid",
  DEPTH_ZERO_SELF_SIGNED_CERT: "certificate_authority_invalid",
  UNABLE_TO_GET_ISSUER_CERT: "certificate_authority_invalid",
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: "certificate_authority_invalid",
  CERT_HAS_EXPIRED: "certificate_expired",
  CERT_NOT_YET_VALID: "certificate_not_yet_valid",
  ERR_TLS_CERT_ALTNAME_INVALID: "certificate_name_mismatch",
  ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED: "client_certificate_rejected",
  ERR_SSL_TLSV1_ALERT_CERTIFICATE_REQUIRED: "client_certificate_rejected",
};

/** TLS の検証失敗だけを、秘密情報を含めず運用ログへ記録する。 */
function logGatewayTlsFailure(error: unknown): void {
  const visited = new Set<unknown>();
  let current = error;
  while (current instanceof Error && !visited.has(current)) {
    visited.add(current);
    const code = (current as NodeJS.ErrnoException).code;
    const category = code === undefined ? undefined : GATEWAY_TLS_DIAGNOSTIC_CATEGORIES[code];
    if (code !== undefined && category !== undefined) {
      console.warn(JSON.stringify({ level: "warn", event: "gateway_tls_validation_failed", code, category }));
      return;
    }
    current = (current as Error & { cause?: unknown }).cause;
  }
}

interface GatewayDeadline {
  expiresAt: number;
  signal: AbortSignal;
}

async function requestGateway(options: Parameters<Agent["request"]>[0], deadline?: GatewayDeadline) {
  const waitMs = reconnectAt - Date.now();
  if (waitMs > 0) {
    const boundedWait = deadline === undefined ? waitMs : Math.min(waitMs, Math.max(0, deadline.expiresAt - Date.now()));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(done, boundedWait);
      function done() {
        deadline?.signal.removeEventListener("abort", abort);
        resolve();
      }
      function abort() {
        clearTimeout(timer);
        reject(deadline?.signal.reason ?? new Error("gateway request deadline exceeded"));
      }
      deadline?.signal.addEventListener("abort", abort, { once: true });
    });
  }
  const remainingMs = deadline === undefined ? undefined : deadline.expiresAt - Date.now();
  if (remainingMs !== undefined && remainingMs <= 0) throw new ProxyTimeoutError("gateway request exceeded its total deadline");
  try {
    const response = await getGatewayAgent().request({
      ...options,
      origin: gatewayTransport.origin,
      ...(deadline === undefined ? {} : { signal: deadline.signal }),
    });
    reconnectDelayMs = 100;
    reconnectAt = 0;
    return response;
  } catch (error) {
    logGatewayTlsFailure(error);
    if (gatewayTransport.origin.startsWith("http://") && hasWrittenRequest(error) && await isTlsListener()) {
      throw new GatewayProtectionMismatchError("API と Gateway の通信保護設定が一致しません");
    }
    const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
    if (code === "ENOENT" || code === "ECONNREFUSED" || code === "ECONNRESET") {
      reconnectAt = Date.now() + reconnectDelayMs;
      reconnectDelayMs = Math.min(MAX_RECONNECT_DELAY_MS, reconnectDelayMs * 2);
    }
    throw error;
  }
}

/** エラーに含まれる socket 情報で、接続後に要求を書き込んだ失敗だけを選ぶ。 */
function hasWrittenRequest(error: unknown): boolean {
  let current: unknown = error;
  const visited = new Set<unknown>();
  while (current instanceof Error && !visited.has(current)) {
    visited.add(current);
    const socket = (current as Error & { socket?: { bytesWritten?: number } }).socket;
    if (socket && typeof socket.bytesWritten === "number" && socket.bytesWritten > 0) return true;
    current = (current as Error & { cause?: unknown }).cause;
  }
  return false;
}

/** HTTP 要求後の reset 時だけ、同じ UDS へ TLS ClientHello を送り listener の方式を確認する。 */
function isTlsListener(): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = connectTls({
      path: gatewayTransport.socketPath,
      servername: "GATEWAY_TLS_SERVER_NAME" in process.env ? process.env.GATEWAY_TLS_SERVER_NAME : "gateway.local",
      rejectUnauthorized: false,
    });
    const finish = (isTls: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(isTls);
    };
    socket.setTimeout(500, () => finish(false));
    socket.once("secureConnect", () => finish(true));
    socket.once("error", (error: NodeJS.ErrnoException) => {
      // 接続できずに終わった socket は、型の定義と違って null を返す（proxy の再起動中など）。
      const certificate = socket.getPeerCertificate() as ReturnType<typeof socket.getPeerCertificate> | null;
      const receivedCertificate = certificate?.raw !== undefined;
      const receivedTlsAlert = error.code?.startsWith("ERR_SSL_TLSV1_ALERT") === true || /tlsv1 alert|tls alert/i.test(error.message);
      finish(receivedCertificate || receivedTlsAlert);
    });
  });
}

export interface ExecInput {
  vendor: string;
  binary: string;
  resolvedArgv: string[];
  timeoutMs: number;
  // 設定した場合、プロキシ側はプロセスの終了を待たずstdoutがこの正規表現(文字列)に一致した時点で応答する
  // （`login`アクション用、profile.schema.tsの`ActionDef.completionPattern`参照）。
  completionPattern?: string;
  // 設定した場合、プロキシ側は子プロセスの標準入力へ書き込んで閉じる（ユーザー名・パスワード入力型のログイン用）。
  // パスワード等の秘密情報を含みうるため、この値をログ・エラー応答へ出してはならない。
  stdin?: string;
}

export interface ExecResult {
  // null: completionPatternに一致し応答した時点ではプロセスがまだ終了していないことを表す。
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/**
 * 目的: 解決済みコマンドを、そのベンダーのランナーの`/runners/<ID>/exec`へ送信し、実行結果を取得する
 *      （`proxy`が対応する`runner-<ID>.sock`へUDS転送する）。
 * 入力: providerId(実行先のベンダーID), input(vendor/binary/resolvedArgv/timeoutMs)。
 * 出力: ExecResult(exitCode/stdout/stderr)。
 * 失敗時の方針: ゲートウェイへの接続失敗（証明書未配置・未起動等）はProxyUnavailableError、
 *              応答タイムアウトはProxyTimeoutErrorへ変換して投げる（呼び出し元で502/504にマッピングする）。
 */
export async function executeVendorCommand(providerId: string, input: ExecInput, runnerSlot?: string): Promise<ExecResult> {
  const bodyTimeout = input.timeoutMs + 2000;
  if (runnerSlot !== undefined && !/^[a-z0-9-]+$/.test(runnerSlot)) {
    throw new Error("runner slot の形式が不正です");
  }

  try {
    const response = await requestGateway({
      path: runnerSlot === undefined ? `/runners/${providerId}/exec` : `/runners/${providerId}/${runnerSlot}/exec`,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      bodyTimeout,
      headersTimeout: bodyTimeout,
    });
    // 状態コードを先に見る。プロキシは、ランナーに届かないとき 502（runner_unavailable）、応答しないとき 504 を返す。
    // これらを ExecResult の形状として検証すると、原因（ランナーの停止）が 500 の一般エラーに隠れてしまう。
    if (response.statusCode !== 200) {
      await response.body.text().catch(() => undefined);
      if (response.statusCode === 502) throw new ProxyUnavailableError(`runner unavailable (proxy status 502) for ${providerId}`);
      if (response.statusCode === 504) throw new ProxyTimeoutError(`runner did not respond (proxy status 504) for ${providerId}`);
      throw new Error(`unexpected status from proxy: ${response.statusCode}`);
    }
    const body: unknown = await response.body.json();
    if (!Value.Check(ExecResultSchema, body)) {
      const errors = [...Value.Errors(ExecResultSchema, body)].slice(0, 5);
      throw new Error(`unexpected response shape from proxy: ${JSON.stringify(errors)}`);
    }
    return body;
  } catch (error) {
    throw toProxyClientError(error);
  }
}

/** 段 runner に allowlist 検証済みのネットワーク規則を投入する。 */
export async function applyStageRules(providerId: string, runnerSlot: string, input: { teardownCommands: string[]; nftRules: string; ipCommands: string[] }): Promise<void> {
  if (!/^[a-z0-9-]+$/.test(providerId) || !/^[a-z0-9-]+$/.test(runnerSlot)) throw new Error("runner identity is invalid");
  try {
    const response = await requestGateway({ path: `/runners/${providerId}/${runnerSlot}/stage-rules`, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input), bodyTimeout: 30_000, headersTimeout: 30_000 });
    if (response.statusCode !== 200) { await response.body.text().catch(() => undefined); throw new Error(`stage rules rejected: ${response.statusCode}`); }
    await response.body.json();
  } catch (error) { throw toProxyClientError(error); }
}

// 経路の通信の扱い（PUT /net/chain の traffic）。
export type ChainTrafficMode = "open" | "blocked" | "off";

// 経路の適用の要求。stages は入口から出口の順に、配置済みの段だけを入れる。
export interface ChainApplyInput {
  stages: Array<{ deviceId: string; provider: string }>;
  length: number;
  traffic: ChainTrafficMode;
  // 通信を出す段の位置（open のときだけ。省略は出口）。
  openTo?: number;
}

// 経路の適用の結果。成功なら通信の最大サイズ（open のときだけ）。失敗なら、遮断を確認できたか。
// 失敗の理由（reason）は proxy が返した語（例: nft_apply_failed）。監査ログに残すため、返せるときだけ付ける。
export type ChainApplyOutcome = { ok: true; mtu?: number } | { ok: false; blocked: boolean; reason?: string };

const ChainApplyOkSchema = Type.Object({
  stages: Type.Array(Type.Object({ deviceId: Type.String(), tunnelInterface: Type.Union([Type.String(), Type.Null()]) })),
  traffic: Type.Union([Type.Literal("open"), Type.Literal("blocked"), Type.Literal("off")]),
  mtu: Type.Optional(Type.Number()),
});

/**
 * 目的: 経路の内容（段の一覧・段数・通信の扱い）をネットワークコンテナの `PUT /net/chain` へ送り、実物に合わせてもらう。
 * 入力: input（段・段数・通信の扱い）。
 * 出力: 成功は { ok: true, mtu? }、失敗（409 など）は { ok: false, blocked }。blocked は遮断を確認できたか。
 * 失敗時の方針: 応答の形が合わない・通信の失敗・時間切れは例外に変換して投げる（呼び出し元が失敗として扱う）。
 */
export async function applyChain(input: ChainApplyInput): Promise<ChainApplyOutcome> {
  try {
    const response = await requestGateway({
      path: "/net/chain",
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      bodyTimeout: 30_000,
      headersTimeout: 30_000,
    });
    if (response.statusCode === 200) {
      const body: unknown = await response.body.json();
      if (!Value.Check(ChainApplyOkSchema, body)) {
        throw new Error("unexpected chain response shape");
      }
      return body.mtu === undefined ? { ok: true } : { ok: true, mtu: body.mtu };
    }
    const failure: unknown = await response.body.json().catch(() => undefined);
    const blocked = typeof failure === "object" && failure !== null && (failure as { blocked?: unknown }).blocked === true;
    const reason = typeof failure === "object" && failure !== null ? (failure as { reason?: unknown }).reason : undefined;
    return typeof reason === "string" ? { ok: false, blocked, reason } : { ok: false, blocked };
  } catch (error) {
    throw toProxyClientError(error);
  }
}

/**
 * 目的: ユーザ向け設定の最新値をネットワークコンテナの`/net/settings`へ通知し、nftables等への実反映を要求する。
 *      `executeVendorCommand`（VPNベンダーCLI実行系）とは別の内部プロトコルのため、最初から関数を分離する
 * 入力: settings(UserSettings全体)。
 * 出力: succeededは設定処理の成功、appliedは透過ゲートウェイの実効状態。
 *       旧proxyはsucceededを返さないため、HTTP 200なら成功として扱う。
 * 失敗時の方針: executeVendorCommandと同じ分類でProxyUnavailableError/ProxyTimeoutErrorへ変換して投げる
 *              （呼び出し元で502/504にマッピングする）。
 * 例: await notifySettings({ killSwitch: true, transparentGatewayEnabled: true, ... })
 */
export async function notifySettings(settings: Record<string, unknown>): Promise<GatewaySettingsResult> {
  const controller = new AbortController();
  const deadline: GatewayDeadline = { expiresAt: Date.now() + 5000, signal: controller.signal };
  const deadlineTimer = setTimeout(
    () => controller.abort(new ProxyTimeoutError("gateway request exceeded its total deadline")),
    5000,
  );
  try {
    const response = await requestGateway({
      path: "/net/settings",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...settings, activeProviderId: (() => { try { return getActiveProvider().id; } catch { return undefined; } })() }),
      bodyTimeout: 5000,
      headersTimeout: 5000,
    }, deadline);
    if (response.statusCode !== 200) {
      await response.body.text().catch(() => undefined);
      throw new Error(`unexpected status from proxy: ${response.statusCode}`);
    }
    const body: unknown = await response.body.json();
    if (!Value.Check(GatewaySettingsResultSchema, body)) {
      const errors = [...Value.Errors(GatewaySettingsResultSchema, body)].slice(0, 5);
      throw new Error(`unexpected response shape from proxy: ${JSON.stringify(errors)}`);
    }
    return body;
  } catch (error) {
    throw toProxyClientError(error);
  } finally {
    clearTimeout(deadlineTimer);
  }
}

/**
 * 目的: ネットワークコンテナの`/net/status`から透過ゲートウェイ等の実際の稼働状況を取得する（読み取り専用）。
 * 入力: なし。
 * 出力: GatewayStatus（スキーマはschemas/gateway.ts。プロキシのレスポンス形状を実行時に検証する）。
 * 失敗時の方針: 他の内部通信と同じ分類でProxyUnavailableError/ProxyTimeoutErrorへ変換して投げる
 *              （呼び出し元で502/504にマッピングする）。ポーリング用途のため短いタイムアウトとする。
 * 例: const { transparentGateway } = await fetchProxyStatus();
 */
export async function fetchProxyStatus(): Promise<GatewayStatus> {
  try {
    const response = await requestGateway({
      path: "/net/status",
      method: "GET",
      bodyTimeout: 3000,
      headersTimeout: 3000,
    });
    const body: unknown = await response.body.json();
    if (!Value.Check(GatewayStatusSchema, body)) {
      const errors = [...Value.Errors(GatewayStatusSchema, body)].slice(0, 5);
      throw new Error(`unexpected response shape from proxy: ${JSON.stringify(errors)}`);
    }
    return body;
  } catch (error) {
    throw toProxyClientError(error);
  }
}

/**
 * 目的: ベンダーのランナーが応答するか（利用可能か）を確認する。段（デバイス）を指定すると、その段のランナーを確かめる。
 * 入力: providerId(確認するベンダーID)、runnerSlot(段の番号。省略時は既存のランナー）。
 * 出力: 200で応答すればtrue。ソケットが無い・接続拒否・タイムアウト・証明書未配置・想定外の応答はfalse
 *      （例外にしない）。
 * 副作用: なし（ランナー内でCLIは起動されない）。一覧表示を遅くしないよう短いタイムアウトにする。
 * 例: await checkRunnerHealth("vendorb", "a1b2c3") // => false（ランナー未起動）
 */
export async function checkRunnerHealth(providerId: string, runnerSlot?: string): Promise<boolean> {
  try {
    const response = await requestGateway({
      path: runnerSlot === undefined ? `/runners/${providerId}/health` : `/runners/${providerId}/${runnerSlot}/health`,
      method: "GET",
      bodyTimeout: 2000,
      headersTimeout: 2000,
    });
    await response.body.dump();
    return response.statusCode === 200;
  } catch {
    return false;
  }
}

/**
 * 目的: 段のトンネルの実状態を、段ランナーの GET /stage/status で確かめる（CLI の報告とは別に、実際のトンネルの有無を見る）。
 * 入力: providerId（提供元）、runnerSlot（段の番号。英小文字・数字・ハイフンのみ）。
 * 出力: トンネルの名前（tunnelIface）。トンネルが無ければ null。
 * 失敗時の方針: 通信失敗・想定外の応答・段の番号の形の不正は例外（呼び出し側が確かめられなかったこととして数える）。
 */
export async function requestStageTunnel(providerId: string, runnerSlot: string): Promise<string | null> {
  if (!/^[a-z0-9-]+$/.test(runnerSlot)) throw new Error("runner slot の形式が不正です");
  const response = await requestGateway({
    path: `/runners/${providerId}/${runnerSlot}/stage/status`,
    method: "GET",
    bodyTimeout: 5000,
    headersTimeout: 5000,
  }).catch((error: unknown) => {
    throw toProxyClientError(error);
  });
  if (response.statusCode !== 200) {
    await response.body.text().catch(() => undefined);
    throw new Error(`unexpected status from proxy: ${response.statusCode}`);
  }
  const body: unknown = await response.body.json();
  const tunnel = typeof body === "object" && body !== null ? (body as { tunnelIface?: unknown }).tunnelIface : undefined;
  if (tunnel === null) return null;
  if (typeof tunnel === "string") return tunnel;
  throw new Error("unexpected stage status shape");
}

/**
 * 目的: 段コンテナの宣言された一覧キャッシュ（置き場の下のファイル）を、段ランナーの POST /stage/cache-file で読む。
 * 入力: providerId（提供元）、runnerSlot（段の番号。英小文字・数字・ハイフンのみ）、path（置き場の下の相対パス）。
 * 出力: ファイルの中身（文字列）。
 * 失敗時の方針: 404（置き場の宣言なし・読めない）や想定外の状態コードは例外にする。段の番号の形の不正も例外。
 */
export async function readStageCacheFile(providerId: string, runnerSlot: string, path: string): Promise<string> {
  if (!/^[a-z0-9-]+$/.test(runnerSlot)) throw new Error("runner slot の形式が不正です");
  const response = await requestGateway({
    path: `/runners/${providerId}/${runnerSlot}/stage/cache-file`,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path }),
    bodyTimeout: 10_000,
    headersTimeout: 10_000,
  });
  if (response.statusCode !== 200) {
    await response.body.text().catch(() => undefined);
    throw new Error(`unexpected status from proxy: ${response.statusCode}`);
  }
  return response.body.text();
}

/**
 * 目的: ネットワークコンテナへ、接続状態の即時再確認（トンネル検出→ゲートウェイルールの再構成）を依頼する
 *      （`/net/connection-checks`）。接続・切断・ログアウトの実行後と、ベンダー切替後に呼ぶ。
 * 入力: なし。
 * 出力: 再確認できたか（`checked`）。
 * 失敗時の方針: 通信失敗・タイムアウト・想定外の応答は例外にせずfalseを返す（ルールの反映は接続監視ループが
 *              いずれ追従するため、操作の成否には影響させない）。
 */
export async function requestConnectionCheck(): Promise<boolean> {
  try {
    const response = await requestGateway({
      path: "/net/connection-checks",
      method: "POST",
      bodyTimeout: 5000,
      headersTimeout: 5000,
    });
    const body: unknown = await response.body.json();
    return typeof body === "object" && body !== null && (body as Record<string, unknown>).checked === true;
  } catch {
    return false;
  }
}

// 設定の動作検証: ゲートウェイで実行する1項目の結果（内部エンドポイント）。
const GatewayCheckResultSchema = Type.Object({
  id: Type.String(),
  status: Type.Union([Type.Literal("pass"), Type.Literal("fail"), Type.Literal("unconfirmed")]),
  expected: Type.Optional(Type.String()),
  observed: Type.Optional(Type.String()),
  hint: Type.Optional(Type.String()),
  reason: Type.Optional(Type.String()),
  value: Type.Optional(Type.String()),
});
export type GatewayCheckResult = Static<typeof GatewayCheckResultSchema>;

export interface GatewayCheckInput {
  check: string;
  echoUrl: string;
  expectedEgressIp?: string;
  bypassProbeIp?: string;
}

/**
 * 目的: 設定の動作検証の1項目（L1・L2）を、ゲートウェイの`/net/checks`で実行する。
 * 入力: input(項目ID・IP確認サービスのURL・前の項目の結果)。
 * 出力: 項目の結果（形状を実行時に検証する）。
 * 失敗時の方針: 他の内部通信と同じ分類でProxyUnavailableError/ProxyTimeoutErrorへ変換して投げる。項目の実行はゲートウェイ側で
 *              最長15秒程度かかるため、待ち時間を長めにする。
 */
export async function runGatewayCheck(input: GatewayCheckInput): Promise<GatewayCheckResult> {
  try {
    const response = await requestGateway({
      path: "/net/checks",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      bodyTimeout: 20_000,
      headersTimeout: 20_000,
    });
    const body: unknown = await response.body.json();
    if (!Value.Check(GatewayCheckResultSchema, body)) {
      throw new Error(`unexpected response shape from proxy: status ${response.statusCode}`);
    }
    return body;
  } catch (error) {
    throw toProxyClientError(error);
  }
}

/**
 * 目的: 設定の動作検証で使う検証名を、ゲートウェイの中継リゾルバへ登録する（`/net/check-nonces`）。
 * 入力: name(検証名), ttlSeconds(有効期間)。
 * 出力: なし。
 * 失敗時の方針: 通信失敗はProxyUnavailableError/ProxyTimeoutError、登録の拒否は例外にする。
 */
export async function registerCheckNonce(name: string, ttlSeconds: number): Promise<void> {
  try {
    const response = await requestGateway({
      path: "/net/check-nonces",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, ttlSeconds }),
      bodyTimeout: 5000,
      headersTimeout: 5000,
    });
    await response.body.dump();
    if (response.statusCode !== 200) throw new Error(`check nonce was rejected: status ${response.statusCode}`);
  } catch (error) {
    throw toProxyClientError(error);
  }
}

const CheckNonceRecordSchema = Type.Object({
  received: Type.Boolean(),
  redirected: Type.Boolean(),
  recentRedirectedClients: Type.Integer(),
});
export type CheckNonceRecord = Static<typeof CheckNonceRecordSchema>;

/**
 * 目的: 検証名の受信の記録と、53番リダイレクトで誘導した送信元の数を取得する（`/net/check-nonces/<名前>`）。
 * 入力: name(登録済みの検証名)。
 * 出力: 記録。未登録・期限切れ（404）はundefined。
 * 失敗時の方針: 通信失敗はProxyUnavailableError/ProxyTimeoutErrorへ変換して投げる。
 */
export async function fetchCheckNonce(name: string): Promise<CheckNonceRecord | undefined> {
  try {
    const response = await requestGateway({
      path: `/net/check-nonces/${encodeURIComponent(name)}`,
      method: "GET",
      bodyTimeout: 5000,
      headersTimeout: 5000,
    });
    if (response.statusCode === 404) {
      await response.body.dump();
      return undefined;
    }
    const body: unknown = await response.body.json();
    if (!Value.Check(CheckNonceRecordSchema, body)) {
      throw new Error(`unexpected response shape from proxy: status ${response.statusCode}`);
    }
    return body;
  } catch (error) {
    throw toProxyClientError(error);
  }
}

/**
 * 目的: ゲートウェイ機（ホスト）の再起動を、ゲートウェイの`/net/host-reboot`へ依頼する。
 * 入力: なし。
 * 出力: なし（依頼が受け付けられたら解決する。再起動の実行はホスト側が行う）。
 * 失敗時の方針: 通信失敗はProxyUnavailableError/ProxyTimeoutError、ホスト側の仕組みが未導入（503）は
 *              HostControlUnavailableError、すでに依頼済み（409）はRebootAlreadyRequestedError、その他の拒否は通常のErrorにする。
 */
export async function requestGatewayReboot(): Promise<void> {
  try {
    const response = await requestGateway({
      path: "/net/host-reboot",
      method: "POST",
      bodyTimeout: 5000,
      headersTimeout: 5000,
    });
    await response.body.dump();
    if (response.statusCode === 202) return;
    if (response.statusCode === 503) throw new HostControlUnavailableError("host control is not available on the gateway");
    if (response.statusCode === 409) throw new RebootAlreadyRequestedError("reboot has already been requested");
    throw new Error(`reboot request was rejected: status ${response.statusCode}`);
  } catch (error) {
    throw toProxyClientError(error);
  }
}

// ゲートウェイへ到達できない、または相互TLSの検証に失敗した（サーバ証明書の認証局が異なる・期限切れ・名前の不一致、
// クライアント証明書の拒否による切断）ことを表すエラーコード。いずれも平文や検証省略へはフォールバックせず、
// ゲートウェイ到達不能（502）として扱う。
const GATEWAY_UNAVAILABLE_CODES = new Set([
  "ENOENT",
  "ECONNREFUSED",
  "ECONNRESET",
  "UND_ERR_SOCKET",
  "EPROTO",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED",
  "ERR_SSL_TLSV1_ALERT_CERTIFICATE_REQUIRED",
]);

/**
 * 目的: 通信エラーを、呼び出し元がHTTPステータスへ対応付けられる分類へ変換する。
 * 入力: error(undiciなどが投げた値)。
 * 出力: 到達不能・相互TLSの検証失敗はGatewayUnreachableError（ProxyUnavailableErrorの一種。502）、応答タイムアウトはProxyTimeoutError（504）、それ以外は元のエラー。
 */
function toProxyClientError(error: unknown): Error {
  const causes: Error[] = [];
  let current: unknown = error;
  while (current instanceof Error && !causes.includes(current)) {
    causes.push(current);
    current = (current as Error & { cause?: unknown }).cause;
  }
  const codes = causes.map((item) => (item as NodeJS.ErrnoException).code).filter((code): code is string => code !== undefined);
  const code = codes[0];
  const message = causes.map((item) => item.message).join(" ");
  if (causes.some((item) => item.name === "AbortError" || item.name === "TimeoutError") || /operation was aborted due to timeout/i.test(message)) {
    return new ProxyTimeoutError("proxy did not respond within timeout");
  }
  if (
    codes.includes("ERR_SSL_WRONG_VERSION_NUMBER") ||
    codes.includes("ERR_SSL_HTTP_REQUEST") ||
    codes.includes("HPE_INVALID_CONSTANT") ||
    ((codes.includes("EPROTO") || codes.includes("UND_ERR_SOCKET")) && /wrong version|http request|unknown protocol|expected http\//i.test(message))
  ) {
    return new GatewayProtectionMismatchError("API と Gateway の通信保護設定が一致しません");
  }
  if (code !== undefined && GATEWAY_UNAVAILABLE_CODES.has(code)) {
    return new GatewayUnreachableError("failed to connect to gateway control channel");
  }
  if (code === "UND_ERR_HEADERS_TIMEOUT" || code === "UND_ERR_BODY_TIMEOUT" || code === "UND_ERR_ABORTED" || code === "ABORT_ERR") {
    return new ProxyTimeoutError("proxy did not respond within timeout");
  }
  return error instanceof Error ? error : new Error(String(error));
}
