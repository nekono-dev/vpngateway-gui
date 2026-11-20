// 責務: 段規則要求の allowlist と安全な適用順序を検証する。

import { describe, expect, it, vi } from "vitest";
import { access, readFile, stat } from "node:fs/promises";
import { applyStageRules, isValidStageRules } from "./stage-rules.js";

const valid = { teardownCommands: ["ip route del default dev tun1"], nftRules: [
  "add table inet vpngw_multihop_chain_1",
  "add chain inet vpngw_multihop_chain_1 forward { type filter hook forward priority 0 ; policy drop ; }",
  "add chain inet vpngw_multihop_chain_1 postrouting { type nat hook postrouting priority 100 ; }",
  'add rule inet vpngw_multihop_chain_1 forward iifname "eth1" oifname "tun1" accept',
  'add rule inet vpngw_multihop_chain_1 forward iifname "tun1" ct state established,related accept',
  'add rule inet vpngw_multihop_chain_1 postrouting ip saddr 10.70.0.0/24 oifname "tun1" masquerade',
].join("\n") + "\n", ipCommands: ["ip route replace default dev tun1"] };

describe("stage rules allowlist", () => {
  it("accepts generated stage rules and rejects shell or unrelated commands", () => {
    expect(isValidStageRules(valid)).toBe(true);
    expect(isValidStageRules({ ...valid, ipCommands: ["ip route replace default dev tun1; id"] })).toBe(false);
    expect(isValidStageRules({ ...valid, nftRules: "flush ruleset" })).toBe(false);
    expect(isValidStageRules({ ...valid, teardownCommands: ["rm -rf /"] })).toBe(false);
  });
  it.each([
    ["別テーブル", { ...valid, nftRules: valid.nftRules + `add table inet vpngw_multihop_other\n` }],
    ["未生成 chain policy", { ...valid, nftRules: valid.nftRules.replace("priority 0 ; policy drop", "priority 0 ; policy accept") }],
    ["範囲外 table", { ...valid, teardownCommands: ["ip route flush table 200"] }],
    ["-f 以外のオプション", { ...valid, ipCommands: ["ip -force route replace default dev tun1"] }],
    ["余計なトークン", { ...valid, ipCommands: ["ip route replace default dev tun1 extra"] }],
    ["改行注入", { ...valid, ipCommands: ["ip route replace default dev tun1\nid"] }],
    ["ip netns", { ...valid, ipCommands: ["ip netns exec x ip link set tun1 up"] }],
    ["ip link", { ...valid, ipCommands: ["ip link set tun1 up"] }],
  ])("%s を拒否する", (_name, value) => expect(isValidStageRules(value)).toBe(false));
  it("executes teardown, nft, then ip and selects sudo for non-root", async () => {
    const calls: Array<{ binary: string; args: string[]; script?: string; fileMode?: number; directoryMode?: number }> = [];
    const run = vi.fn(async (binary: string, args: string[]) => {
      const file = args[args.length - 1];
      const isNft = file?.endsWith("rules.nft") ?? false;
      const script = isNft ? await readFile(file!, "utf8") : undefined;
      const fileMode = isNft ? (await stat(file!)).mode & 0o777 : undefined;
      const directoryMode = isNft ? (await stat(file!.replace(/\/rules\.nft$/, ""))).mode & 0o777 : undefined;
      calls.push({ binary, args, script, fileMode, directoryMode });
    });
    await applyStageRules(valid, run, () => false);
    expect(calls.map((call) => call.binary)).toEqual(["sudo", "sudo", "sudo"]);
    expect(calls[1]?.args.slice(0, 3)).toEqual(["-n", "nft", "-f"]);
    expect(calls[1]?.args[3]).toMatch(/\/vpngw-nft-[^/]+\/rules\.nft$/);
    expect(calls[1]?.script).toBe(valid.nftRules);
    expect(calls[1]?.fileMode).toBe(0o600);
    expect(calls[1]?.directoryMode).toBe(0o700);
    await expect(access(calls[1]!.args[3]!)).rejects.toThrow();
  });
  it("teardown 対象がなくても nft と ip の適用を続行する", async () => {
    const calls: Array<{ binary: string; args: string[]; script?: string }> = [];
    const run = vi.fn(async (binary: string, args: string[]) => {
      const file = args.at(-1);
      const script = file?.endsWith("rules.nft") ? await readFile(file, "utf8") : undefined;
      calls.push({ binary, args, script });
      if (`${binary} ${args.join(" ")}` === "ip route del default dev tun1") throw new Error("RTNETLINK answers: No such process");
    });
    await expect(applyStageRules(valid, run, () => true)).resolves.toBeUndefined();
    expect(calls).toHaveLength(3);
    expect(calls[1]?.args[0]).toBe("-f");
    expect(calls[1]?.args[1]).toMatch(/\/vpngw-nft-[^/]+\/rules\.nft$/);
    expect(calls[1]?.script).toContain("add table inet");
    expect(calls[2]?.args).toEqual(["route", "replace", "default", "dev", "tun1"]);
    await expect(access(calls[1]!.args[1]!)).rejects.toThrow();
  });
  it("teardown の権限・実行失敗では適用を中止して deny-all に落とす", async () => {
    const calls: Array<{ binary: string; args: string[]; script?: string }> = [];
    const run = vi.fn(async (binary: string, args: string[]) => {
      const file = args.at(-1);
      const script = file?.endsWith("rules.nft") ? await readFile(file, "utf8") : undefined;
      calls.push({ binary, args, script });
      if (calls.length === 1) throw new Error("Permission denied");
    });
    await expect(applyStageRules(valid, run, () => true)).rejects.toThrow("Permission denied");
    expect(calls.map((call) => call.script).filter(Boolean)).toEqual([
      "add table inet vpngw_multihop_chain_1\n",
      "delete table inet vpngw_multihop_chain_1\n",
      "add table inet vpngw_multihop_chain_1\nadd chain inet vpngw_multihop_chain_1 forward { type filter hook forward priority 0 ; policy drop ; }\n",
    ]);
  });
  it("nft 適用失敗後に互換性のある deny-all を投入し、各一時ファイルを後始末する", async () => {
    const calls: Array<{ binary: string; args: string[]; script?: string }> = [];
    const run = vi.fn(async (binary: string, args: string[]) => {
      const file = args.at(-1);
      const script = file?.endsWith("rules.nft") ? await readFile(file, "utf8") : undefined;
      calls.push({ binary, args, script });
      if (script === valid.nftRules) throw new Error("injected failure");
    });
    await expect(applyStageRules(valid, run, () => true)).rejects.toThrow("injected failure");
    expect(calls).toHaveLength(5);
    expect(calls[1]?.args).toEqual(["-f", calls[1]?.args[1]]);
    expect(calls.slice(1).map((call) => call.script)).toEqual([
      valid.nftRules,
      "add table inet vpngw_multihop_chain_1\n",
      "delete table inet vpngw_multihop_chain_1\n",
      "add table inet vpngw_multihop_chain_1\nadd chain inet vpngw_multihop_chain_1 forward { type filter hook forward priority 0 ; policy drop ; }\n",
    ]);
    expect(calls.slice(1).map((call) => call.script).join("")).not.toContain("destroy");
    for (const call of calls.slice(1)) await expect(access(call.args.at(-1)!)).rejects.toThrow();
  });
});
