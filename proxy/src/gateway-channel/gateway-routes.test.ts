// 責務: Gateway 設定経路が明示的プロキシの有効要求を停止設定へ強制することを確認する。
import { PassThrough } from "node:stream";
import { ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { createGatewayRequestHandler } from "./gateway-routes.js";

describe("gateway settings route", () => {
  it("明示的プロキシが設定されても起動しない", async () => {
    const applyProxy = vi.fn();
    const handler = createGatewayRequestHandler({
      gatewayController: { applySettings: async () => ({ succeeded: true, applied: true }), getStatus: () => ({}) } as never,
      gatewayGuard: { applySettings: async (_settings: unknown, apply: () => Promise<unknown>) => { await apply(); return true; }, getStatus: () => ({}) } as never,
      dnsRelayController: { applySettings: async () => undefined, getStatus: () => ({ state: "stopped" }) } as never,
      explicitProxyController: { applySettings: applyProxy, getStatus: () => ({ state: "stopped" }) } as never,
      settingsRequestQueue: { run: async (fn: () => Promise<unknown>) => fn() } as never,
      lanAddress: undefined, lanCidr: undefined, dnsRelayPort: 53,
    });
    const req = Object.assign(new PassThrough(), { method: "POST", url: "/net/settings", headers: {} });
    const res = Object.assign(new PassThrough(), { writeHead: vi.fn(), destroyed: false });
    handler(req as never, res as unknown as ServerResponse);
    req.end(JSON.stringify({ killSwitch: true, transparentGatewayEnabled: true, explicitProxyEnabled: true, explicitProxyAllowedCidrs: [] }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(applyProxy).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
  });

  it("有効な出口の提供元（activeProviderId）を受けても、旧方式の出口の状態の取得には回さず、設定の反映を続ける", async () => {
    const applyProxy = vi.fn();
    const applyGateway = vi.fn(async () => ({ succeeded: true, applied: true }));
    const handler = createGatewayRequestHandler({
      // setExitProvider を持たないコントローラ（旧方式は削除済み）。呼ばれれば例外になる。
      gatewayController: { applySettings: applyGateway, getStatus: () => ({}) } as never,
      gatewayGuard: { applySettings: async (_settings: unknown, apply: () => Promise<unknown>) => { await apply(); return true; }, getStatus: () => ({}) } as never,
      dnsRelayController: { applySettings: async () => undefined, getStatus: () => ({ state: "stopped" }) } as never,
      explicitProxyController: { applySettings: applyProxy, getStatus: () => ({ state: "stopped" }) } as never,
      settingsRequestQueue: { run: async (fn: () => Promise<unknown>) => fn() } as never,
      lanAddress: undefined, lanCidr: undefined, dnsRelayPort: 53,
    });
    const req = Object.assign(new PassThrough(), { method: "POST", url: "/net/settings", headers: {} });
    const res = Object.assign(new PassThrough(), { writeHead: vi.fn(), destroyed: false });
    handler(req as never, res as unknown as ServerResponse);
    req.end(JSON.stringify({ killSwitch: true, transparentGatewayEnabled: true, explicitProxyEnabled: false, explicitProxyAllowedCidrs: [], activeProviderId: "provider-a" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(applyGateway).toHaveBeenCalledTimes(1);
    expect(applyProxy).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
  });
});
