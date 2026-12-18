// 責務: 段コンテナの配置と削除の依頼を形式を検査してから原子的に置き、常駐処理の応答を成功・失敗・時間切れに分けて返す。

import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

// 役割は登録（devices.json）が決める。出口は経路の最後の段、入口はそれより前の段に置く。
export type SlotRole = "exit" | "hop";

// 段の位置。外側を 1、出口を length と数える。
export interface SlotPlacement {
  position: number;
  length: number;
}

// 依頼の識別の項目。常駐処理はこの値を登録と照合する。
export interface SlotIdentity {
  requestId: string;
  deviceId: string;
  provider: string;
  role: SlotRole;
  mac: string;
}

// 配置の依頼。placement がなければ待機（外の網だけにつなぐ）。
export interface PlaceSlotRequest extends SlotIdentity {
  placement?: SlotPlacement;
  restart?: boolean;
}

// 削除の依頼。識別の項目だけを送る。
export type RemoveSlotRequest = SlotIdentity;

// 呼び出し側が区別できる 3 つの結果。failed の error は常駐処理が返した理由。
export type SlotRequestResult =
  | { status: "done" }
  | { status: "failed"; error: string }
  | { status: "timeout" };

export interface SlotRequestOptions {
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  intervalMs?: number;
  timeoutMs?: number;
  // 応答ファイルの読み取り（試験で読み取りの時間を模すために差し替える。既定は readFile）
  readText?: (path: string) => Promise<string>;
}

// 段の位置と段数の桁数の上限（9 桁）。桁あふれや巨大な値を避けるためだけの上限で、段数の上限ではない。
const maxPlacementDigits = 999_999_999;

// ok:false で理由（error）が無いときに使う固定の理由。
const defaultFailureReason = "常駐処理が理由を返しませんでした";

// 常駐処理（slot-worker.sh）の形と同じ検査。依頼の値はこの形のときだけ置く。
const requestIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const deviceIdPattern = /^[0-9a-f]{11}$/;
const providerPattern = /^[a-z][a-z0-9-]{0,31}$/;
// ユニキャストの MAC（先頭オクテットの最下位ビットが 0）。
const unicastMacPattern = /^[0-9A-Fa-f][02468ACEace]:([0-9A-Fa-f]{2}:){4}[0-9A-Fa-f]{2}$/;

function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function matches(pattern: RegExp, value: unknown): boolean {
  return typeof value === "string" && pattern.test(value);
}

function validateIdentity(input: SlotIdentity): void {
  if (!matches(requestIdPattern, input.requestId)) throw new Error("requestId の形式が不正です");
  if (!matches(deviceIdPattern, input.deviceId)) throw new Error("deviceId の形式が不正です");
  if (!matches(providerPattern, input.provider)) throw new Error("provider の形式が不正です");
  if (input.role !== "exit" && input.role !== "hop") throw new Error("role は exit か hop です");
  if (!matches(unicastMacPattern, input.mac)) throw new Error("mac の形式が不正です（ユニキャストの MAC だけを使えます）");
}

function validatePlacement(role: SlotRole, placement: SlotPlacement): void {
  if (typeof placement !== "object" || placement === null) throw new Error("placement の形式が不正です");
  if (Object.keys(placement).sort().join(",") !== "length,position") throw new Error("placement の項目が不正です");
  const { position, length } = placement;
  if (!Number.isInteger(position) || !Number.isInteger(length)) throw new Error("placement は整数で指定してください");
  if (position < 1 || length > maxPlacementDigits || position > length) throw new Error("placement の範囲が不正です");
  if (role === "exit" && position !== length) throw new Error("出口は経路の最後の段に置く必要があります");
  if (role === "hop" && position === length) throw new Error("入口は出口より前の段に置く必要があります");
}

// 応答を読む。常駐処理の応答（{requestId, ok, error?}）として読めたときだけ結果を返し、読めなければ undefined（まだ応答がない扱い）。
// 常駐処理は、不正な応答を有効な応答で置き換えるため、不正な応答は失敗ではなく待ちとして扱う。
// ok:false は error の有無によらず failed にする（error が無ければ固定の既定理由）。
function parseResponse(text: string, requestId: string): SlotRequestResult | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { requestId: responseId, ok, error } = value as Record<string, unknown>;
  if (responseId !== requestId) return undefined;
  if (ok === true) return { status: "done" };
  if (ok === false) {
    return { status: "failed", error: typeof error === "string" && error !== "" ? error : defaultFailureReason };
  }
  return undefined;
}

