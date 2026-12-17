// 責務: proxy-client.tsのランタイムスキーマ検証（プロキシからのレスポンス形状チェック）とパス・origin選択の単体テスト。
// undiciのAgentはコンストラクタ内で(実TCP接続を伴わない)独自実装に差し替え、証明書読み込みもモックする。

import { describe, expect, it, vi } from "vitest";

const { requestMock, agentConnectOptions } = vi.hoisted(() => ({ requestMock: vi.fn(), agentConnectOptions: [] as unknown[] }));

vi.mock("undici", () => ({
  Agent: class {
    request = requestMock;
    constructor(options: { connect: unknown }) {
      agentConnectOptions.push(options.connect);
    }
  },
}));

vi.mock("./gateway-tls-options.js", () => ({
  loadGatewayTransportOptions: () => ({ origin: "http://gateway", socketPath: "/tmp/gateway.sock", connect: { socketPath: "/tmp/gateway.sock" } }),
}));

const { ProxyUnavailableError, ProxyTimeoutError, GatewayProtectionMismatchError } = await import("../errors.js");
const { executeVendorCommand, applyStageRules, notifySettings, fetchProxyStatus, checkRunnerHealth, requestConnectionCheck, readStageCacheFile } =
  await import("./proxy-client.js");

function jsonResponse(body: unknown, statusCode = 200) {
  return { statusCode, body: { json: async () => body, text: async () => JSON.stringify(body) } };
}

describe("executeVendorCommand", () => {
  it("段規則を指定 slot の stage-rules endpoint に転送する", async () => {
    requestMock.mockResolvedValue(jsonResponse({ ok: true }));
    await applyStageRules("provider-a", "slot-2", { teardownCommands: [], nftRules: "add table inet vpngw_multihop_x_1", ipCommands: [] });
    expect(requestMock).toHaveBeenLastCalledWith(expect.objectContaining({ path: "/runners/provider-a/slot-2/stage-rules", method: "POST" }));
  });
  it("プロキシが期待通りの形状で応答した場合はそのまま返す", async () => {
    requestMock.mockResolvedValue(jsonResponse({ exitCode: 0, stdout: "connected", stderr: "" }));

    const result = await executeVendorCommand("adguardvpn", {
      vendor: "adguardvpn",
      binary: "/usr/local/bin/adguardvpn-cli",
      resolvedArgv: ["status"],
      timeoutMs: 8000,
    });

    expect(result).toEqual({ exitCode: 0, stdout: "connected", stderr: "" });
    expect(requestMock).toHaveBeenLastCalledWith(expect.objectContaining({
      origin: "http://gateway",
      headersTimeout: 10000,
      bodyTimeout: 10000,
    }));
    expect(requestMock.mock.lastCall?.[0]).not.toHaveProperty("signal");
    expect(agentConnectOptions).toContainEqual({ socketPath: "/tmp/gateway.sock" });
  });

  it("プロキシが期待と異なる形状で応答した場合は例外を投げる", async () => {
    requestMock.mockResolvedValue(jsonResponse({ exitCode: "0", stdout: "connected" }));

    await expect(
      executeVendorCommand("adguardvpn", {
        vendor: "adguardvpn",
        binary: "/usr/local/bin/adguardvpn-cli",
        resolvedArgv: ["status"],
        timeoutMs: 8000,
      }),
    ).rejects.toThrow(/unexpected response shape from proxy/);
  });
});

describe("executeVendorCommand（プロキシの状態コード）", () => {
  const input = { vendor: "protonvpn", binary: "/usr/bin/protonvpn", resolvedArgv: ["status"], timeoutMs: 15000 };

  it("ランナーに届かず 502（runner_unavailable）が返れば、ProxyUnavailableError（API は 502）", async () => {
    requestMock.mockResolvedValue(jsonResponse({ error: "runner_unavailable" }, 502));
    await expect(executeVendorCommand("protonvpn", input)).rejects.toBeInstanceOf(ProxyUnavailableError);
  });

  it("プロキシの応答が 504 なら、ProxyTimeoutError（API は 504）", async () => {
    requestMock.mockResolvedValue(jsonResponse({ error: "timeout" }, 504));
    await expect(executeVendorCommand("protonvpn", input)).rejects.toBeInstanceOf(ProxyTimeoutError);
  });

  it("その他の状態コードは、形状の検証に進まず例外にする", async () => {
    requestMock.mockResolvedValue(jsonResponse({ exitCode: 0, stdout: "", stderr: "" }, 500));
    await expect(executeVendorCommand("protonvpn", input)).rejects.toThrow("unexpected status from proxy: 500");
  });
});

