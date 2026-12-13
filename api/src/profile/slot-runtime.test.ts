// 責務: 段コンテナの実行環境の宣言（profile.json の slotRuntime）の型と読み込みの検査。
// 正しい宣言が読めること、欠けた項目・不正な値・未知の項目を拒否すること、同梱のベンダーの宣言が期待どおりであることを確かめる。

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Value } from "@sinclair/typebox/value";
import { SlotRuntimeSchema, VendorProfileSchema, type VendorProfile } from "./profile.schema.js";
import { parseProfileFile, validateProfile } from "./profile-loader.js";

const repoRoot = join(import.meta.dirname, "..", "..", "..");

const loadBundle = (id: string): VendorProfile =>
  JSON.parse(readFileSync(join(repoRoot, "vendors", id, "profile.json"), "utf8")) as VendorProfile;

// 検査用の正しい宣言。各テストは、これを複製して一部だけを壊す。
const valid = (): Record<string, unknown> => ({
  image: "vpngwgui-runner-example",
  volumes: [{ name: "example-config", path: "/home/vpngwgui/.config/example" }],
  cacheDir: "/home/vpngwgui/.cache/example",
  devices: ["/dev/net/tun"],
});

describe("SlotRuntimeSchema（段コンテナの実行環境の型）", () => {
  it("正しい宣言を通す", () => {
    expect(Value.Check(SlotRuntimeSchema, valid())).toBe(true);
  });

  it("一覧キャッシュの置き場（cacheDir）と装置（devices の空配列）は省略・空を許す", () => {
    const { cacheDir: _cacheDir, ...withoutCache } = valid();
    void _cacheDir;
    expect(Value.Check(SlotRuntimeSchema, withoutCache)).toBe(true);
    expect(Value.Check(SlotRuntimeSchema, { ...valid(), devices: [] })).toBe(true);
  });

  it.each([
    ["イメージが無い", (d: Record<string, unknown>) => delete d.image],
    ["保存領域（volumes）が無い", (d: Record<string, unknown>) => delete d.volumes],
    ["装置（devices）が無い", (d: Record<string, unknown>) => delete d.devices],
    ["イメージが空", (d: Record<string, unknown>) => (d.image = "")],
    ["イメージに空白を含む", (d: Record<string, unknown>) => (d.image = "bad image")],
    ["イメージに大文字を含む", (d: Record<string, unknown>) => (d.image = "Bad-Image")],
    ["保存領域の名前が空", (d: Record<string, unknown>) => (d.volumes = [{ name: "", path: "/data" }])],
    ["保存領域の名前に / を含む", (d: Record<string, unknown>) => (d.volumes = [{ name: "a/b", path: "/data" }])],
    ["保存領域の場所が相対パス", (d: Record<string, unknown>) => (d.volumes = [{ name: "data", path: "data" }])],
    ["保存領域の場所に改行を含む", (d: Record<string, unknown>) => (d.volumes = [{ name: "data", path: "/a\nb" }])],
    ["保存領域の項目に場所（path）が無い", (d: Record<string, unknown>) => (d.volumes = [{ name: "data" }])],
    ["キャッシュの置き場が相対パス", (d: Record<string, unknown>) => (d.cacheDir = "cache")],
    ["装置が /dev の外", (d: Record<string, unknown>) => (d.devices = ["/etc/passwd"])],
    ["装置に .. を含む", (d: Record<string, unknown>) => (d.devices = ["/dev/../etc/passwd"])],
    ["装置が空文字", (d: Record<string, unknown>) => (d.devices = [""])],
    ["旧形式の項目（network）を含む", (d: Record<string, unknown>) => (d.network = "vpngwgui-runner-example")],
    ["旧形式の項目（dataPath）を含む", (d: Record<string, unknown>) => (d.dataPath = "/data")],
    ["保存領域の項目に未知の項目を含む", (d: Record<string, unknown>) => (d.volumes = [{ name: "data", path: "/data", mode: "rw" }])],
  ])("%s は拒否する", (_label, break_) => {
    const decl = valid();
    break_(decl);
    expect(Value.Check(SlotRuntimeSchema, decl)).toBe(false);
  });

  // 型違い（数値・配列・オブジェクトを文字列などの位置に与える）も拒否する。
  it.each([
    ["イメージが数値", (d: Record<string, unknown>) => (d.image = 123)],
    ["イメージが配列", (d: Record<string, unknown>) => (d.image = ["vpngwgui-runner-example"])],
    ["保存領域が文字列", (d: Record<string, unknown>) => (d.volumes = "example-config")],
    ["保存領域の要素が数値", (d: Record<string, unknown>) => (d.volumes = [1])],
    ["保存領域の要素が配列", (d: Record<string, unknown>) => (d.volumes = [["example-config", "/data"]])],
    ["保存領域の名前が数値", (d: Record<string, unknown>) => (d.volumes = [{ name: 1, path: "/data" }])],
    ["保存領域の場所が配列", (d: Record<string, unknown>) => (d.volumes = [{ name: "data", path: ["/data"] }])],
    ["キャッシュの置き場が数値", (d: Record<string, unknown>) => (d.cacheDir = 5)],
    ["装置が文字列", (d: Record<string, unknown>) => (d.devices = "/dev/net/tun")],
    ["装置の要素が数値", (d: Record<string, unknown>) => (d.devices = [1])],
    ["装置の要素が配列", (d: Record<string, unknown>) => (d.devices = [["/dev/net/tun"]])],
  ])("型違い（%s）は拒否する", (_label, break_) => {
    const decl = valid();
    break_(decl);
    expect(Value.Check(SlotRuntimeSchema, decl)).toBe(false);
  });
});

