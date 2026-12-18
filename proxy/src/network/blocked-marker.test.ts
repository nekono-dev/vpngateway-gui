// 責務: 遮断中の印（proxy 専用の永続ボリューム）の保存・読み戻し・消去と、読めない・壊れているときの遮断側の扱いを検証する。

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BLOCKED_MARKER_FILE_NAME, createBlockedMarkerStore } from "./blocked-marker.js";

// 一時ディレクトリはプロジェクト内（.cc-sdd-bootstrap/tmp/、git 管理外）に作る。
const workRoot = fileURLToPath(new URL("../../../.cc-sdd-bootstrap/tmp/", import.meta.url));
let base: string;

beforeEach(() => {
  mkdirSync(workRoot, { recursive: true });
  base = mkdtempSync(join(workRoot, "blocked-marker-"));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("createBlockedMarkerStore（遮断中の印）", () => {
  it("印が無い状態は遮断中ではない（初回の起動・通常の運用）", async () => {
    const store = createBlockedMarkerStore(base);
    await expect(store.isBlocked()).resolves.toBe(false);
  });

  it("保存すると遮断中と読め、保存内容は固定の 1 行だけになる（任意の入力を書かない）", async () => {
    const store = createBlockedMarkerStore(base);
    await store.markBlocked();

    await expect(store.isBlocked()).resolves.toBe(true);
    expect(readFileSync(join(base, BLOCKED_MARKER_FILE_NAME), "utf8")).toBe("blocked\n");
  });

  it("保存は一時ファイルを経由し、完了後に一時ファイルは残らない", async () => {
    const store = createBlockedMarkerStore(base);
    await store.markBlocked();
    await store.markBlocked();

    expect(readdirSync(base)).toEqual([BLOCKED_MARKER_FILE_NAME]);
  });

  it("消去すると通す扱いに戻り、印が無いときの消去も成功する", async () => {
    const store = createBlockedMarkerStore(base);
    await store.markBlocked();
    await store.clear();

    await expect(store.isBlocked()).resolves.toBe(false);
    expect(existsSync(join(base, BLOCKED_MARKER_FILE_NAME))).toBe(false);
    await expect(store.clear()).resolves.toBeUndefined();
  });

  it("保存先に書けないとき（保存先が通常のファイル）は保存が例外で失敗する", async () => {
    const notADirectory = join(base, "file-not-dir");
    writeFileSync(notADirectory, "x");
    const store = createBlockedMarkerStore(notADirectory);

    await expect(store.markBlocked()).rejects.toThrow();
  });

  it("保存先のディレクトリが無いときは、読めない扱いで遮断中と答える（fail-closed）", async () => {
    const store = createBlockedMarkerStore(join(base, "missing"));

    await expect(store.isBlocked()).resolves.toBe(true);
  });

  it("印を読めないとき（印の場所がディレクトリ）は遮断中と答える（fail-closed）", async () => {
    mkdirSync(join(base, BLOCKED_MARKER_FILE_NAME));
    const store = createBlockedMarkerStore(base);

    await expect(store.isBlocked()).resolves.toBe(true);
  });

  it.each([
    ["空の内容", ""],
    ["別の内容", "open\n"],
    ["固定の値の後ろに余分な内容", "blocked\nextra"],
    ["大文字の値", "BLOCKED\n"],
  ])("壊れた印（%s）は遮断中と答える（偽の値で通さない）", async (_label, content) => {
    writeFileSync(join(base, BLOCKED_MARKER_FILE_NAME), content);
    const store = createBlockedMarkerStore(base);

    await expect(store.isBlocked()).resolves.toBe(true);
  });

  it("消去できないとき（印の場所がディレクトリ）は例外で失敗し、呼び出し側が遮断へ回せる", async () => {
    mkdirSync(join(base, BLOCKED_MARKER_FILE_NAME));
    const store = createBlockedMarkerStore(base);

    await expect(store.clear()).rejects.toThrow();
  });
});

describe("印の読み戻し（ENOENT は、保存先を読めたときだけ「印なし」）", () => {
  // 保存先の読み取りを偽物にする（root では権限の制限が効かないため、権限の代わりに失敗を注入する）。
  function injected(overrides: { stat?: () => Promise<unknown>; readdir?: () => Promise<string[]> }) {
    const realStat = async (path: string) => (await import("node:fs/promises")).stat(path);
    return {
      stat: overrides.stat ?? realStat,
      readdir: overrides.readdir ?? (async () => []),
    } as never;
  }
  const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  const eacces = () => Object.assign(new Error("EACCES"), { code: "EACCES" });

  it("印が無く、保存先を読める（検索と読み取り）ときだけ、印なしと判定する", async () => {
    const store = createBlockedMarkerStore(base, injected({
      stat: async () => { throw enoent(); },
      readdir: async () => [],
    }));
    await expect(store.isBlocked()).resolves.toBe(false);
  });

  it("印が無くても、保存先を読めない（readdir が EACCES）なら遮断中と判定する", async () => {
    const store = createBlockedMarkerStore(base, injected({
      stat: async () => { throw enoent(); },
      readdir: async () => { throw eacces(); },
    }));
    await expect(store.isBlocked()).resolves.toBe(true);
  });

  it("印の確認が ENOENT 以外（EACCES）で失敗したら、保存先を読めても遮断中と判定する", async () => {
    const store = createBlockedMarkerStore(base, injected({
      stat: async () => { throw eacces(); },
      readdir: async () => [],
    }));
    await expect(store.isBlocked()).resolves.toBe(true);
  });

  // root は読み取り権限の制限を受けないため、この試験は root のときは飛ばす（上の注入の試験が root でも同じ判定を確かめる）。
  it.skipIf(process.getuid?.() === 0)("検索権限だけのディレクトリ（読み取り権限なし）は、印が無くても遮断中と判定する", async () => {
    const { chmodSync } = await import("node:fs");
    const dir = join(base, "search-only");
    mkdirSync(dir);
    chmodSync(dir, 0o100);
    try {
      const store = createBlockedMarkerStore(dir);
      await expect(store.isBlocked()).resolves.toBe(true);
    } finally {
      chmodSync(dir, 0o700);
    }
  });
});
