// 責務: 段コンテナの共有部品（外部コマンドの実行・終了の入口ごとのプロセスグループの消滅の確認と未確認の記録・後始末・IPv4 とインターフェース名の形式判定）を試験する。
// 期限と終了の試験は実プロセスで行う（sudo の代わりに、SIGKILL では配下が残るシェルを立てる）。

import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  isStageCommandUnconfirmed,
  isStageInterfaceName,
  isStrictIpv4,
  overrideGroupProbeForTest,
  probeProcessGroup,
  runStageCommand,
  StageCommandTimeoutError,
  StageCommandUnconfirmedError,
} from "./stage-shared.js";
import { SUDO_LIKE_SCRIPT } from "./stage-fake-container.test-helper.js";

// 試験で残したプロセスグループを確実に止める（回帰の試験が失敗しても残さない）。
const leftoverGroups: number[] = [];
afterEach(() => {
  for (const pgid of leftoverGroups.splice(0)) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // 既に終わっていれば何もしない。
    }
  }
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("runStageCommand（終了の入口と、プロセスグループの消滅の確認）", () => {
  it("期限内に終わるコマンドは標準出力を返す（引数は配列で渡し、シェルを通さない）", async () => {
    expect(await runStageCommand("echo", ["a;b"])).toBe("a;b\n");
    expect(isStageCommandUnconfirmed()).toBe(false);
  });

  it("終了コードが 0 以外なら、stderr と code を持つ例外にする（グループは消えている）", async () => {
    const error = (await runStageCommand("sh", ["-c", "echo oops >&2; exit 3"]).catch((e: unknown) => e)) as Error & { stderr: string; code: number };
    expect(error.code).toBe(3);
    expect(error.stderr).toBe("oops\n");
    expect(isStageCommandUnconfirmed()).toBe(false);
  });

  it("期限切れで、配下（sudo の下の sleep）まで終わったことを確認してから失敗にする（配下を残さない）", async () => {
    const error = (await runStageCommand("sh", ["-c", SUDO_LIKE_SCRIPT], 400, { graceMs: 300 }).catch((e: unknown) => e)) as StageCommandTimeoutError;
    expect(error).toBeInstanceOf(StageCommandTimeoutError);
    const childPid = Number(error.stdout.split("\n")[0]);
    leftoverGroups.push(childPid);
    expect(Number.isInteger(childPid)).toBe(true);
    expect(alive(childPid)).toBe(false);
    // 消滅を確認できたので、未確認として残らない。
    expect(isStageCommandUnconfirmed()).toBe(false);
  });

  it("期限切れで消滅を確認できなければ StageCommandUnconfirmedError にし、消えるまで未確認として残す", async () => {
    const restore = overrideGroupProbeForTest(() => true);
    try {
      const error = (await runStageCommand("sh", ["-c", SUDO_LIKE_SCRIPT], 300, { graceMs: 100 }).catch((e: unknown) => e)) as StageCommandUnconfirmedError;
      expect(error).toBeInstanceOf(StageCommandUnconfirmedError);
      expect(isStageCommandUnconfirmed()).toBe(true);
    } finally {
      restore();
    }
    expect(isStageCommandUnconfirmed()).toBe(false);
  });

  it("終了コード 0 でも、消滅を確認できなければ StageCommandUnconfirmedError（配下が残る）", async () => {
    const restore = overrideGroupProbeForTest(() => true);
    try {
      const error = await runStageCommand("sh", ["-c", "sleep 30 >/dev/null 2>&1 & exit 0"], 5000, { graceMs: 100 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(StageCommandUnconfirmedError);
      expect(isStageCommandUnconfirmed()).toBe(true);
    } finally {
      restore();
    }
    expect(isStageCommandUnconfirmed()).toBe(false);
  });

  it("終了コード非 0 でも、消滅を確認できなければ StageCommandUnconfirmedError（配下が残る）", async () => {
    const restore = overrideGroupProbeForTest(() => true);
    try {
      const error = await runStageCommand("sh", ["-c", "sleep 30 >/dev/null 2>&1 & exit 3"], 5000, { graceMs: 100 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(StageCommandUnconfirmedError);
      expect(isStageCommandUnconfirmed()).toBe(true);
    } finally {
      restore();
    }
    expect(isStageCommandUnconfirmed()).toBe(false);
  });

  it("未確認のグループ A を残したまま B も未確認にし、B だけが消えても、A が残る限り未確認のままである", async () => {
    let probe: (pgid: number) => boolean = () => true;
    const restore = overrideGroupProbeForTest((pgid) => probe(pgid));
    try {
      const errorA = (await runStageCommand("sleep", ["30"], 200, { graceMs: 50 }).catch((e: unknown) => e)) as StageCommandUnconfirmedError;
      const errorB = (await runStageCommand("sleep", ["30"], 200, { graceMs: 50 }).catch((e: unknown) => e)) as StageCommandUnconfirmedError;
      expect(errorA).toBeInstanceOf(StageCommandUnconfirmedError);
      expect(errorB).toBeInstanceOf(StageCommandUnconfirmedError);
      expect(errorA.pgid).not.toBe(errorB.pgid);
      // B だけが消えた。A は残っているので、未確認のままでなければならない（単一の変数だと B が A を上書きして外れてしまう）。
      probe = (pgid) => pgid === errorA.pgid;
      expect(isStageCommandUnconfirmed()).toBe(true);
      // A も消えたら解除される。
      probe = () => false;
      expect(isStageCommandUnconfirmed()).toBe(false);
    } finally {
      restore();
    }
  });

  it("消滅を確認できた期限切れと、消滅を確認できた正常終了では、未確認として残らない", async () => {
    await runStageCommand("sh", ["-c", "exit 0"]);
    await runStageCommand("sh", ["-c", SUDO_LIKE_SCRIPT], 300, { graceMs: 200 }).catch(() => undefined);
    expect(isStageCommandUnconfirmed()).toBe(false);
  });

  it("存在しない実行ファイルは ENOENT の例外になり、未処理の error でプロセスを落とさない", async () => {
    const error = (await runStageCommand("/nonexistent/stage-command-for-test", []).catch((e: unknown) => e)) as NodeJS.ErrnoException;
    expect(error.code).toBe("ENOENT");
    expect(isStageCommandUnconfirmed()).toBe(false);
  });

  it("終了の確認で EPERM が返り、グループへのシグナルも効かない間は、拒否の後に Node が自然に終了する（実プロセスで確かめる）", () => {
    // 子プロセスで、グループへのシグナルを無効にし（無反応）、グループの生存確認は EPERM にする。
    // 拒否のあと、子の参照とパイプを外しているので、子の sleep 30 があっても Node は素早く終了するはず。
    const sharedUrl = new URL("./stage-shared.ts", import.meta.url).href;
    const script = `
      (async () => {
        const mod = await import(${JSON.stringify(sharedUrl)});
        const realKill = process.kill.bind(process);
        process.kill = (pid, sig) => {
          if (pid < 0) {
            if (sig === 0) { const e = new Error("EPERM"); e.code = "EPERM"; throw e; }
            return true;
          }
          return realKill(pid, sig);
        };
        try { await mod.runStageCommand("sleep", ["30"], 200, { graceMs: 100 }); console.log("resolved"); }
        catch (e) { console.log("rejected " + e.name + " " + (e.pgid ?? "")); }
      })();
    `;
    const rootDir = fileURLToPath(new URL("../../../", import.meta.url));
    const started = Date.now();
    const result = spawnSync(process.execPath, ["--import", "tsx", "-e", script], { cwd: rootDir, encoding: "utf8", timeout: 15_000 });
    const elapsed = Date.now() - started;
    const match = /rejected (\S+) (\d+)/.exec(result.stdout);
    if (match) leftoverGroups.push(Number(match[2]));
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(match?.[1]).toBe("StageCommandUnconfirmedError");
    // sleep 30 が残ったまま参照を持っていれば 30 秒待つことになる。拒否の後すぐ終わること。
    expect(elapsed).toBeLessThan(10_000);
  });
});

describe("probeProcessGroup（消滅は ESRCH のときだけ）", () => {
  it.each([
    ["ESRCH", false],
    ["EPERM", true],
    ["EINVAL", true],
  ])("kill(-pgid, 0) が %s のとき、生存を %s とみなす", (code, expected) => {
    const spy = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error(code), { code });
    });
    try {
      expect(probeProcessGroup(123456)).toBe(expected);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("isStrictIpv4 / isStageInterfaceName（形式の判定）", () => {
  it.each([
    ["10.213.0.3", true],
    ["10.213.0.03", false],
    ["10.213.0.256", false],
    ["0.0.0.0", false],
    ["255.255.255.255", false],
    [" 10.213.0.3", false],
    ["10.213.0.3/28", false],
  ])("IPv4 %s は %s", (value, expected) => {
    expect(isStrictIpv4(value)).toBe(expected);
  });

  it.each([
    ["wg0", true],
    ["eth0", true],
    ["-wg0", false],
    ["wg 0", false],
    ['wg"0', false],
    ["abcdefghijklmnop", false],
    ["", false],
  ])("インターフェース名 %s は %s", (value, expected) => {
    expect(isStageInterfaceName(value)).toBe(expected);
  });
});
