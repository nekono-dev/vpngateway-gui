// 責務: 段コンテナの状態の取得が、起動中の段（接続そのものができない）だけを上限つきで待つことを確かめる。

import { describe, expect, it, vi } from "vitest";
import { createStageClient, type StageTransport } from "./stage-client.js";

const ref = { provider: "protonvpn", deviceId: "0123456789a" };
const ready = {
  status: 200,
  body: JSON.stringify({ eth0Address: "10.0.0.2", eth1Address: null, tunnelIface: null, defaultRoute: null, rulesPresent: false }),
};
const failure = (code: string) => Object.assign(new Error(code), { code });

describe("readStatus", () => {
  it.each(["ENOENT", "ECONNREFUSED"])("起動中（%s）の段は、受け口が開くまで待って読む", async (code) => {
    const transport = vi.fn<StageTransport>().mockRejectedValueOnce(failure(code)).mockResolvedValue(ready);
    const read = await createStageClient({ transport }).readStatus(ref);
    expect(read.ok).toBe(true);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("上限まで待っても受け口が開かなければ失敗にする", async () => {
    const transport = vi.fn<StageTransport>().mockRejectedValue(failure("ENOENT"));
    expect(await createStageClient({ transport, startupWaitMs: 300 }).readStatus(ref)).toEqual({ ok: false });
    expect(transport.mock.calls.length).toBeGreaterThan(1);
  });

  it("起動中以外の失敗は待たずに失敗にする", async () => {
    const transport = vi.fn<StageTransport>().mockRejectedValue(new Error("stage request timed out"));
    expect(await createStageClient({ transport }).readStatus(ref)).toEqual({ ok: false });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("待っている間に要求の予算が尽きたら、予算の例外をそのまま伝える", async () => {
    const transport = vi.fn<StageTransport>().mockRejectedValue(failure("ENOENT"));
    const ms = vi.fn().mockReturnValueOnce(100).mockImplementation(() => { throw new Error("budget"); });
    await expect(createStageClient({ transport }).readStatus(ref, { ms })).rejects.toThrow("budget");
  });
});
