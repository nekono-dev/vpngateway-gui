// 責務: 段のデバイスの番号と MAC を指定（出口と提供元、段の名前と提供元）から決めて登録し、待機の依頼で準備する。入口のデバイスの一覧、ログイン操作（待機で配置し直してから実行）、ログアウトしてからの削除を行い、使用中と出口の削除は拒否する。段ごとの接続先の候補は、その段のデバイスで取る。準備できないときはホスト準備の案内を返す。

import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { SessionInfo } from "../capabilities/capability-evaluator.js";
import type { SessionLoginBody, SessionResponse } from "../schemas/session.js";
import type { Provider } from "../providers/provider-registry.js";
import { DeviceRegistry, type DeviceRecord } from "./device-registry.js";
import type { LocationCandidate } from "./hop-selector.js";
import { err, ok, type Result } from "./result.js";
import { SlotRequest, type SlotRequestResult } from "./slot-request.js";

// デバイスの指定。出口は提供元だけで決まり、入口は段の名前（hopId）と提供元で決まる。
export type DeviceSpec = { provider: string; role: "exit" } | { provider: string; role: "hop"; hopId: string };

// 出口の準備の結果。準備できなければ、ホスト準備の案内を返す。
export type PrepareResult =
  | { provider: string; status: "ready" }
  | { provider: string; status: "host_not_prepared"; guidance: string };

// 入口の準備の結果。同じ指定なら同じ結果になる。
export type PrepareHopResult =
  | { status: "ready"; device: DeviceRecord }
  | { status: "host_not_prepared"; guidance: string };

// セッション操作の対象。deviceId が、CLI を実行する段コンテナを指す（session-service の SessionTarget と同じ形）。
export interface SessionTarget {
  provider: Provider;
  deviceId: string;
}

// ログイン・状態・ログアウトの口。本番は session-service を使い、試験では偽物を入れる。
export interface SessionPort {
  status(target: SessionTarget): Promise<SessionInfo>;
  login(target: SessionTarget, body: SessionLoginBody | null | undefined): Promise<SessionResponse>;
  logout(target: SessionTarget): Promise<SessionResponse>;
}

// 失敗の理由。API の応答の code と対応する（ルートが HTTP の状態に変える）。
export type DeviceErrorCode = "invalid" | "not_found" | "exit" | "in_use" | "host_not_prepared" | "logout_failed" | "remove_failed";

export class DeviceError extends Error {
  constructor(
    public readonly code: DeviceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DeviceError";
  }
}

export interface DeviceServiceOptions {
  registry: DeviceRegistry;
  slot: Pick<SlotRequest, "place" | "remove">;
  // 選べる全提供元の ID（有効なベンダー）。
  providerIds: () => string[];
  // 提供元の ID から提供元を引く（無効なら undefined）。
  findProvider: (id: string) => Provider | undefined;
  session: SessionPort;
  // 接続中・遮断中の経路が使っている段の番号の集合。
  usedDeviceIds: () => Set<string>;
  // 段コンテナの操作を 1 本ずつ実行する口（本番は経路と共通の順番待ち）。
  exclusive: <T>(task: () => Promise<T>) => Promise<T>;
  // 接続中・遮断中の多段の経路が使っている段の番号。出口の準備は、これらを待機へ置き直さない（置き直すと接続が切れて作り直されるため）。省略時は無し。
  keptDeviceIds?: () => Set<string>;
  // 段のデバイス（deviceId）で、提供元の接続先候補と値を取る。失敗は例外（本番は location-catalog の fetchHopCandidates）。
  fetchCandidates: (provider: Provider, deviceId: string) => Promise<LocationCandidate[]>;
  // 段のデバイスで、ログインとプランを確かめる。確かめられなければ例外か unknown。
  checkAccount: (provider: Provider, deviceId: string) => Promise<StageAccount>;
}

// 段のログインとプラン。restricted は、プランが接続先の指定を制限するか（自動接続だけができる）。
export interface StageAccount {
  login: "loggedIn" | "notLoggedIn" | "unknown";
  restricted: boolean;
}

// 段ごとの候補の指定。hops は入口から出口の順で、提供元 "exit" は出口の提供元を指す（計画器の指定と同じ）。
export interface HopCandidatesInput {
  exitProvider: string;
  // kept は、今の接続先を保つ段（確認も候補の取得もしない）。
  hops: ReadonlyArray<{ provider: string; hopId: string; kept?: boolean }>;
  // 出口に接続先の指定があるか。
  exitHasLocation: boolean;
}

