// 責務: 段コンテナの模擬（FakeStageContainer）に、ping の応答と MTU の設定（ip link set）の記録を足す試験用の実行関数。実機のコマンドは実行しない。
// 記録（commands）で、どの宛先・大きさの ping を送ったか、どのインターフェースに何の MTU を設定したかを観測する。

import { FakeStageContainer, type FakeContainerSpec } from "./stage-fake-container.test-helper.js";
import { StageCommandTimeoutError, type StageCommandRunner } from "./stage-shared.js";

// ping の模擬の結果。pass は応答あり、fail は応答なし（終了コード 1）、timeout は期限切れ、error は起動の失敗。
export type PingOutcome = "pass" | "fail" | "timeout" | "error";

export class FakeMtuContainer {
  // 起動された変更・測定のコマンド（sudo -n は外して記録する）。例: "ping -4 -M do -c 1 -W 1 -s 1472 1.1.1.1"、"ip link set dev wg0 mtu 1400"。
  readonly commands: string[] = [];
  // sudo -n を経由して起動された回数（非 root の経路の確認に使う）。
  sudoCalls = 0;
  // 大きさごとの ping の結果（既定は応答あり）。
  pingOutcome: (payload: number) => PingOutcome = () => "pass";
  // true なら MTU の設定（ip link set）を失敗させる。
  mtuFails = false;
  // ping と MTU の設定の前に待つ時間（ミリ秒）。実行中の重なり・待ち行列の試験で使う。
  delayMs = 0;
  // 読み取りの模擬（ip -j・nft list）。状態はこの中の FakeStageContainer が持つ。
  readonly base: FakeStageContainer;

  constructor(spec: FakeContainerSpec) {
    this.base = new FakeStageContainer(spec);
  }

  private async pause(): Promise<void> {
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
  }

  readonly run: StageCommandRunner = async (binary, args) => {
    let command = binary;
    let rest = args;
    if (command === "sudo") {
      this.sudoCalls++;
      rest = rest.slice(1);
      command = rest[0] ?? "";
      rest = rest.slice(1);
    }
    if (command === "ping") {
      this.commands.push(["ping", ...rest].join(" "));
      await this.pause();
      const payload = Number(rest[rest.indexOf("-s") + 1]);
      const outcome = this.pingOutcome(payload);
      if (outcome === "pass") return "";
      if (outcome === "timeout") throw new StageCommandTimeoutError("");
      if (outcome === "error") throw Object.assign(new Error("spawn ping ENOENT"), { code: "ENOENT" });
      throw Object.assign(new Error("Command failed"), { code: 1, stderr: "" });
    }
    if (command === "ip" && rest[0] === "link" && rest[1] === "set") {
      this.commands.push(["ip", ...rest].join(" "));
      await this.pause();
      if (this.mtuFails) throw Object.assign(new Error("Command failed"), { code: 2, stderr: "RTNETLINK answers" });
      return "";
    }
    return this.base.run(binary, args);
  };
}

// ping の模擬の応答を、大きさに関係なく返す（期限切れ・応答なしの試験で使う）。
export function alwaysPing(outcome: PingOutcome): (payload: number) => PingOutcome {
  return () => outcome;
}
