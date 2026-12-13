// 責務: 段コンテナの状態取得と規則適用が共有する定数・外部コマンドの実行（終了の入口を 1 か所に集め、プロセスグループの消滅を確認する）・
// IPv4 とインターフェース名の形式判定。

import { spawn } from "node:child_process";

// 段の正式な網と表の名前（chain-rules.ts と一致させる）。
export const OUTER_IFACE = "eth0";
export const INNER_IFACE = "eth1";
export const STAGE_TABLE = "vpngw_stage";

// 外部コマンドの実行期限。超えたら、そのコマンドのプロセスグループ全体を終了させる。
export const STAGE_COMMAND_TIMEOUT_MS = 10_000;
// SIGTERM のあと、終了を待つ猶予。猶予の後も残るなら SIGKILL を送り、それでも残るなら確認不能にする。
export const STAGE_TERMINATE_GRACE_MS = 2_000;
const POLL_INTERVAL_MS = 20;
const MAX_OUTPUT_BYTES = 1 << 20;

// 外部コマンドの実行関数。標準出力を返す。失敗時は stderr と code を持つ例外を投げる。
export type StageCommandRunner = (binary: string, args: string[]) => Promise<string>;

// 期限切れで、プロセスグループの消滅を確認できた。stdout は期限までに受け取った分（試験で使う）。
export class StageCommandTimeoutError extends Error {
  constructor(readonly stdout: string) {
    super("stage command timed out");
    this.name = "StageCommandTimeoutError";
  }
}

// プロセスグループの消滅を確認できなかった（終了の結果がどうであれ、この例外になる）。
// 確認できていないグループは unconfirmedGroups に残り、消えたことを確認するまで以後の適用を拒否する。
export class StageCommandUnconfirmedError extends Error {
  constructor(readonly pgid: number) {
    super("stage command termination could not be confirmed");
    this.name = "StageCommandUnconfirmedError";
  }
}

/**
 * 目的: プロセスグループに生きたプロセスが残っているかを判定する。消滅と言えるのは ESRCH のときだけ（fail-closed）。
 *   EPERM や EINVAL など、ほかの例外はすべて「残っている」と扱う。
 * 入力: pgid(プロセスグループ ID)。
 * 出力: 残っていれば true。
 */
export function probeProcessGroup(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // 既に全員終わっていれば、送る先が無いだけ。
  }
}

let groupAlive: (pgid: number) => boolean = probeProcessGroup;
// 消滅を確認できなかったプロセスグループの集合。並行する複数の未確認を、それぞれ別に保つ。
const unconfirmedGroups = new Set<number>();

/**
 * 目的: プロセスグループの生存の確認を差し替える（試験で「消滅を確認できない」状態を作るため）。
 * 入力: probe(pgid を受けて生存なら true を返す関数。undefined なら既定に戻す)。
 * 出力: 元に戻す関数。
 */
export function overrideGroupProbeForTest(probe: ((pgid: number) => boolean) | undefined): () => void {
  const previous = groupAlive;
  groupAlive = probe ?? probeProcessGroup;
  return () => {
    groupAlive = previous;
  };
}

/**
 * 目的: 消滅を確認できなかったプロセスグループが、まだ残っているかを判定する。消滅を確認できたものは集合から外す。
 * 出力: 1 つでも残っていれば true（以後の適用は拒否する）。
 */
export function isStageCommandUnconfirmed(): boolean {
  for (const pgid of [...unconfirmedGroups]) {
    if (!groupAlive(pgid)) unconfirmedGroups.delete(pgid);
  }
  return unconfirmedGroups.size > 0;
}