// 1 つの段の候補。restricted の段は接続先を選べず、候補は空になる。
export interface HopChoices {
  restricted: boolean;
  candidates: LocationCandidate[];
}

// 候補の取得の失敗。position は入口が 1 の段の位置（計画器の hopIndex + 1）。device は未登録、fetch は取得の失敗、login はログイン切れ、unknown はログインを確かめられなかったこと、plan はプランが出口の接続先の指定を制限していること。
export interface HopCandidatesFailure {
  position: number;
  reason: "device" | "fetch" | "login" | "unknown" | "plan";
}

const hostGuidance = "段コンテナを準備できません。ホスト準備（常駐処理と Docker の設定）を済ませてから、もう一度お試しください。";

/** 指定から、デバイスの番号（先頭 11 桁の 16 進）を決める。同じ指定には同じ番号を返す。 */
export function deviceIdFor(spec: DeviceSpec): string {
  const source = spec.role === "exit" ? `exit:${spec.provider}` : `hop:${spec.provider}:${spec.hopId}`;
  return createHash("sha256").update(source).digest("hex").slice(0, 11);
}

/** デバイスの番号から、固定の MAC（ローカル管理のユニキャスト）を決める。同じ番号には同じ MAC を返す。 */
export function macFor(deviceId: string): string {
  const digest = createHash("sha256").update(`mac:${deviceId}`).digest();
  const octets = [0x02, digest[0], digest[1], digest[2], digest[3], digest[4]];
  return octets.map((octet) => (octet as number).toString(16).padStart(2, "0")).join(":");
}

export class DeviceService {
  constructor(private readonly options: DeviceServiceOptions) {}

  /** デバイスを登録する（登録済みなら既存の記録を返す）。番号と MAC は指定から決まり、登録後は変わらない。 */
  async ensureDevice(spec: DeviceSpec): Promise<DeviceRecord> {
    const deviceId = deviceIdFor(spec);
    const hopId = spec.role === "exit" ? "exit" : spec.hopId;
    return this.options.registry.register({ deviceId, provider: spec.provider, role: spec.role, hopId, mac: macFor(deviceId) });
  }

  /** 提供元の出口を登録し、待機（配置の指定なし）の依頼を出す。 */
  async prepareExit(provider: string): Promise<PrepareResult> {
    const device = await this.ensureDevice({ provider, role: "exit" });
    // 多段の経路が接続中・遮断中で使っている出口は、置き直さない（起動時の準備が接続中の経路を切らないため）。
    if (this.options.keptDeviceIds?.().has(device.deviceId)) return { provider, status: "ready" };
    let result: SlotRequestResult;
    try {
      result = await this.options.slot.place({
        requestId: randomUUID(),
        deviceId: device.deviceId,
        provider,
        role: "exit",
        mac: device.mac,
      });
    } catch {
      // 依頼の置き場に書けないなどは、ホスト未準備として案内に変える（例外を上へ投げない）。
      return { provider, status: "host_not_prepared", guidance: hostGuidance };
    }
    if (result.status === "done") return { provider, status: "ready" };
    return { provider, status: "host_not_prepared", guidance: hostGuidance };
  }

  /**
   * 選べる全提供元の出口を、順に準備する。続けて、経路が使っていない登録済みの入口も待機で配置し直す（イメージが新しくなっていれば作り直される）。
   * 段コンテナの操作と同じ順番待ちの中で行う。入口の失敗は、次に使うときの配置で分かるため、結果に含めない。
   */
  async prepareExits(): Promise<PrepareResult[]> {
    return this.options.exclusive<PrepareResult[]>(async () => {
      const results: PrepareResult[] = [];
      for (const provider of this.options.providerIds()) {
        results.push(await this.prepareExit(provider));
      }
      // 常駐処理が動いていないときに、入口の数だけ時間切れを待たない。
      if (results.some((result) => result.status !== "ready")) return results;
      const kept = this.options.keptDeviceIds?.() ?? new Set<string>();
      for (const device of await this.options.registry.list()) {
        if (device.role === "hop" && !kept.has(device.deviceId) && this.options.providerIds().includes(device.provider) && !(await this.placeIdle(device))) break;
      }
      return results;
    });
  }

