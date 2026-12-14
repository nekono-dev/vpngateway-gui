// 責務: 設定の動作検証の実行環境（runtime.ts）の組み立ての単体テスト。経路の参照が ChainGateway の最後に適用した経路を返すことを確かめる。

import { describe, expect, it } from "vitest";
import type { ChainRouteSnapshot } from "../network/chain-gateway.js";
import type { DnsRelayController } from "../dns-relay/dns-relay-controller.js";
import type { ExplicitProxyController } from "../explicit-proxy/explicit-proxy-controller.js";
import type { GatewayController } from "../network/gateway-controller.js";
import { createVerificationRuntime } from "./runtime.js";

const base = {
  gatewayController: {} as GatewayController,
  dnsRelayController: {} as DnsRelayController,
  explicitProxyController: {} as ExplicitProxyController,
  dnsRelayPort: 53,
  dnsRelayListenAddresses: ["127.0.0.1"],
  lanAddress: undefined,
};

describe("createVerificationRuntime の chainRoute", () => {
  it("ChainGateway の最後に適用した経路を返し、ChainGateway が無ければ undefined（未確認）を返す", () => {
    const route: ChainRouteSnapshot = { length: 1, traffic: "open", bridgeIface: "vgw-out", hostSideAddress: "10.212.0.1" };
    expect(createVerificationRuntime({ ...base, chainGateway: { currentRoute: () => route } }).chainRoute()).toEqual(route);
    expect(createVerificationRuntime(base).chainRoute()).toBeUndefined();
  });
});
