// 責務: AdGuard VPN の実ベンダー確認（接続・切断）。
// AdGuard は自動接続を持たないため、接続は一覧の先頭の接続先を指定して行う。

import type { ApiClient } from "../../common/api-client";
import { connectedEgressCase, disconnectedEgressCase, firstLocationId } from "./connection";
import { describeApi, type ScenarioCase } from "./run";

/** 試験の依存。 */
export interface AdGuardCaseOptions {
  readonly api: ApiClient;
  readonly baselineIp: string;
}

/**
 * 目的: AdGuard の試験を、実行の順序どおりに組み立てる。
 * 入力: options(API・基準の IP)。
 * 出力: 試験の一覧（接続 → 切断）。
 */
export function adguardCases(options: AdGuardCaseOptions): ScenarioCase[] {
  const common = {
    vendor: "adguard",
    api: options.api,
    baselineIp: options.baselineIp,
    connect: async (): Promise<string | undefined> => {
      const found = await firstLocationId(options.api);
      if (!found.ok) return found.observed;
      const res = await options.api.put("/v1/connection", { connect: true, locationId: found.id });
      return res.ok ? undefined : describeApi(res);
    },
  };
  return [connectedEgressCase(common), disconnectedEgressCase(common)];
}