  /** 入口のデバイス（段の名前と提供元）を登録し、待機で準備する。同じ指定は同じ結果になる。使用中の段は待機へ置き直さず、既存のデバイスをそのまま返す（置き直すと経路が切れるため）。 */
  async prepareHop(spec: { provider: string; hopId: string }): Promise<PrepareHopResult> {
    if (!this.options.providerIds().includes(spec.provider)) throw new DeviceError("invalid", "提供元が有効ではありません");
    return this.options.exclusive<PrepareHopResult>(async () => {
      const device = await this.ensureDevice({ provider: spec.provider, role: "hop", hopId: spec.hopId });
      if (this.options.usedDeviceIds().has(device.deviceId)) return { status: "ready", device };
      return (await this.placeIdle(device)) ? { status: "ready", device } : { status: "host_not_prepared", guidance: hostGuidance };
    });
  }

  /** 出口を含む、登録済みの全デバイスを返す。 */
  async listDevices(): Promise<DeviceRecord[]> {
    return this.options.registry.list();
  }

  /**
   * 段ごとの接続先の候補を、各段のデバイスで取る（入口から順）。今の経路を切る前に使えない段が分かるよう、先に出口と各段のログインとプランを確かめる。
   * 未登録の段は device、取得に失敗した段は fetch として、その位置で止める（後ろの段は取らない）。
   * 副作用: 段ごとに、そのデバイスを待機へ配置してから一覧コマンドを実行する（使用中の段は配置し直さない）。配置に失敗した段は fetch として返す。
   */
  async hopCandidates(input: HopCandidatesInput): Promise<Result<HopChoices[], HopCandidatesFailure>> {
    return this.options.exclusive<Result<HopChoices[], HopCandidatesFailure>>(async () => {
      const exit = await this.accountOf(input.exitProvider, deviceIdFor({ provider: input.exitProvider, role: "exit" }));
      if (exit.login !== "loggedIn") return err({ position: input.hops.length + 1, reason: exit.login === "notLoggedIn" ? "login" : "unknown" });
      if (exit.restricted && input.exitHasLocation) return err({ position: input.hops.length + 1, reason: "plan" });
      const choices: HopChoices[] = [];
      for (const [index, hop] of input.hops.entries()) {
        const position = index + 1;
        if (hop.kept === true) {
          choices.push({ restricted: false, candidates: [] });
          continue;
        }
        const providerId = hop.provider === "exit" ? input.exitProvider : hop.provider;
        const provider = this.options.findProvider(providerId);
        const deviceId = deviceIdFor({ provider: providerId, role: "hop", hopId: hop.hopId });
        const device = await this.options.registry.get(deviceId);
        if (provider === undefined || device === undefined) return err({ position, reason: "device" });
        // 入口のデバイスは待機でないと外に届かないため、取得の前に待機へ配置する。使用中の段は置き直さない（経路が切れるため）。
        if (!this.options.usedDeviceIds().has(deviceId) && !(await this.placeIdle(device))) return err({ position, reason: "fetch" });
        const account = await this.accountOf(providerId, deviceId);
        if (account.login !== "loggedIn") return err({ position, reason: account.login === "notLoggedIn" ? "login" : "unknown" });
        if (account.restricted) {
          choices.push({ restricted: true, candidates: [] });
          continue;
        }
        try {
          choices.push({ restricted: false, candidates: await this.options.fetchCandidates(provider, deviceId) });
        } catch {
          return err({ position, reason: "fetch" });
        }
      }
      return ok(choices);
    });
  }

  // 段のログインとプラン。確かめられなければ unknown。
  private async accountOf(providerId: string, deviceId: string): Promise<StageAccount> {
    const unknown: StageAccount = { login: "unknown", restricted: false };
    const provider = this.options.findProvider(providerId);
    return provider === undefined ? unknown : this.options.checkAccount(provider, deviceId).catch(() => unknown);
  }

  /** 1 つの段の接続先の候補を、その段のデバイスで取る（画面の一覧用）。使用中の段は配置し直さない。取得の失敗は例外にする。 */
  async locations(deviceId: string): Promise<LocationCandidate[]> {
    return this.options.exclusive(async () => {
      const { device, target } = await this.target(deviceId);
      if (!this.options.usedDeviceIds().has(deviceId) && !(await this.placeIdle(device))) throw new DeviceError("host_not_prepared", hostGuidance);
      return this.options.fetchCandidates(target.provider, deviceId);
    });
  }

