// 責務: Proton VPN の実ベンダー確認（接続・切断）。
// 接続は接続先を指定せずに行う（Proton は自動接続を持つ。無料プランでも使える）。

import type { ApiClient } from "../../common/api-client";
import { connectedEgressCase, disconnectedEgressCase } from "./connection";
import { describeApi, type ScenarioCase } from "./run";

/** 試験の依存。 */
export interface ProtonCaseOptions {
  readonly api: ApiClient;
  readonly baselineIp: string;
}

/**
 * 目的: Proton の試験を、実行の順序どおりに組み立てる。
 * 入力: options(API・基準の IP)。
 * 出力: 試験の一覧（接続 → 切断）。
 */
export function protonCases(options: ProtonCaseOptions): ScenarioCase[] {
  const common = {
    vendor: "proton",
    api: options.api,
    baselineIp: options.baselineIp,
    connect: async (): Promise<string | undefined> => {
      const res = await options.api.put("/v1/connection", { connect: true });
      return res.ok ? undefined : describeApi(res);
    },
  };
  return [connectedEgressCase(common), disconnectedEgressCase(common)];
}