describe("notifySettings", () => {
  it("プロキシが期待通りの形状で応答した場合はそのまま返す", async () => {
    requestMock.mockResolvedValue(jsonResponse({ applied: true }));

    const result = await notifySettings({ killSwitch: true, transparentGatewayEnabled: true });

    expect(result).toEqual({ applied: true });
    expect(requestMock).toHaveBeenLastCalledWith(expect.objectContaining({
      path: "/net/settings",
      headersTimeout: 5000,
      bodyTimeout: 5000,
      signal: expect.any(AbortSignal),
    }));
  });

  it("成功応答の succeeded と effective applied を別々に返す", async () => {
    requestMock.mockResolvedValue(jsonResponse({ succeeded: true, applied: false }));

    await expect(notifySettings({ killSwitch: true, transparentGatewayEnabled: false }))
      .resolves.toEqual({ succeeded: true, applied: false });
  });

  it("総期限でbackoff中の要求が中断された場合はProxyTimeoutErrorに分類する", async () => {
    requestMock.mockImplementation(({ signal }: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));

    await expect(notifySettings({ killSwitch: true, transparentGatewayEnabled: true }))
      .rejects.toBeInstanceOf(ProxyTimeoutError);
  }, 6000);

  it("旧proxyの succeeded 欠落応答もHTTP 200なら成功として扱う", async () => {
    requestMock.mockResolvedValue(jsonResponse({ applied: false }));

    await expect(notifySettings({ killSwitch: true, transparentGatewayEnabled: false }))
      .resolves.toEqual({ applied: false });
  });

  it("proxyのHTTP 503は適用失敗として通知をrejectする", async () => {
    requestMock.mockResolvedValue(jsonResponse({ error: "guard_apply_failed" }, 503));

    await expect(notifySettings({ killSwitch: false, transparentGatewayEnabled: true }))
      .rejects.toThrow(/unexpected status from proxy: 503/);
  });

  it("プロキシが期待と異なる形状で応答した場合は例外を投げる", async () => {
    requestMock.mockResolvedValue(jsonResponse({ applied: "yes" }));

    await expect(notifySettings({ killSwitch: true, transparentGatewayEnabled: true })).rejects.toThrow(
      /unexpected response shape from proxy/,
    );
  });
});

