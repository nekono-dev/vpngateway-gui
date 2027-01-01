// 責務: Gateway 制御要求の本番HTTPルートを依存注入可能なhandlerとして構成する。

import type { IncomingMessage, ServerResponse, RequestListener } from "node:http";
import { logAuditEvent as defaultAuditLogger } from "../lib/audit-event.js";
import { readRequestBody, sendJson } from "../lib/http-json.js";
import type { DnsRelayController } from "../dns-relay/dns-relay-controller.js";
import type { ExplicitProxyController } from "../explicit-proxy/explicit-proxy-controller.js";
import type { GatewayController } from "../network/gateway-controller.js";
import type { GatewayGuard } from "../network/gateway-guard.js";
import type { ChainApplyResult, ChainGateway } from "../network/chain-gateway.js";
import { isUplinkReachable } from "../network/uplink-probe.js";
import type { DnsRoute } from "../dns-relay/relay.js";
import { parseSettingsRequest, toDnsRelaySettings, toGatewayDnsSettings } from "../settings-request.js";
import type { SettingsRequestQueue } from "../settings-request-queue.js";

export interface GatewayRequestHandlerDependencies {
  gatewayController: Pick<GatewayController, "applySettings" | "getStatus">;
  gatewayGuard: Pick<GatewayGuard, "applySettings" | "getStatus">;
  dnsRelayController: Pick<DnsRelayController, "applySettings" | "getStatus" | "setRoute">;
  explicitProxyController: Pick<ExplicitProxyController, "applySettings" | "getStatus">;
  settingsRequestQueue: Pick<SettingsRequestQueue, "run">;
  lanAddress: string | undefined;
  lanCidr: string | undefined;
  dnsRelayPort: number;
  logAuditEvent?: (event: Record<string, unknown>) => void;
  // 経路の内容に実物を合わせる（PUT /net/chain）。省略時はこのルートを持たない（残りのルートへ回す）。
  chainGateway?: Pick<ChainGateway, "apply" | "currentRoute">;
  // 出口の網のアドレスからの通信が実回線へ出ないようにする規則を置く。置けなければ false（DNS 中継は遮断のままにする）。
  ensureExitSourceGuard?: () => Promise<boolean>;
}

type FallbackHandler = (req: IncomingMessage, res: ServerResponse) => void;

// PUT /net/chain の結果から、DNS 中継の経路を決める。適用に成功したら、その通信の扱いに合わせる（open は出口の網のホスト側アドレスを送信元にする）。
// 失敗したら、経路は未確認なので遮断にする（fail-closed）。
function dnsRouteAfterChain(result: ChainApplyResult, chainGateway: Pick<ChainGateway, "currentRoute">): DnsRoute {
  if (result.status !== 200) return { traffic: "blocked" };
  if (result.body.traffic === "open") return { traffic: "open", sourceAddress: chainGateway.currentRoute()?.hostSideAddress };
  return { traffic: result.body.traffic };
}