// イメージ参照の文法（Docker の参照の形）。リポジトリ名の各要素は小文字英数字と区切り（`.` `_` `__` `-`）、
// 先頭・末尾は英数字、空要素なし。タグは `[\w][\w.-]{0,127}`、任意のレジストリ host[:port] を前に付けられる。
describe("イメージ参照の文法（Docker の参照の形）", () => {
  const imageOf = (image: string): Record<string, unknown> => ({ ...valid(), image });

  it.each([
    "vpngwgui-runner-adguardvpn",
    "vpngwgui-runner-protonvpn",
    "vpngwgui-runner-protonvpn:1.0",
    "x/y",
    "a.b/c__d/e-f",
    "a--b",
    "registry.example.com/vpngwgui/runner:latest",
    "registry.example.com:5000/vpngwgui/runner:v1.2_3-rc.1",
    "localhost:5000/runner",
    `a:${"b".repeat(128)}`,
  ])("正しい参照 %s を通す", (image) => {
    expect(Value.Check(SlotRuntimeSchema, imageOf(image))).toBe(true);
  });

  it.each([
    ["空", ""],
    ["空白を含む", "bad image"],
    ["大文字を含む（リポジトリ名）", "Bad-Image"],
    ["先頭が /", "/runner"],
    ["先頭が -", "-runner"],
    ["末尾が /（空の要素）", "runner/"],
    ["途中が空の要素（//）", "vendor//runner"],
    ["要素の先頭が -", "a/-b"],
    ["要素の末尾が -", "a-/b"],
    ["要素の末尾が /（空の要素）", "a/b-"],
    ["区切りが .. の連続", "a..b"],
    ["区切りが _ の後に区切り ._", "a._b"],
    ["タグが空", "a:"],
    ["タグの先頭が .", "a:.x"],
    ["タグが 129 字以上", `a:${"b".repeat(129)}`],
    ["タグに使えない文字（@）", "a:b@c"],
    ["改行を含む", "a\nb"],
  ])("不正な参照（%s）は拒否する", (_label, image) => {
    expect(Value.Check(SlotRuntimeSchema, imageOf(image))).toBe(false);
  });
});

describe("VendorProfileSchema と slotRuntime", () => {
  it("slotRuntime の中身が不正なプロファイルは拒否する", () => {
    const profile = { ...loadBundle("adguardvpn"), slotRuntime: { ...valid(), image: "" } };
    expect(Value.Check(VendorProfileSchema, profile)).toBe(false);
  });

  it("保存領域の名前が重複するプロファイルは、読み込みの組合せ検査で拒否する", () => {
    const profile: VendorProfile = {
      ...loadBundle("adguardvpn"),
      slotRuntime: {
        image: "vpngwgui-runner-example",
        volumes: [
          { name: "data", path: "/home/vpngwgui/a" },
          { name: "data", path: "/home/vpngwgui/b" },
        ],
        devices: [],
      },
    };
    expect(Value.Check(VendorProfileSchema, profile)).toBe(true);
    expect(() => validateProfile(profile)).toThrow("slotRuntime.volumes");
  });

  it("保存領域の場所が重複するプロファイルは、読み込みの組合せ検査で拒否する", () => {
    const profile: VendorProfile = {
      ...loadBundle("adguardvpn"),
      slotRuntime: {
        image: "vpngwgui-runner-example",
        volumes: [
          { name: "a", path: "/home/vpngwgui/data" },
          { name: "b", path: "/home/vpngwgui/data" },
        ],
        devices: [],
      },
    };
    expect(() => validateProfile(profile)).toThrow("slotRuntime.volumes");
  });
});

