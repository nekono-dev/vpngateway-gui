// 責務: 段のデバイスの番号と MAC を指定（出口と提供元、段の名前と提供元）から決めて登録し、選べる全提供元の出口を待機状態に用意する依頼を出す。準備できないときはホスト準備の案内を返す。

import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { getProviders } from "../providers/provider-registry.js";
import { stateDir } from "../providers/provider-state-paths.js";
import { DeviceRegistry, type DeviceRecord } from "./device-registry.js";
import { SlotRequest, type SlotRequestResult } from "./slot-request.js";

// デバイスの指定。出口は提供元だけで決まり、入口は段の名前（hopId）と提供元で決まる。
export type DeviceSpec = { provider: string; role: "exit" } | { provider: string; role: "hop"; hopId: string };

// 出口の準備の結果。準備できなければ、ホスト準備の案内を返す。
export type PrepareResult =
  | { provider: string; status: "ready" }
  | { provider: string; status: "host_not_prepared"; guidance: string };

export interface DeviceServiceOptions {
  registry: DeviceRegistry;
  slot: Pick<SlotRequest, "place">;
  // 選べる全提供元の ID（有効なベンダー）。
  providerIds: () => string[];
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

  /** 選べる全提供元の出口を、順に準備する。 */
  async prepareExits(): Promise<PrepareResult[]> {
    const results: PrepareResult[] = [];
    for (const provider of this.options.providerIds()) {
      results.push(await this.prepareExit(provider));
    }
    return results;
  }
}

/** 本番の段コンテナの依頼の口。依頼の置き場は API コンテナに mount された slot-requests（/var/lib/vpngwgui-slots）。 */
export function productionSlotRequest(): SlotRequest {
  const slotRoot = "/var/lib/vpngwgui-slots";
  return new SlotRequest(join(slotRoot, "requests"), join(slotRoot, "responses"));
}

/** 本番の DeviceService を作る。 */
export function createProductionDeviceService(): DeviceService {
  return new DeviceService({
    registry: new DeviceRegistry(join(stateDir(), "devices.json")),
    slot: productionSlotRequest(),
    providerIds: () => getProviders().map((provider) => provider.id),
  });
}