describe("fetchProxyStatus", () => {
  it("プロキシが期待通りの形状で応答した場合はそのまま返し、GET /net/statusを呼ぶ", async () => {
    const status = {
      transparentGateway: { state: "active", vpnInterface: "tun0", killSwitchBlocking: false },
      explicitProxy: { state: "active", socksPort: 1080, httpPort: 3128, restartCount: 0 },
      gatewayGuard: { state: "LEASE", healthy: true, leaseValid: true, lastUpdatedAt: "2026-11-18T00:00:00.000Z" },
    };
    requestMock.mockResolvedValue(jsonResponse(status));

    const result = await fetchProxyStatus();

    expect(result).toEqual(status);
    expect(requestMock).toHaveBeenLastCalledWith(expect.objectContaining({ path: "/net/status", method: "GET" }));
  });

  it("vpnInterface省略（未接続）でも受理する", async () => {
    const status = {
      transparentGateway: { state: "stopped", killSwitchBlocking: false },
      explicitProxy: { state: "stopped", restartCount: 0 },
      gatewayGuard: { state: "OFF", healthy: true, leaseValid: false, lastUpdatedAt: "2026-11-18T00:00:00.000Z" },
    };
    requestMock.mockResolvedValue(jsonResponse(status));
    await expect(fetchProxyStatus()).resolves.toEqual(status);
  });

  it("明示的プロキシのcrashLoop状態も受理する", async () => {
    const status = {
      transparentGateway: { state: "stopped", killSwitchBlocking: false },
      explicitProxy: { state: "crashLoop", restartCount: 5 },
      gatewayGuard: { state: "UNKNOWN", healthy: false, leaseValid: false, lastUpdatedAt: null },
    };
    requestMock.mockResolvedValue(jsonResponse(status));
    await expect(fetchProxyStatus()).resolves.toEqual(status);
  });

  it("explicitProxyを含まない応答（旧バージョンのproxy）は形状不一致として例外を投げる", async () => {
    requestMock.mockResolvedValue(
      jsonResponse({ transparentGateway: { state: "stopped", killSwitchBlocking: false } }),
    );
    await expect(fetchProxyStatus()).rejects.toThrow(/unexpected response shape from proxy/);
  });

  it("プロキシが期待と異なる形状で応答した場合は例外を投げる", async () => {
    requestMock.mockResolvedValue(jsonResponse({ transparentGateway: { state: "weird" } }));
    await expect(fetchProxyStatus()).rejects.toThrow(/unexpected response shape from proxy/);
  });

  it("未接続（ENOENT相当）はProxyUnavailableError、タイムアウトはProxyTimeoutErrorへ変換する", async () => {
    requestMock.mockRejectedValue(Object.assign(new Error("x"), { code: "ECONNREFUSED" }));
    await expect(fetchProxyStatus()).rejects.toThrow(/failed to connect/);
    requestMock.mockRejectedValue(Object.assign(new Error("x"), { code: "UND_ERR_HEADERS_TIMEOUT" }));
    await expect(fetchProxyStatus()).rejects.toThrow(/did not respond/);
  });

  it("サーバ証明書の検証失敗・クライアント証明書の拒否による切断も、到達不能（ProxyUnavailableError）として扱う", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const [code, category] of [
      ["SELF_SIGNED_CERT_IN_CHAIN", "certificate_authority_invalid"],
      ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "certificate_authority_invalid"],
      ["CERT_HAS_EXPIRED", "certificate_expired"],
      ["ERR_TLS_CERT_ALTNAME_INVALID", "certificate_name_mismatch"],
      ["ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED", "client_certificate_rejected"],
    ]) {
      requestMock.mockRejectedValue(Object.assign(new Error("sensitive certificate path must not be logged"), { code }));
      await expect(fetchProxyStatus(), code).rejects.toThrow(/failed to connect/);
      expect(warning).toHaveBeenLastCalledWith(JSON.stringify({
        level: "warn",
        event: "gateway_tls_validation_failed",
        code,
        category,
      }));
    }
    expect(warning.mock.calls.flat().join(" ")).not.toContain("sensitive certificate path");
    warning.mockRestore();
  });

  it("TLS と平文の保護方式不一致を専用エラーへ分類する", async () => {
    for (const [code, message] of [
      ["ERR_SSL_WRONG_VERSION_NUMBER", "wrong version number"],
      ["HPE_INVALID_CONSTANT", "Expected HTTP/"],
    ]) {
      requestMock.mockRejectedValue(Object.assign(new Error(message), { code }));
      await expect(fetchProxyStatus(), code).rejects.toBeInstanceOf(GatewayProtectionMismatchError);
    }
  });
});