// 保存領域の場所は、Docker と同じ POSIX の正規化（末尾の / の除去、連続する / の畳み込み、. 要素の除去）で比べる。
// 正規化後に重複する場所、正規化後にルート（/）になる場所、.. を含む場所は拒否する。
describe("保存領域の場所の正規化（読み込みの組合せ検査）", () => {
  const withVolumes = (paths: string[]): VendorProfile => ({
    ...loadBundle("adguardvpn"),
    slotRuntime: {
      image: "vpngwgui-runner-example",
      volumes: paths.map((path, i) => ({ name: `vol${i}`, path })),
      devices: [],
    },
  });

  it.each([
    ["/data と /data/（末尾の / の有無）", ["/data", "/data/"]],
    ["/data と //data（連続する /）", ["/data", "//data"]],
    ["/data と /./data（. 要素）", ["/data", "/./data"]],
    ["/data/ と /data//（末尾の連続）", ["/data/", "/data//"]],
  ])("正規化後に重複する場所（%s）は拒否する", (_label, paths) => {
    expect(() => validateProfile(withVolumes(paths))).toThrow("slotRuntime.volumes");
  });

  it.each([
    ["/", ["/"]],
    ["//", ["//"]],
    ["/./", ["/./"]],
  ])("正規化後にルートになる場所（%s）は拒否する", (_label, paths) => {
    expect(() => validateProfile(withVolumes(paths))).toThrow("slotRuntime.volumes");
  });

  it.each([
    ["/a/../b", ["/a/../b"]],
    ["/../b", ["/../b"]],
    ["/a/..", ["/a/.."]],
  ])(".. を含む場所（%s）は拒否する", (_label, paths) => {
    expect(() => validateProfile(withVolumes(paths))).toThrow("slotRuntime.volumes");
  });

  it("正当な場所（AdGuard VPN と Proton VPN の保存領域）は通る", () => {
    expect(() =>
      validateProfile(
        withVolumes([
          "/home/vpngwgui/.local/share/adguardvpn-cli",
          "/home/vpngwgui/.cache/Proton",
        ]),
      ),
    ).not.toThrow();
  });
});

describe("同梱のベンダーの slotRuntime（段コンテナの実行環境）", () => {
  it("AdGuard VPN は、イメージ・ログインの保存領域・/dev/net/tun を宣言する", () => {
    const profile = loadBundle("adguardvpn");
    expect(Value.Check(VendorProfileSchema, profile)).toBe(true);
    expect(() => validateProfile(profile)).not.toThrow();
    expect(profile.slotRuntime).toEqual({
      image: "vpngwgui-runner-adguardvpn",
      volumes: [{ name: "adguard-data", path: "/home/vpngwgui/.local/share/adguardvpn-cli" }],
      devices: ["/dev/net/tun"],
    });
  });

  it("Proton VPN は、イメージ・設定と鍵の保存領域・一覧キャッシュの置き場を宣言する", () => {
    const profile = loadBundle("protonvpn");
    expect(Value.Check(VendorProfileSchema, profile)).toBe(true);
    expect(() => validateProfile(profile)).not.toThrow();
    expect(profile.slotRuntime).toEqual({
      image: "vpngwgui-runner-protonvpn",
      volumes: [
        { name: "proton-config", path: "/home/vpngwgui/.config/Proton" },
        { name: "proton-keyrings", path: "/home/vpngwgui/.local/share/keyrings" },
        // 出口の既存の一覧キャッシュのボリューム（compose の proton-cache）。API が読み取る名前を変えないため、宣言の名前も同じにする。
        { name: "proton-cache", path: "/home/vpngwgui/.cache/Proton" },
      ],
      cacheDir: "/home/vpngwgui/.cache/Proton",
      devices: [],
    });
  });

  it("同梱の全ベンダーは slotRuntime を持つ（段数 2 以上で使うため）", () => {
    for (const id of ["adguardvpn", "protonvpn"]) {
      expect(loadBundle(id).slotRuntime, id).toBeDefined();
    }
  });

  it("旧い宣言の項目（network・dataPath）を残していない", () => {
    for (const id of ["adguardvpn", "protonvpn"]) {
      const runtime = loadBundle(id).slotRuntime as unknown as Record<string, unknown>;
      expect(runtime).not.toHaveProperty("network");
      expect(runtime).not.toHaveProperty("dataPath");
    }
  });
});

