// 責務: 段コンテナで宣言された一覧キャッシュの置き場の下にある通常ファイルを、記述子から少しずつ読んで返す（POST /stage/cache-file）。置き場の外・記号リンクの脱出・通常ファイル以外・上限超えは拒否する。

import { constants } from "node:fs";
import { open, readlink, realpath, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { sendJson } from "../lib/http-json.js";
import { readSmallJsonBody } from "./stage-body.js";
import { parseCacheRequest, parseCacheRoot } from "./stage-input.js";

// 読み取るファイルの上限（4 MiB）。一覧キャッシュの用途に合わせる。上限を超えるファイルは中身を返さない。
export const CACHE_FILE_MAX_BYTES = 4 * 1024 * 1024;
// 一度に読む大きさ。応答は読んだ分だけ送るため、メモリ上に載るのはこの大きさまで。
const READ_CHUNK_BYTES = 64 * 1024;

// 応答を送っている途中の読み取りの数。応答が閉じられて後始末が済めば 0 に戻る（試験で、ランナー側の読み取りが残らないことを確かめる）。
let openStreams = 0;

/** 応答を送っている途中のキャッシュ読み取りの数（試験用）。 */
export function activeCacheStreams(): number {
  return openStreams;
}

export interface OpenedCacheFile {
  handle: FileHandle;
  size: number;
}

/**
 * 目的: 宣言された置き場の下の通常ファイルを、記述子で開く。パスの解決で外へ出ないことを、開いた後の記述子の実体で確かめる（TOCTOU に強い）。
 * 入力: root(検査を通った絶対パスの置き場), relative(検査を通った相対パス）。
 * 出力: 開けた記述子と大きさ。置き場の外・通常ファイル以外・上限超え・開けないものは undefined（記述子は閉じている）。
 * 手順: FIFO で止まらないよう O_NONBLOCK で開く（記号リンクは解決する）。開いた記述子が通常ファイルで、
 *   その実体（/proc/self/fd の指す先）が置き場の下にあり、上限以下のときだけ返す。以後の読み取りは同じ記述子で行う。
 * 限界: 置き場の中を指す記号リンクは読める。実体が置き場の外なら拒否する。
 */
export async function openDeclaredCacheFile(root: string, relative: string): Promise<OpenedCacheFile | undefined> {
  const realRoot = await realpath(root);
  const handle = await open(join(realRoot, relative), constants.O_RDONLY | constants.O_NONBLOCK).catch(() => undefined);
  if (handle === undefined) return undefined;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > CACHE_FILE_MAX_BYTES) {
      await handle.close();
      return undefined;
    }
    const actual = await readlink(`/proc/self/fd/${handle.fd}`);
    if (!actual.startsWith(`${realRoot}/`)) {
      await handle.close();
      return undefined;
    }
    return { handle, size: info.size };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

// 書き込みの待ち（drain）か、応答が閉じられるまで待つ。
function waitForDrainOrClose(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      res.off("drain", done);
      res.off("close", done);
      resolve();
    };
    res.once("drain", done);
    res.once("close", done);
  });
}

/**
 * 目的: 開いたファイルの中身を、少しずつ応答へ書く。書き込みが詰まれば drain を待ち、応答が閉じられたら読むのをやめる。
 * 入力: file(openDeclaredCacheFile の結果), res(応答先), closed(応答が閉じられたかの判定。呼び出し側が close で立てる)。
 * 出力: なし。読んだ大きさが想定と違えば（読み取り中にファイルが縮んだ）応答を破棄し、長さの違う応答を完了させない。
 */
async function streamCacheFile(file: OpenedCacheFile, res: ServerResponse, closed: () => boolean): Promise<void> {
  let position = 0;
  while (position < file.size) {
    if (closed()) return;
    const length = Math.min(READ_CHUNK_BYTES, file.size - position);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.handle.read(buffer, 0, length, position);
    if (bytesRead === 0) {
      res.destroy();
      return;
    }
    position += bytesRead;
    if (!res.write(buffer.subarray(0, bytesRead)) && !closed()) await waitForDrainOrClose(res);
  }
  res.end();
}

/**
 * 目的: POST /stage/cache-file の要求を処理する。本文の検査、宣言された置き場の確認、ファイルの読み取り（少しずつ送る）。
 * 入力: req(受信リクエスト), res(応答先), cacheRoot(宣言された置き場。STAGE_CACHE_DIR の値。未設定は undefined）。
 * 出力: なし（副作用として応答を書く）。200 は中身（application/octet-stream、長さつき）。
 *   400 本文の検査の失敗、413 本文が大きすぎる、404 置き場が宣言されていない（cache_not_declared）または読めない（not_found）。
 *   404 は、置き場の外・記号リンクの脱出・通常ファイル以外・上限超えを区別せずに返す（存在を探らせないため）。
 * 後始末: 応答が途中で閉じられたら読み取りをやめ、記述子を閉じる。
 */
export async function handleStageCacheFile(req: IncomingMessage, res: ServerResponse, cacheRoot: string | undefined): Promise<void> {
  // 要求の受け付けの最初から、応答が閉じられたかを見る（途中の待ちの間に切断されても読み続けない）。
  let closed = false;
  res.once("close", () => {
    closed = true;
  });
  const body = await readSmallJsonBody(req);
  if (body.kind === "too_large") {
    sendJson(res, 413, { error: "body_too_large" });
    return;
  }
  const relative = body.kind === "ok" ? parseCacheRequest(body.value) : undefined;
  if (relative === undefined) {
    sendJson(res, 400, { error: "invalid_request" });
    return;
  }
  const root = parseCacheRoot(cacheRoot);
  if (root === undefined) {
    sendJson(res, 404, { error: "cache_not_declared" });
    return;
  }
  let file: OpenedCacheFile | undefined;
  try {
    file = await openDeclaredCacheFile(root, relative);
  } catch {
    file = undefined;
  }
  if (file === undefined) {
    sendJson(res, 404, { error: "not_found" });
    return;
  }
  openStreams++;
  try {
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(file.size) });
    await streamCacheFile(file, res, () => closed);
  } finally {
    openStreams--;
    await file.handle.close().catch(() => undefined);
  }
}
