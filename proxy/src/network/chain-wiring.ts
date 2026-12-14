// 責務: 本番の ChainGateway（PUT /net/chain）を、段のクライアント・印・guard・出口の nft・ip・LAN の設定に結線し、起動時に印があれば DNS 中継を遮断にする。
// 部品の生成は server.ts が行い、ここは本番の既定（createStageClient・runIpCommand）の受け渡しと、起動時の DNS 中継の判断だけを行う。

import { createChainGateway, type ChainGateway, type ChainGatewayDependencies, type ChainGuard } from "./chain-gateway.js";
import { createStageClient, type StageClient } from "./stage-client.js";
import { runIpCommand, type IpRunner } from "./policy-routing.js";
import type { BlockedMarkerStore } from "./blocked-marker.js";
import type { DnsRelayController } from "../dns-relay/dns-relay-controller.js";

export interface ProductionChainParts {
  // LAN 側のインターフェース名とサブネット（CIDR）。どちらかが無いとき（開発環境など）は ChainGateway を作らない。
  lanIface: string | undefined;
  lanSubnet: string | undefined;
  blockedMarker: ChainGatewayDependencies["blockedMarker"];
  guard: ChainGuard;
  hostExit: ChainGatewayDependencies["hostExit"];
  // 省略時は本番の段クライアント（ソケットは CTL_SOCKET_DIR）と ip 実行。試験では差し替える。
  stageClient?: StageClient;
  runIp?: IpRunner;
}

/**
 * 目的: 本番の部品を結線した ChainGateway を作る。LAN の設定が無ければ作らない（PUT /net/chain は残りのルートへ回る）。
 * 入力: parts（本番の部品。試験では偽に差し替える）。
 * 出力: ChainGateway。LAN の設定が無いときは undefined。
 * 失敗時の方針: LAN の設定が不正な場合の例外は createChainGateway がそのまま投げる（起動時に気付けるようにする）。
 */
export function createProductionChainGateway(parts: ProductionChainParts): ChainGateway | undefined {
  if (parts.lanIface === undefined || parts.lanSubnet === undefined) return undefined;
  return createChainGateway({
    stageClient: parts.stageClient ?? createStageClient(),
    blockedMarker: parts.blockedMarker,
    guard: parts.guard,
    hostExit: parts.hostExit,
    runIp: parts.runIp ?? runIpCommand,
    lanIface: parts.lanIface,
    lanSubnet: parts.lanSubnet,
  });
}

/**
 * 目的: 起動時に遮断中の印が残っていれば、DNS 中継を遮断にする（再起動の直後は DNS 中継が off で、問い合わせが上流へ出うるため）。
 * 入力: blockedMarker（印の保存先）、dnsRelay（DNS 中継）。
 * 出力: 遮断中なら true。印が無ければ DNS 中継には触らず false。
 * 失敗時の方針: 印を読めないときは遮断中として扱う（BlockedMarkerStore.isBlocked の方針）。
 * 副作用: 遮断中なら DNS 中継の経路を blocked にする。API が PUT /net/chain を送り直すまで保たれる。
 */
export async function holdDnsRouteIfMarked(
  blockedMarker: Pick<BlockedMarkerStore, "isBlocked">,
  dnsRelay: Pick<DnsRelayController, "setRoute">,
): Promise<boolean> {
  const blocked = await blockedMarker.isBlocked();
  if (blocked) dnsRelay.setRoute({ traffic: "blocked" });
  return blocked;
}