describe("宛先のパス（Phase 25: ゲートウェイ1台のmTLS TCPを共有し、パスでランナーを識別する）", () => {
  it("ランナー宛は/runners/<ベンダーID>/exec、ネットワークコンテナ宛は/net/settings等、いずれも同じAgent（1つの接続プール）を使う", async () => {
    requestMock.mockResolvedValue(jsonResponse({ exitCode: 0, stdout: "", stderr: "" }));
    await executeVendorCommand("protonvpn", { vendor: "protonvpn", binary: "/usr/bin/protonvpn", resolvedArgv: ["status"], timeoutMs: 1000 });
    await executeVendorCommand("adguardvpn", { vendor: "adguardvpn", binary: "/x", resolvedArgv: ["status"], timeoutMs: 1000 });
    expect(requestMock).toHaveBeenCalledWith(expect.objectContaining({ path: "/runners/protonvpn/exec" }));
    expect(requestMock).toHaveBeenCalledWith(expect.objectContaining({ path: "/runners/adguardvpn/exec" }));
    // Agentは初回使用時に1つだけ生成される（ベンダーごとの個別プールを持たない）。
    expect(agentConnectOptions).toHaveLength(1);
  });

  it("runnerSlot が指定された場合だけ段ランナーのパスを使う", async () => {
    requestMock.mockResolvedValue(jsonResponse({ exitCode: 0, stdout: "", stderr: "" }));
    await executeVendorCommand("provider-a", { vendor: "provider-a", binary: "/x", resolvedArgv: ["status"], timeoutMs: 1000 }, "slot-2");
    expect(requestMock).toHaveBeenLastCalledWith(expect.objectContaining({ path: "/runners/provider-a/slot-2/exec" }));
  });
});

describe("checkRunnerHealth", () => {
  it("200で応答すれば利用可能（/runners/<ベンダーID>/healthを呼ぶ）", async () => {
    requestMock.mockResolvedValue({ statusCode: 200, body: { dump: async () => undefined } });
    expect(await checkRunnerHealth("protonvpn")).toBe(true);
    expect(requestMock).toHaveBeenLastCalledWith(expect.objectContaining({ path: "/runners/protonvpn/health" }));
  });

  it("段（デバイス）を指定すると、段ランナーの /runners/<ベンダーID>/<段>/health を呼ぶ", async () => {
    requestMock.mockResolvedValue({ statusCode: 200, body: { dump: async () => undefined } });
    expect(await checkRunnerHealth("protonvpn", "slot-2")).toBe(true);
    expect(requestMock).toHaveBeenLastCalledWith(expect.objectContaining({ path: "/runners/protonvpn/slot-2/health" }));
  });

  it("接続失敗・タイムアウト・200以外は利用不可（例外にしない）", async () => {
    requestMock.mockRejectedValue(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
    expect(await checkRunnerHealth("protonvpn")).toBe(false);
    requestMock.mockResolvedValue({ statusCode: 500, body: { dump: async () => undefined } });
    expect(await checkRunnerHealth("protonvpn")).toBe(false);
  });
});

describe("requestConnectionCheck", () => {
  it("checked=trueで応答すればtrue", async () => {
    requestMock.mockResolvedValue(jsonResponse({ checked: true }));
    expect(await requestConnectionCheck()).toBe(true);
    expect(requestMock).toHaveBeenLastCalledWith(expect.objectContaining({ path: "/net/connection-checks", method: "POST" }));
  });

  it("失敗しても例外にせずfalse（ルールの反映は接続監視ループが追従する）", async () => {
    requestMock.mockRejectedValue(new Error("down"));
    expect(await requestConnectionCheck()).toBe(false);
    requestMock.mockResolvedValue(jsonResponse({ checked: false }));
    expect(await requestConnectionCheck()).toBe(false);
  });
});

describe("readStageCacheFile（段コンテナの一覧キャッシュ）", () => {
  it("段の番号の stage/cache-file へ宣言されたパスを送り、中身を文字列で返す", async () => {
    requestMock.mockResolvedValue({ statusCode: 200, body: { text: async () => "{\"Servers\":[]}" } });
    expect(await readStageCacheFile("provider-a", "slot-2", "VPN/serverlist.json")).toBe("{\"Servers\":[]}");
    expect(requestMock).toHaveBeenLastCalledWith(expect.objectContaining({
      path: "/runners/provider-a/slot-2/stage/cache-file",
      method: "POST",
      body: JSON.stringify({ path: "VPN/serverlist.json" }),
    }));
  });

  it("プロキシが 404（置き場の宣言なし・読めない）を返したら例外にする", async () => {
    requestMock.mockResolvedValue({ statusCode: 404, body: { text: async () => "{\"error\":\"not_found\"}" } });
    await expect(readStageCacheFile("provider-a", "slot-2", "VPN/serverlist.json")).rejects.toThrow(/404/);
  });
});