// 実際の読み込み経路（parseProfileFile）で、不正な宣言を含むファイルを拒否することを確かめる。
// 一時ファイルは os.tmpdir() の下に作り、後始末する。
describe("parseProfileFile（実際の読み込み経路）", () => {
  let dir = "";
  let counter = 0;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "slot-runtime-"));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // 同梱のAdGuard VPNの宣言を複製し、段コンテナの実行環境の部分だけを書き換えて一時ファイルに書く。
  const writeProfile = (breakRuntime: (runtime: Record<string, unknown>) => void): string => {
    const profile = loadBundle("adguardvpn") as unknown as Record<string, unknown>;
    const runtime = structuredClone(profile.slotRuntime) as Record<string, unknown>;
    breakRuntime(runtime);
    profile.slotRuntime = runtime;
    counter += 1;
    const path = join(dir, `profile-${counter}.json`);
    writeFileSync(path, JSON.stringify(profile));
    return path;
  };

  it("同梱の宣言（Proton VPN と AdGuard VPN）は読み込める", () => {
    expect(() => parseProfileFile(join(repoRoot, "vendors", "protonvpn", "profile.json"))).not.toThrow();
    expect(() => parseProfileFile(join(repoRoot, "vendors", "adguardvpn", "profile.json"))).not.toThrow();
  });

  it.each([
    ["イメージが空", (r: Record<string, unknown>) => (r.image = "")],
    ["イメージが末尾 / の空要素", (r: Record<string, unknown>) => (r.image = "runner/")],
    ["イメージが // の空要素", (r: Record<string, unknown>) => (r.image = "vendor//runner")],
    ["イメージが大文字", (r: Record<string, unknown>) => (r.image = "Vpngwgui-Runner")],
    ["イメージが数値", (r: Record<string, unknown>) => (r.image = 123)],
    ["保存領域が文字列", (r: Record<string, unknown>) => (r.volumes = "adguard-data")],
    ["保存領域の名前が空", (r: Record<string, unknown>) => (r.volumes = [{ name: "", path: "/data" }])],
    ["保存領域の場所が相対", (r: Record<string, unknown>) => (r.volumes = [{ name: "data", path: "data" }])],
    ["装置が文字列", (r: Record<string, unknown>) => (r.devices = "/dev/net/tun")],
    ["装置に .. を含む", (r: Record<string, unknown>) => (r.devices = ["/dev/../etc/passwd"])],
    ["キャッシュの置き場が数値", (r: Record<string, unknown>) => (r.cacheDir = 5)],
    ["旧形式の項目（network）を含む", (r: Record<string, unknown>) => (r.network = "vpngwgui-runner-adguardvpn")],
    ["保存領域の名前が重複", (r: Record<string, unknown>) =>
      (r.volumes = [
        { name: "data", path: "/home/vpngwgui/a" },
        { name: "data", path: "/home/vpngwgui/b" },
      ])],
    ["保存領域の場所が /data と /data/（正規化後に重複）", (r: Record<string, unknown>) =>
      (r.volumes = [
        { name: "a", path: "/data" },
        { name: "b", path: "/data/" },
      ])],
    ["保存領域の場所が /data と //data（正規化後に重複）", (r: Record<string, unknown>) =>
      (r.volumes = [
        { name: "a", path: "/data" },
        { name: "b", path: "//data" },
      ])],
    ["保存領域の場所が /（正規化後にルート）", (r: Record<string, unknown>) =>
      (r.volumes = [{ name: "root", path: "/" }])],
    ["保存領域の場所が //（正規化後にルート）", (r: Record<string, unknown>) =>
      (r.volumes = [{ name: "root", path: "//" }])],
    ["保存領域の場所が /a/../b（.. を含む）", (r: Record<string, unknown>) =>
      (r.volumes = [{ name: "data", path: "/a/../b" }])],
  ])("%s の宣言は、読み込みで拒否する", (_label, breakRuntime) => {
    expect(() => parseProfileFile(writeProfile(breakRuntime))).toThrow();
  });

  it("正当な保存領域の場所（AdGuard VPN と Proton VPN の場所）は、読み込みで通る", () => {
    const path = writeProfile((r) => {
      r.volumes = [
        { name: "adguard-data", path: "/home/vpngwgui/.local/share/adguardvpn-cli" },
        { name: "proton-cache", path: "/home/vpngwgui/.cache/Proton" },
      ];
    });
    expect(() => parseProfileFile(path)).not.toThrow();
  });
});
