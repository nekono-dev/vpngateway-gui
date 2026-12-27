// 責務: ドメイン迂回のポリシールーティング（`ip rule`・ルーティングテーブル100）を管理する。fwmarkが付いた通信を、
// VPNトンネルではなく実回線（LAN側インターフェースのデフォルトゲートウェイ）へ向ける

import { isValidInterfaceName } from "../lib/interface-name.js";
import {
  isStageCommandUnconfirmed,
  runStageCommand,
  StageCommandTimeoutError,
  StageCommandUnconfirmedError,
} from "../exec/stage-shared.js";
import { BYPASS_FWMARK, BYPASS_ROUTE_TABLE } from "./ruleset.js";

const IP_BIN = process.env.IP_BIN ?? "ip";
const SUDO_BIN = process.env.SUDO_BIN ?? "sudo";
// VPNベンダーCLIが追加するポリシールールより優先されるよう、小さい値（高い優先度）にする。
export const BYPASS_RULE_PRIORITY = 100;

export interface IpCommandResult {
  exitCode: number;
  stdout: string;
  // 終了コードが非 0 のときの標準エラー（表が無い、などの判定に使う）。
  stderr?: string;
  // 停止を確認できなかった（この結果を成功として扱わず、後続の変更へ進まない）。
  unconfirmed?: boolean;
}

// `ip`コマンドの実行（テストで差し替える境界）。changesRouting=trueの場合はsudoを付ける。timeoutMsを超えたら、プロセスグループごと止める。
export type IpRunner = (args: readonly string[], changesRouting: boolean, timeoutMs?: number) => Promise<IpCommandResult>;

/**
 * 目的: ipコマンド（sudo経由を含む）を実行する。実行は段コンテナと同じ共有の仕組み（stage-shared の runStageCommand）に任せる:
 *      専用のプロセスグループで起動し、期限切れは SIGTERM → 猶予 → SIGKILL で止め、グループの消滅を確認してから結果を返す。
 *      sudo の配下もグループに入るため、特権側の ip も止まる。
 * 入力: args(ipの引数), changesRouting(sudoを付けるか), timeoutMs(期限のミリ秒。省略時は共有の既定値)。
 * 出力: 終了コード。期限切れ・起動失敗は -1、標準エラーは終了コード非 0 のときの stderr。
 *      消滅を確認できなければ unconfirmed を真にする（以後の起動も、確認できるまで行わない）。
 */
export function runIpCommand(args: readonly string[], changesRouting: boolean, timeoutMs?: number): Promise<IpCommandResult> {
  // 未確認の停止が残るあいだは、読み取りも含めて起動しない（確認できないまま後続の変更へ進まない）。
  if (isStageCommandUnconfirmed()) return Promise.resolve({ exitCode: -1, stdout: "", stderr: "", unconfirmed: true });
  const [command, commandArgs] = changesRouting ? [SUDO_BIN, [IP_BIN, ...args]] : [IP_BIN, [...args]];
  const run = timeoutMs === undefined ? runStageCommand(command, commandArgs) : runStageCommand(command, commandArgs, timeoutMs);
  return run.then(
    (stdout): IpCommandResult => ({ exitCode: 0, stdout }),
    (error: unknown): IpCommandResult => {
      if (error instanceof StageCommandUnconfirmedError) return { exitCode: -1, stdout: "", stderr: "", unconfirmed: true };
      if (error instanceof StageCommandTimeoutError) return { exitCode: -1, stdout: error.stdout, stderr: "" };
      const code = (error as { code?: unknown }).code;
      const stderr = (error as { stderr?: unknown }).stderr;
      return {
        exitCode: typeof code === "number" ? code : -1,
        stdout: "",
        stderr: typeof stderr === "string" ? stderr : "",
      };
    },
  );
}

/**
 * 目的: `ip -4 route show default dev <IF>`の出力から、デフォルトゲートウェイのアドレスを取り出す。
 * 入力: output(標準出力)。
 * 出力: `default via 192.168.3.1 ...`のゲートウェイ。`via`が無い（ポイントツーポイント等）・出力なしはundefined。
 */
export function parseDefaultGateway(output: string): string | undefined {
  const match = /^default via (\d{1,3}(?:\.\d{1,3}){3})\b/m.exec(output);
  return match?.[1];
}

/** `ip -4 rule show`の出力に、迂回用のルールがあるかを判定する。 */
export function hasBypassRule(output: string): boolean {
  return output.split("\n").some((line) => line.includes(`fwmark 0x${BYPASS_FWMARK.toString(16)}`) && line.includes(`lookup ${BYPASS_ROUTE_TABLE}`));
}

export class PolicyRouting {
  // 直近に検出できたゲートウェイ。VPN接続中にメインテーブルのデフォルトルートが書き換えられて検出できない場合の代替。
  private lastGateway: string | undefined;
  private installed = false;

  /**
   * 入力: lanIface(LAN側インターフェース名), runIp(ipコマンドの実行。テスト用フック)。
   */
  constructor(
    private readonly lanIface: string | undefined,
    private readonly runIp: IpRunner = runIpCommand,
  ) {}

  /**
   * 目的: 迂回が必要かどうかに合わせて、ルールと経路を整える（冪等。接続監視のたびにも呼べる）。
   * 入力: active(ドメイン迂回が有効か)。
   * 出力: 整えられた（または不要で撤去した）場合はtrue。ゲートウェイを特定できない等で整えられなかった場合はfalse。
   */
  async sync(active: boolean): Promise<boolean> {
    if (this.lanIface === undefined || !isValidInterfaceName(this.lanIface)) return !active;
    if (!active) {
      if (this.installed) await this.remove();
      return true;
    }
    const detected = parseDefaultGateway((await this.runIp(["-4", "route", "show", "default", "dev", this.lanIface], false)).stdout);
    const gateway = detected ?? this.lastGateway;
    if (gateway === undefined) return false;
    this.lastGateway = gateway;

    const route = await this.runIp(["-4", "route", "show", "table", String(BYPASS_ROUTE_TABLE)], false);
    if (!route.stdout.includes(`default via ${gateway}`)) {
      const replaced = await this.runIp(
        ["-4", "route", "replace", "default", "via", gateway, "dev", this.lanIface, "table", String(BYPASS_ROUTE_TABLE)],
        true,
      );
      if (replaced.exitCode !== 0) return false;
    }
    const rules = await this.runIp(["-4", "rule", "show"], false);
    if (!hasBypassRule(rules.stdout)) {
      const added = await this.runIp(
        ["-4", "rule", "add", "fwmark", `0x${BYPASS_FWMARK.toString(16)}`, "table", String(BYPASS_ROUTE_TABLE), "priority", String(BYPASS_RULE_PRIORITY)],
        true,
      );
      if (added.exitCode !== 0) return false;
    }
    this.installed = true;
    return true;
  }

  private async remove(): Promise<void> {
    // 存在しない場合は失敗するが、撤去が目的のため無視する。
    await this.runIp(["-4", "rule", "del", "fwmark", `0x${BYPASS_FWMARK.toString(16)}`, "table", String(BYPASS_ROUTE_TABLE)], true);
    await this.runIp(["-4", "route", "flush", "table", String(BYPASS_ROUTE_TABLE)], true);
    this.installed = false;
  }
}