async function waitUntilGone(pgid: number, graceMs: number): Promise<boolean> {
  const deadline = Date.now() + graceMs;
  while (groupAlive(pgid)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  return true;
}

// 生きていれば SIGTERM をグループへ送って猶予を待つ。残れば SIGKILL を送って、もう一度待つ。消滅を確認できた時だけ true。
async function reapGroup(pgid: number, graceMs: number): Promise<boolean> {
  if (!groupAlive(pgid)) return true;
  signalGroup(pgid, "SIGTERM");
  if (await waitUntilGone(pgid, graceMs)) return true;
  signalGroup(pgid, "SIGKILL");
  return waitUntilGone(pgid, graceMs);
}

export interface StageCommandOptions {
  // 終了の猶予（省略時は STAGE_TERMINATE_GRACE_MS）。
  graceMs?: number;
}

// 終了の入口。期限切れ・正常終了・終了コード非 0 やシグナル・error（pid あり）・spawn 失敗（pid なし）の 5 種類。
type CommandOutcome = { kind: "exit"; code: number | null } | { kind: "timeout" } | { kind: "error"; error: Error };

/**
 * 目的: 外部コマンドを、引数を配列で渡して（シェルを通さず）、専用のプロセスグループで実行する。
 *   どの終了（期限切れ・正常・非 0・error・spawn 失敗）も conclude を 1 回だけ通り、プロセスグループの消滅を確認してから結果を返す。
 * 入力: binary・args（引数の配列）, timeoutMs（期限）, options（猶予の時間）。
 * 出力: 終了コード 0 なら標準出力。
 * 失敗時の方針:
 *   - 消滅を確認できない（どの終了の種類でも）: StageCommandUnconfirmedError。そのグループは未確認として残す。
 *   - 消滅を確認できた期限切れ: StageCommandTimeoutError。
 *   - 消滅を確認できた終了コード非 0: stderr と code を持つ例外。
 *   - 消滅を確認できた error: 元のエラー。spawn 失敗（pid なし）はグループが無いので、そのまま元のエラー。
 * 後始末: 確認の後（確認できなかった場合も）、標準出力・標準エラーを閉じ、子の参照を外す（イベントループを止めない）。
 * 限界: 配下が自分でプロセスグループを変えると、このグループの確認では見えない（nft・ip はそうしない）。
 */
export function runStageCommand(binary: string, args: string[], timeoutMs: number = STAGE_COMMAND_TIMEOUT_MS, options: StageCommandOptions = {}): Promise<string> {
  const graceMs = options.graceMs ?? STAGE_TERMINATE_GRACE_MS;
  return new Promise((resolve, reject) => {
    // detached で専用のプロセスグループ（pgid = 子の pid）にし、sudo の配下もこのグループに入るようにする。
    const child = spawn(binary, args, { detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const pgid = child.pid;
    let stdout = "";
    let stderr = "";
    const onStdout = (chunk: string): void => {
      if (stdout.length < MAX_OUTPUT_BYTES) stdout += chunk;
    };
    const onStderr = (chunk: string): void => {
      if (stderr.length < MAX_OUTPUT_BYTES) stderr += chunk;
    };
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);

    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const releaseChild = (): void => {
      child.stdout?.removeListener("data", onStdout);
      child.stderr?.removeListener("data", onStderr);
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
    };

    // 終了の入口は、ここを 1 回だけ通る。
    const conclude = (outcome: CommandOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);

      if (pgid === undefined) {
        // spawn に失敗した（グループは作られていない）。元のエラーをそのまま返す。
        releaseChild();
        reject(outcome.kind === "error" ? outcome.error : new Error("stage command did not start"));
        return;
      }

      void reapGroup(pgid, graceMs).then((confirmed) => {
        // 確認の結果を、reject より前に同期的に記録する（以後の適用の判定に使うため）。
        if (confirmed) unconfirmedGroups.delete(pgid);
        else unconfirmedGroups.add(pgid);
        releaseChild();

        if (!confirmed) {
          reject(new StageCommandUnconfirmedError(pgid));
          return;
        }
        switch (outcome.kind) {
          case "exit":
            if (outcome.code === 0) resolve(stdout);
            else reject(Object.assign(new Error(`stage command exited with ${outcome.code}`), { stderr, code: outcome.code }));
            return;
          case "timeout":
            reject(new StageCommandTimeoutError(stdout));
            return;
          case "error":
            reject(outcome.error);
            return;
        }
      });
    };

    // error は pid の有無にかかわらず、pid 判定より前に登録する（spawn 失敗の未処理の error でランナーを落とさないため）。
    child.on("error", (error) => conclude({ kind: "error", error }));
    child.on("close", (code) => conclude({ kind: "exit", code }));
    child.on("close", (code) => conclude({ kind: "exit", code }));
    timer = setTimeout(() => conclude({ kind: "timeout" }), timeoutMs);
  });
}

export const defaultIsRoot = (): boolean => process.getuid?.() === 0;

// Linux のインターフェース名。先頭は英数字、全体で 15 文字以内。引用符・空白・`-` 始まりを許さない。
const IFACE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,14}$/;
// 各オクテットは 0〜255、先頭ゼロ・前後の空白を許さない。
const IPV4 = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;

/**
 * 目的: 文字列が IPv4 アドレスとして正しい形かを判定する（先頭ゼロ・範囲外・0.0.0.0・255.255.255.255 を拒否）。
 * 入力: value(検証対象。任意の文字列)。
 * 出力: 正しければ true。
 * 例: isStrictIpv4("10.213.0.3") // => true / isStrictIpv4("10.213.0.03") // => false
 */
export function isStrictIpv4(value: string): boolean {
  if (!IPV4.test(value)) return false;
  if (value.split(".").some((octet) => Number(octet) > 255)) return false;
  return value !== "0.0.0.0" && value !== "255.255.255.255";
}

/**
 * 目的: 文字列が Linux のインターフェース名として安全な形かを判定する（nft・ip の引数へ埋め込んでも解釈されない形）。
 * 入力: value(検証対象)。
 * 出力: 安全な形なら true。
 * 例: isStageInterfaceName("wg0") // => true / isStageInterfaceName("-wg0") // => false
 */
export function isStageInterfaceName(value: string): boolean {
  return IFACE_NAME.test(value);
}
