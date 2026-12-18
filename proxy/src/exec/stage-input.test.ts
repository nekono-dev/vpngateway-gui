// 責務: 段コンテナの MTU・ping・キャッシュ読み取りの値の検査（stage-input.ts）を試験する。値は API 由来として扱い、範囲外・型違い・注入の形を拒否することを確かめる。

import { describe, expect, it } from "vitest";
import {
  CACHE_PATH_MAX_LENGTH,
  MTU_MAX,
  MTU_MIN,
  parseCacheRequest,
  parseCacheRoot,
  parseMtuProbeRequest,
  parseMtuRequest,
  PROBE_PAYLOAD_MAX,
  PROBE_PAYLOAD_MIN,
} from "./stage-input.js";

describe("parseMtuRequest（POST /stage/mtu の本文）", () => {
  it("1280〜1500 の整数だけを受け付ける", () => {
    expect(parseMtuRequest({ mtu: MTU_MIN })).toBe(MTU_MIN);
    expect(parseMtuRequest({ mtu: 1400 })).toBe(1400);
    expect(parseMtuRequest({ mtu: MTU_MAX })).toBe(MTU_MAX);
  });

  it.each([
    ["範囲の下", { mtu: MTU_MIN - 1 }],
    ["範囲の上", { mtu: MTU_MAX + 1 }],
    ["小数", { mtu: 1400.5 }],
    ["文字列", { mtu: "1400" }],
    ["配列", { mtu: [1400] }],
    ["オブジェクト", { mtu: {} }],
    ["null", { mtu: null }],
    ["項目なし", {}],
    ["余分な項目", { mtu: 1400, interface: "eth0" }],
    ["配列の本文", [1400]],
    ["値そのもの", 1400],
    ["null の本文", null],
  ])("%s は拒否する", (_name, value) => {
    expect(parseMtuRequest(value)).toBeUndefined();
  });
});

describe("parseMtuProbeRequest（POST /stage/mtu-probe の本文）", () => {
  it("IP と ICMP のヘッダ（28 バイト）を除いた範囲の大きさだけを受け付ける", () => {
    expect(PROBE_PAYLOAD_MIN).toBe(MTU_MIN - 28);
    expect(PROBE_PAYLOAD_MAX).toBe(MTU_MAX - 28);
    expect(parseMtuProbeRequest({ payload: PROBE_PAYLOAD_MIN })).toBe(PROBE_PAYLOAD_MIN);
    expect(parseMtuProbeRequest({ payload: PROBE_PAYLOAD_MAX })).toBe(PROBE_PAYLOAD_MAX);
  });

  it.each([
    ["範囲の下", { payload: PROBE_PAYLOAD_MIN - 1 }],
    ["範囲の上", { payload: PROBE_PAYLOAD_MAX + 1 }],
    ["負の数", { payload: -1 }],
    ["小数", { payload: 1300.1 }],
    ["文字列の数", { payload: "1300" }],
    ["文字列の注入", { payload: "1300; reboot" }],
    ["配列", { payload: [1300] }],
    ["null", { payload: null }],
    ["項目なし", {}],
    ["宛先の指定（固定の宛先を変えさせない）", { payload: 1300, target: "203.0.113.1" }],
  ])("%s は拒否する", (_name, value) => {
    expect(parseMtuProbeRequest(value)).toBeUndefined();
  });
});

describe("parseCacheRequest（POST /stage/cache-file の本文）", () => {
  it("置き場からの相対パス（英数字・._- と / の区切り）を受け付ける", () => {
    expect(parseCacheRequest({ path: "VPN/serverlist.json" })).toBe("VPN/serverlist.json");
    expect(parseCacheRequest({ path: "serverlist.json" })).toBe("serverlist.json");
  });

  it.each([
    ["絶対パス", { path: "/etc/passwd" }],
    ["親への移動", { path: "../secret" }],
    ["途中の親への移動", { path: "VPN/../../secret" }],
    ["カレントの指定", { path: "./serverlist.json" }],
    ["空の区切り", { path: "VPN//serverlist.json" }],
    ["末尾の区切り", { path: "VPN/" }],
    ["空文字", { path: "" }],
    ["空白を含む", { path: "VPN/server list.json" }],
    ["改行を含む", { path: "VPN/a\nb.json" }],
    ["NUL を含む", { path: "VPN/a\u0000b.json" }],
    ["バックスラッシュ", { path: "VPN\\serverlist.json" }],
    ["シェルの記号", { path: "VPN/$(id).json" }],
    ["`-` で始まる区切り", { path: "VPN/-x.json" }],
    ["`.` で始まる名前", { path: "VPN/.hidden" }],
    ["上限を超える長さ", { path: `VPN/${"a".repeat(CACHE_PATH_MAX_LENGTH)}` }],
    ["文字列でない値", { path: ["VPN/serverlist.json"] }],
    ["余分な項目", { path: "VPN/serverlist.json", root: "/" }],
    ["項目なし", {}],
    ["配列の本文", ["VPN/serverlist.json"]],
  ])("%s は拒否する", (_name, value) => {
    expect(parseCacheRequest(value)).toBeUndefined();
  });
});

describe("parseCacheRoot（宣言された一覧キャッシュの置き場）", () => {
  it("絶対パスで制御文字を含まないものを受け付ける", () => {
    expect(parseCacheRoot("/home/vpngwgui/.cache/Proton")).toBe("/home/vpngwgui/.cache/Proton");
  });

  it.each([
    ["未設定", undefined],
    ["空文字", ""],
    ["相対パス", "cache/Proton"],
    ["改行を含む", "/home/a\nb"],
    ["NUL を含む", "/home/a\u0000b"],
    ["数値", 5],
  ])("%s は拒否する", (_name, value) => {
    expect(parseCacheRoot(value as string | undefined)).toBeUndefined();
  });
});
