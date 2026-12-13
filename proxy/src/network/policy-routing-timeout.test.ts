// 責務: ip コマンドの実行（runIpCommand）が期限を超えたとき、待つのをやめるだけでなく、外部プロセス（グループ）も止めることを確かめる。
// 実機の ip は使わず、IP_BIN に /bin/sh を指定して、期限の挙動だけを見る。

import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// プロセスが生きているか（ゾンビは止まった扱い）。
function alive(pid: number): boolean {
  if (!existsSync(`/proc/${pid}`)) return false;
  try {
    return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    return false;
  }
}

describe("runIpCommand の期限", () => {
  it("期限を超えたら、子プロセス（グループ内の sleep）も止めて、終了コード非 0 で返す", async () => {
    // IP_BIN は読み込み時に決まるため、設定の後に読み込む（この試験ファイルは他の試験と分離される）。
    process.env.IP_BIN = "/bin/sh";
    const { runIpCommand } = await import("./policy-routing.js");
    const started = Date.now();

    // sleep の pid を先に出してから待つ。期限切れで、その sleep も止まっているはず。
    const result = await runIpCommand(["-c", "sleep 5 & echo $!; wait"], false, 300);

    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.exitCode).not.toBe(0);
    const pid = Number(result.stdout.trim().split("\n")[0]);
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(alive(pid)).toBe(false);
  });

  it("停止を確認できなければ、未確認として返し、以後の起動（読み取りを含む）を止める", async () => {
    process.env.IP_BIN = "/bin/sh";
    const { runIpCommand } = await import("./policy-routing.js");
    const stage = await import("../exec/stage-shared.js");
    // 停止の確認を、生きたままと判定させる（特権側のプロセスが残る状況の模擬。2.7 の試験と同じ方法）。
    const restore = stage.overrideGroupProbeForTest(() => true);
    try {
      const first = await runIpCommand(["-c", "echo hi"], false, 5_000);
      expect(first.unconfirmed).toBe(true);
      // 未確認が残る間は、新しい ip を起動しない（後続の変更へ進まない）。起動すれば停止の確認に数秒かかるため、即座に返ることで区別する。
      const started = Date.now();
      const second = await runIpCommand(["-c", "echo again"], false, 5_000);
      expect(Date.now() - started).toBeLessThan(500);
      expect(second).toMatchObject({ exitCode: -1, unconfirmed: true, stdout: "" });
    } finally {
      restore();
      stage.isStageCommandUnconfirmed();
    }
  }, 20_000);

  it("期限がなければ、従来どおり終了まで待って結果を返す", async () => {
    process.env.IP_BIN = "/bin/sh";
    const { runIpCommand } = await import("./policy-routing.js");

    const result = await runIpCommand(["-c", "echo done"], false);

    expect(result).toEqual({ exitCode: 0, stdout: "done\n" });
  });
});
