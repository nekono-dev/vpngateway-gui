// 責務: proxy-client.ts の applyChain（PUT /net/chain）の送信内容と応答の分類を、undici をモックして確かめる。

import { describe, expect, it, vi } from "vitest";

const { requestMock } = vi.hoisted(() => ({ requestMock: vi.fn() }));

vi.mock("undici", () => ({
  Agent: class {
    request = requestMock;
  },
}));

vi.mock("./gateway-tls-options.js", () => ({
  loadGatewayTransportOptions: () => ({ origin: "http://gateway", socketPath: "/tmp/gateway.sock", connect: { socketPath: "/tmp/gateway.sock" } }),
}));

const { applyChain } = await import("./proxy-client.js");

function jsonResponse(body: unknown, statusCode = 200) {
  return { statusCode, body: { json: async () => body, text: async () => JSON.stringify(body) } };
}

describe("applyChain", () => {
  it("PUT /net/chain に段の一覧・段数・通信の扱いを送り、成功なら通信の最大サイズを返す", async () => {
    requestMock.mockResolvedValue(jsonResponse({ stages: [{ deviceId: "aaaaaaaaaa1", tunnelInterface: "wg0" }], traffic: "open", mtu: 1400 }));

    const result = await applyChain({ stages: [{ deviceId: "aaaaaaaaaa1", provider: "vendora" }], length: 1, traffic: "open" });

    const sent = requestMock.mock.lastCall?.[0];
    expect(sent).toEqual(expect.objectContaining({ path: "/net/chain", method: "PUT" }));
    expect(JSON.parse(sent.body)).toEqual({ stages: [{ deviceId: "aaaaaaaaaa1", provider: "vendora" }], length: 1, traffic: "open" });
    expect(result).toEqual({ ok: true, mtu: 1400 });
  });

  it("409 の応答は、遮断を確認できたかの値つきの失敗として返す", async () => {
    requestMock.mockResolvedValue(jsonResponse({ error: "chain_apply_failed", reason: "nft", blocked: true }, 409));

    const result = await applyChain({ stages: [], length: 1, traffic: "off" });

    // 失敗の理由（proxy の reason）は、監査ログに残すために値として返す
    expect(result).toEqual({ ok: false, blocked: true, reason: "nft" });
  });

  it("応答の形が合わなければ例外にする", async () => {
    requestMock.mockResolvedValue(jsonResponse({ unexpected: true }));

    await expect(applyChain({ stages: [], length: 1, traffic: "off" })).rejects.toThrow();
  });
});