export class SlotRequest {
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  private readonly readText: (path: string) => Promise<string>;

  constructor(private readonly requestDirectory: string, private readonly responseDirectory: string, options: SlotRequestOptions = {}) {
    // 期限は単調時計（壁時計の変更に影響されない）で管理する。
    this.now = options.now ?? (() => performance.now());
    this.sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    const intervalMs = options.intervalMs ?? 1_000;
    const timeoutMs = options.timeoutMs ?? 180_000;
    // 0・負数・NaN・Infinity は、待ちが進まず期限に届かない原因になるため、依頼を置く前に拒否する。
    if (!isPositiveFinite(intervalMs)) throw new Error("intervalMs は有限の正の数で指定してください");
    if (!isPositiveFinite(timeoutMs)) throw new Error("timeoutMs は有限の正の数で指定してください");
    this.intervalMs = intervalMs;
    this.timeoutMs = timeoutMs;
    this.readText = options.readText ?? ((path) => readFile(path, "utf8"));
  }

  // 段コンテナの配置（作成・作り直し・つなぎ替え、必要なら再起動）を依頼し、応答を待つ。入力の形式が不正なら依頼を置かずに例外を投げる。
  async place(input: PlaceSlotRequest): Promise<SlotRequestResult> {
    validateIdentity(input);
    const wire: Record<string, unknown> = {
      requestId: input.requestId,
      action: "ensure",
      deviceId: input.deviceId,
      provider: input.provider,
      role: input.role,
      mac: input.mac,
    };
    if (input.placement !== undefined) {
      validatePlacement(input.role, input.placement);
      wire.placement = { position: input.placement.position, length: input.placement.length };
    }
    if (input.restart !== undefined) {
      if (typeof input.restart !== "boolean") throw new Error("restart は真偽値で指定してください");
      wire.restart = input.restart;
    }
    return this.submit(input.requestId, wire);
  }

  // 段コンテナの削除（コンテナと入口の保存領域）を依頼し、応答を待つ。入力の形式が不正なら依頼を置かずに例外を投げる。
  async remove(input: RemoveSlotRequest): Promise<SlotRequestResult> {
    validateIdentity(input);
    const wire = {
      requestId: input.requestId,
      action: "remove",
      deviceId: input.deviceId,
      provider: input.provider,
      role: input.role,
      mac: input.mac,
    };
    return this.submit(input.requestId, wire);
  }

  // 依頼を一時名から改名して置き、応答を待つ。同じ requestId の依頼が既にあれば、上書きせず例外を投げる。
  private async submit(requestId: string, wire: Record<string, unknown>): Promise<SlotRequestResult> {
    await mkdir(this.requestDirectory, { recursive: true });
    const requestPath = join(this.requestDirectory, `${requestId}.json`);
    const temporaryPath = `${requestPath}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(wire)}\n`, { mode: 0o600, flag: "wx" });
    try {
      await link(temporaryPath, requestPath);
    } finally {
      await unlink(temporaryPath).catch(() => undefined);
    }
    return this.awaitResponse(requestId);
  }

  // 応答が来るまで 1 秒間隔で確かめる。待ちは残り時間までに切り、合計で timeoutMs（既定 180 秒）を超えて待たない。
  // 読み取りを始めた時刻が期限より前なら、読み取りが期限を過ぎて終わっても、そこで見えた応答は採用する。
  // 期限以降に始めた読み取りで応答が無ければ timeout を返す。
  private async awaitResponse(requestId: string): Promise<SlotRequestResult> {
    const deadline = this.now() + this.timeoutMs;
    const responsePath = join(this.responseDirectory, `${requestId}.json`);
    while (true) {
      const startedAt = this.now();
      const result = await this.readResponse(responsePath, requestId);
      if (result) return result;
      if (startedAt >= deadline) return { status: "timeout" };
      const remaining = deadline - this.now();
      if (remaining > 0) await this.sleep(Math.min(this.intervalMs, remaining));
    }
  }

  private async readResponse(responsePath: string, requestId: string): Promise<SlotRequestResult | undefined> {
    let text: string;
    try {
      text = await this.readText(responsePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    return parseResponse(text, requestId);
  }
}