  /** デバイスのログイン状態を、そのデバイスで確かめる。 */
  async sessionStatus(deviceId: string): Promise<{ provider: Provider; info: SessionInfo }> {
    return this.options.exclusive(async () => {
      const { target } = await this.target(deviceId);
      return { provider: target.provider, info: await this.options.session.status(target) };
    });
  }

  /** デバイスを待機で配置し直してから、そのデバイスでログインする。使用中のデバイスは拒否する。 */
  async login(deviceId: string, body: SessionLoginBody | null | undefined): Promise<SessionResponse> {
    return this.options.exclusive(async () => {
      const { device, target } = await this.target(deviceId);
      this.refuseInUse(deviceId);
      if (!(await this.placeIdle(device))) throw new DeviceError("host_not_prepared", hostGuidance);
      return this.options.session.login(target, body);
    });
  }

  /** デバイスからログアウトする。使用中のデバイスは拒否する。 */
  async logout(deviceId: string): Promise<SessionResponse> {
    return this.options.exclusive(async () => {
      const { target } = await this.target(deviceId);
      this.refuseInUse(deviceId);
      return this.options.session.logout(target);
    });
  }

  /**
   * 入口のデバイスを削除する。順は、ログアウト → 容器の削除 → 登録の削除。
   * 出口と使用中のデバイスは拒否する。ログアウトか容器の削除が終わらなければ、登録を残す。
   */
  async removeDevice(deviceId: string): Promise<void> {
    return this.options.exclusive(async () => {
      const { device, target } = await this.target(deviceId);
      if (device.role === "exit") throw new DeviceError("exit", "出口のデバイスは削除できません");
      this.refuseInUse(deviceId);
      try {
        await this.options.session.logout(target);
      } catch {
        throw new DeviceError("logout_failed", "ログアウトに失敗したため、デバイスを削除しません");
      }
      let result: SlotRequestResult;
      try {
        result = await this.options.slot.remove({
          requestId: randomUUID(),
          deviceId,
          provider: device.provider,
          role: device.role,
          mac: device.mac,
        });
      } catch {
        // 依頼の置き場に書けないなどは、内部の失敗（500）でなく削除の失敗として返す。
        throw new DeviceError("remove_failed", "段コンテナの削除を依頼できませんでした");
      }
      if (result.status !== "done") throw new DeviceError("remove_failed", "段コンテナを削除できませんでした");
      await this.options.registry.remove(deviceId);
    });
  }

  // 登録と提供元を引いて、セッション操作の対象を作る。無ければ not_found。
  private async target(deviceId: string): Promise<{ device: DeviceRecord; target: SessionTarget }> {
    const device = await this.options.registry.get(deviceId);
    if (device === undefined) throw new DeviceError("not_found", "デバイスが見つかりません");
    const provider = this.options.findProvider(device.provider);
    if (provider === undefined) throw new DeviceError("not_found", "デバイスの提供元が見つかりません");
    return { device, target: { provider, deviceId } };
  }

  // 使用中のデバイスを、置き直しや削除の対象から外す。
  private refuseInUse(deviceId: string): void {
    if (this.options.usedDeviceIds().has(deviceId)) throw new DeviceError("in_use", "経路が使用中のデバイスです");
  }

  // 待機（配置の指定なし）で依頼し、完了したときだけ true。依頼の置き場に書けないなどの例外も false にする。
  private async placeIdle(device: DeviceRecord): Promise<boolean> {
    try {
      const result = await this.options.slot.place({
        requestId: randomUUID(),
        deviceId: device.deviceId,
        provider: device.provider,
        role: device.role,
        mac: device.mac,
      });
      return result.status === "done";
    } catch {
      return false;
    }
  }
}

/** 本番の段コンテナの依頼の口。依頼の置き場は API コンテナに mount された slot-requests（/var/lib/vpngwgui-slots）。 */
export function productionSlotRequest(): SlotRequest {
  const slotRoot = "/var/lib/vpngwgui-slots";
  return new SlotRequest(join(slotRoot, "requests"), join(slotRoot, "responses"));
}