/** 設定・status の本番ルートと残りの既存ルートを束ねたHTTP handlerを生成する。 */
export function createGatewayRequestHandler(
  dependencies: GatewayRequestHandlerDependencies,
  fallback: FallbackHandler = (_req, res) => {
    sendJson(res, 404, { error: "not_found" });
  },
): RequestListener {
  const audit = dependencies.logAuditEvent ?? defaultAuditLogger;

  async function handleSettings(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readRequestBody(req));
    } catch {
      if (res.destroyed) return;
      sendJson(res, 400, { error: "invalid_json" });
      return;
    }

    const body = parseSettingsRequest(parsed);
    if (body === undefined) {
      sendJson(res, 400, { error: "invalid_request_shape" });
      return;
    }

    await dependencies.dnsRelayController.applySettings(toDnsRelaySettings(body));
    const relayActive = dependencies.dnsRelayController.getStatus().state === "active";
    let outcome: Awaited<ReturnType<GatewayController["applySettings"]>> | undefined;
    const guardApplied = await dependencies.gatewayGuard.applySettings({
      killSwitch: body.killSwitch,
      transparentGatewayEnabled: body.transparentGatewayEnabled,
    }, async () => {
      outcome = await dependencies.gatewayController.applySettings({
        killSwitch: body.killSwitch,
        transparentGatewayEnabled: body.transparentGatewayEnabled,
        dns: toGatewayDnsSettings(body, dependencies.lanAddress, dependencies.dnsRelayPort, relayActive),
      });
      return outcome.succeeded;
    });
    if (!guardApplied || outcome === undefined) {
      sendJson(res, 503, { error: "guard_apply_failed" });
      return;
    }

    dependencies.explicitProxyController.applySettings({
      enabled: false,
      allowedCidrs: body.explicitProxyAllowedCidrs,
      nameServer: relayActive
        ? (dependencies.dnsRelayPort === 53 ? "127.0.0.1" : `127.0.0.1:${dependencies.dnsRelayPort}`)
        : undefined,
    });
    if (outcome.reconciled) {
      audit({
        event: "settings_applied",
        killSwitch: body.killSwitch,
        transparentGatewayEnabled: body.transparentGatewayEnabled,
        dnsRelayEnabled: body.dnsRelayEnabled,
        vpnIface: outcome.vpnIface,
        applied: outcome.applied,
      });
    }
    sendJson(res, 200, { succeeded: outcome.succeeded, applied: outcome.applied });
  }

  // 経路の内容を実物へ合わせる。本文の検査と処理は ChainGateway が行い、ここは読み取りと応答だけを担う。
  // 経路を変え始める前に DNS 中継を遮断にし、適用の結果に合わせて経路を戻してから応答する（応答を受け取った時点で経路が決まっているように）。
  async function handleChain(
    req: IncomingMessage,
    res: ServerResponse,
    chainGateway: Pick<ChainGateway, "apply" | "currentRoute">,
  ): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readRequestBody(req));
    } catch {
      if (res.destroyed) return;
      sendJson(res, 400, { error: "invalid_json" });
      return;
    }
    const guarded = (await dependencies.ensureExitSourceGuard?.()) ?? true;
    if (!guarded) audit({ event: "exit_source_guard_failed" });
    // 経路を変えている間は DNS 中継を遮断にする（直前の経路や実回線へ問い合わせが出ないように）。
    // 変更のない適用（API が 10 秒ごとに送り直す）では止めない（名前解決が、そのたびに一瞬失敗するため）。
    const result: ChainApplyResult = await chainGateway.apply(parsed, () => dependencies.dnsRelayController.setRoute({ traffic: "blocked" }));
    const route = dnsRouteAfterChain(result, chainGateway);
    dependencies.dnsRelayController.setRoute(route.traffic === "open" && !guarded ? { traffic: "blocked" } : route);
    sendJson(res, result.status, result.body);
  }

  return (req, res) => {
    if (req.method === "PUT" && req.url === "/net/chain" && dependencies.chainGateway !== undefined) {
      const chainGateway = dependencies.chainGateway;
      handleChain(req, res, chainGateway).catch(() => sendJson(res, 500, { error: "internal_error" }));
      return;
    }
    if (req.method === "GET" && req.url === "/net/status") {
      sendJson(res, 200, {
        transparentGateway: dependencies.gatewayController.getStatus(),
        gatewayGuard: dependencies.gatewayGuard.getStatus(),
        explicitProxy: dependencies.explicitProxyController.getStatus(),
        dnsRelay: dependencies.dnsRelayController.getStatus(),
        lanCidr: dependencies.lanCidr,
      });
      return;
    }
    if (req.method === "GET" && req.url === "/net/uplink") {
      void isUplinkReachable().then((up) => sendJson(res, 200, { up }));
      return;
    }
    if (req.method === "POST" && req.url === "/net/settings") {
      dependencies.settingsRequestQueue.run(() => handleSettings(req, res)).catch((error: unknown) => {
        audit({ event: "settings_error", message: error instanceof Error ? error.message : String(error) });
        sendJson(res, 500, { error: "internal_error" });
      });
      return;
    }
    fallback(req, res);
  };
}
