// 責務: 遮断中であることを proxy 専用の永続ボリュームに保存・読み戻し・消去する。読めない・壊れているときは遮断中とみなす（fail-closed）。

import { open, readdir, rm, rename, stat } from "node:fs/promises";
import { join } from "node:path";

// 印のファイル名。中身は固定の 1 行だけを書く（読み戻しでは中身を判定に使わず、存在と読めることだけを見る）。
export const BLOCKED_MARKER_FILE_NAME = "blocked-marker";
const TEMPORARY_FILE_NAME = `${BLOCKED_MARKER_FILE_NAME}.tmp`;
const MARKER_CONTENT = "blocked\n";

export interface BlockedMarkerStore {
  // 遮断中なら true。印が無く保存先が正常に読めるときだけ false。読めない・壊れている・保存先が無いときは true。例外は投げない。
  isBlocked(): Promise<boolean>;
  // 遮断中の印を保存する（一時ファイルへ書いてから置き換える）。失敗時は例外。
  markBlocked(): Promise<void>;
  // 印を消す（無ければ何もしない）。失敗時は例外。
  clear(): Promise<void>;
}

/**
 * 目的: 遮断中の印を、指定ディレクトリ（proxy 専用の永続ボリューム）に保存する保存先を作る。
 * 入力: dir（保存先のディレクトリ。存在しなければ保存は失敗し、読み取りは遮断中になる）。
 * 出力: BlockedMarkerStore。
 * 失敗時の方針: 印の有無を確かめられないときは遮断中と答える。保存と消去の失敗は例外にして、呼び出し側が遮断へ回す。
 */
// 保存先の読み取りに使う操作（試験で失敗を注入するために差し替えられる）。
export interface BlockedMarkerFsOps {
  stat(path: string): Promise<unknown>;
  readdir(path: string): Promise<unknown>;
}

const NODE_FS_OPS: BlockedMarkerFsOps = { stat, readdir };

export function createBlockedMarkerStore(dir: string, fsOps: BlockedMarkerFsOps = NODE_FS_OPS): BlockedMarkerStore {
  const markerPath = join(dir, BLOCKED_MARKER_FILE_NAME);
  const temporaryPath = join(dir, TEMPORARY_FILE_NAME);

  return {
    async isBlocked(): Promise<boolean> {
      try {
        // 中身は見ない。ファイルがあれば、中身が壊れていても遮断側に倒す。
        await fsOps.stat(markerPath);
        return true;
      } catch (error) {
        // 印が無い（ENOENT）と言えるのは、保存先を読めたときだけ。それ以外の失敗、読めない保存先は遮断中とする。
        if (!isNotFound(error)) return true;
        return !(await canReadDirectory(dir, fsOps));
      }
    },

    async markBlocked(): Promise<void> {
      // 一時ファイルへ書いて同期し、名前を置き換えてから、ディレクトリの同期で名前の変更を確定させる。
      const handle = await open(temporaryPath, "w", 0o600);
      try {
        await handle.writeFile(MARKER_CONTENT);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporaryPath, markerPath);
      await syncDirectory(dir);
    },

    async clear(): Promise<void> {
      // force は「無いこと」だけを無視する。ディレクトリなど消せないものは例外にする。
      await rm(markerPath, { force: true });
      await syncDirectory(dir);
    },
  };
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT";
}

// 保存先の中身を読める（検索と読み取りの権限がある）ことを確かめる。読めなければ false。
async function canReadDirectory(path: string, fsOps: BlockedMarkerFsOps): Promise<boolean> {
  try {
    await fsOps.readdir(path);
    return true;
  } catch {
    return false;
  }
}

async function syncDirectory(dir: string): Promise<void> {
  const handle = await open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
