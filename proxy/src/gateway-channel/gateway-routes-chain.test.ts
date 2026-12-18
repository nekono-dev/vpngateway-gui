// 責務: PUT /net/chain の HTTP ルートの試験。本番のハンドラを通し、ChainGateway の apply は偽にして、本文の読み取り・JSON の応答・経路の振り分けを確かめる。

import { PassThrough } from "node:stream";
import type { ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { createGatewayRequestHandler } from "./gateway-routes.js";

// setRoute: DNS 中継の経路の設定の偽（既定は何もしない）。currentRoute: ChainGateway の最後の経路の偽。
function handlerWith(
  apply: (value: unknown) => Promise<unknown>,
  options: { setRoute?: (route: unknown) => void; currentRoute?: () => unknown } = {},
) {
  const fallback = vi.fn();
  const handler = createGatewayRequestHandler(
    {
      gatewayController: { applySettings: async () => ({ succeeded: true, applied: true }), getStatus: () => ({}) } as never,
      gatewayGuard: { applySettings: async () => true, getStatus: () => ({}) } as never,
      dnsRelayController: {
        applySettings: async () => undefined,
        getStatus: () => ({ state: "stopped" }),
        setRoute: options.setRoute ?? vi.fn(),
      } as never,
      explicitProxyController: { applySettings: vi.fn(), getStatus: () => ({ state: "stopped" }) } as never,
      settingsRequestQueue: { run: async (fn: () => Promise<unknown>) => fn() } as never,
      lanAddress: undefined,
      lanCidr: undefined,
      dnsRelayPort: 53,
      chainGateway: { apply, currentRoute: options.currentRoute ?? (() => undefined) } as never,
    },
    fallback,
  );
  return { handler, fallback };
}

// 応答を受け取る最小の ServerResponse（書き込みの状態を記録する）。
function responseRecorder() {
  const state: { status?: number; body?: string } = {};
  const res = {
    destroyed: false,
    writeHead: (status: number) => {
      state.status = status;
    },
    end: (body: string) => {
      state.body = body;
    },
  };
  return { res, state };
}

async function put(handler: ReturnType<typeof handlerWith>["handler"], body: string, url = "/net/chain", method = "PUT") {
  const req = Object.assign(new PassThrough(), { method, url, headers: {} });
  const { res, state } = responseRecorder();
  handler(req as never, res as unknown as ServerResponse);
  req.end(body);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  return state;
}

describe("PUT /net/chain のルート", () => {
  it("本文を読んで ChainGateway に渡し、その状態と本文を応答する", async () => {
    const apply = vi.fn(async () => ({ status: 200, body: { stages: [], traffic: "blocked" } }));
    const { handler } = handlerWith(apply);

    const state = await put(handler, JSON.stringify({ stages: [], length: 1, traffic: "blocked" }));

    expect(apply).toHaveBeenCalledWith({ stages: [], length: 1, traffic: "blocked" });
    expect(state.status).toBe(200);
    expect(JSON.parse(state.body!)).toEqual({ stages: [], traffic: "blocked" });
  });

  it("JSON として読めない本文は 400 を返し、apply を呼ばない", async () => {
    const apply = vi.fn();
    const { handler } = handlerWith(apply as never);

    const state = await put(handler, "{not json");

    expect(state.status).toBe(400);
    expect(JSON.parse(state.body!)).toEqual({ error: "invalid_json" });
    expect(apply).not.toHaveBeenCalled();
  });

  it("PUT 以外や別のパスは、ChainGateway を呼ばずに残りのルートへ回す", async () => {
    const apply = vi.fn();
    const { handler, fallback } = handlerWith(apply as never);
    const req = Object.assign(new PassThrough(), { method: "GET", url: "/net/chain", headers: {} });
    const res = { destroyed: false, writeHead: vi.fn(), end: vi.fn() };

    handler(req as never, res as unknown as ServerResponse);

    expect(fallback).toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });
});

describe("PUT /net/chain の後の DNS 中継の経路", () => {
  it("open で成功したら、出口の網のホスト側アドレスを送信元にして DNS 中継を open にする", async () => {
    const setRoute = vi.fn();
    const { handler } = handlerWith(
      async () => ({ status: 200, body: { stages: [], traffic: "open" } }),
      {
        setRoute,
        currentRoute: () => ({ length: 1, traffic: "open", bridgeIface: "vgw-l1", hostSideAddress: "10.212.1.1" }),
      },
    );

    const state = await put(handler, JSON.stringify({ stages: [], length: 1, traffic: "open" }));

    expect(state.status).toBe(200);
    expect(setRoute.mock.calls).toEqual([[{ traffic: "blocked" }], [{ traffic: "open", sourceAddress: "10.212.1.1" }]]);
  });

  it("適用の前に DNS 中継を blocked にし、適用の後に結果の経路へ合わせる（適用中に直前の経路や実回線へ出さない）", async () => {
    const log: string[] = [];
    const setRoute = vi.fn((route: unknown) => {
      log.push(`setRoute:${(route as { traffic: string }).traffic}`);
    });
    const { handler } = handlerWith(
      async () => {
        log.push("apply");
        return { status: 200, body: { stages: [], traffic: "blocked" } };
      },
      { setRoute },
    );

    await put(handler, JSON.stringify({ stages: [], length: 1, traffic: "blocked" }));

    expect(log).toEqual(["setRoute:blocked", "apply", "setRoute:blocked"]);
  });

  it("適用が失敗しても、DNS 中継は適用の前の blocked のまま（直前の経路へ戻さない）", async () => {
    const setRoute = vi.fn();
    const { handler } = handlerWith(
      async () => ({ status: 409, body: { error: "chain_apply_failed", reason: "x", blocked: false } }),
      { setRoute },
    );

    await put(handler, JSON.stringify({ stages: [], length: 1, traffic: "open" }));

    expect(setRoute.mock.calls).toEqual([[{ traffic: "blocked" }], [{ traffic: "blocked" }]]);
  });

  it("blocked で成功したら、DNS 中継を blocked にする", async () => {
    const setRoute = vi.fn();
    const { handler } = handlerWith(async () => ({ status: 200, body: { stages: [], traffic: "blocked" } }), { setRoute });

    await put(handler, JSON.stringify({ stages: [], length: 1, traffic: "blocked" }));

    expect(setRoute).toHaveBeenCalledWith({ traffic: "blocked" });
  });

  it("off で成功したら、DNS 中継を off（設定に従う）にする", async () => {
    const setRoute = vi.fn();
    const { handler } = handlerWith(async () => ({ status: 200, body: { stages: [], traffic: "off" } }), { setRoute });

    await put(handler, JSON.stringify({ stages: [], length: 1, traffic: "off" }));

    expect(setRoute).toHaveBeenCalledWith({ traffic: "off" });
  });

  it("適用に失敗したら（未確認は遮断）、DNS 中継を blocked にする", async () => {
    const setRoute = vi.fn();
    const { handler } = handlerWith(
      async () => ({ status: 409, body: { error: "chain_apply_failed", reason: "x", blocked: true } }),
      { setRoute },
    );

    const state = await put(handler, JSON.stringify({ stages: [], length: 1, traffic: "open" }));

    expect(state.status).toBe(409);
    expect(setRoute).toHaveBeenCalledWith({ traffic: "blocked" });
  });
});
