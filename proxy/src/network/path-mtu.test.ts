import { describe, expect, it, vi } from "vitest";
import { findPathMtu, measureAndApplyExitMtu } from "./path-mtu.js";

describe("findPathMtu", () => {
  it("通った最大値と通らない最小値の間を探索する", async () => {
    const probes: number[] = [];
    const result = await findPathMtu(async (size) => {
      probes.push(size);
      return size <= 1200;
    }, { min: 0, max: 1472 });
    expect(result).toEqual({ payloadMax: 1200, firstFailingPayload: 1201 });
    expect(probes).toContain(1200);
    expect(probes).toContain(1201);
  });

  it("探索できないときは MTU 適用コマンドを実行しない", async () => {
    const run = vi.fn(async (args: string[]) => ({ exitCode: args.includes("ping") ? 1 : 0, stdout: "", stderr: "" }));
    await expect(measureAndApplyExitMtu("exit-1", "tun0", "203.0.113.1", run)).resolves.toEqual({ ok: false, error: "unreachable" });
    expect(run).toHaveBeenCalled();
    expect(run.mock.calls.some(([args]) => args.includes("set"))).toBe(false);
  });

  it("測定値から tunnel MTU を算出し、測定失敗なら既存値を維持する", async () => {
    const successfulRun = vi.fn(async (args: string[]) => ({ exitCode: args.includes("ping") ? (Number(args[args.indexOf("-s") + 1]) <= 1200 ? 0 : 1) : 0, stdout: "", stderr: "" }));
    const measured = await measureAndApplyExitMtu("exit-1", "tun0", "203.0.113.1", successfulRun);
    expect(measured).toEqual({ ok: true, value: { payloadMax: 1200, tunnelMtu: 1228 } });
    expect(successfulRun).toHaveBeenCalledWith(["exec", "exit-1", "ip", "link", "set", "dev", "tun0", "mtu", "1228"]);
  });
});
