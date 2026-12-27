// 責務: DNS中継リゾルバの問い合わせ処理。①問い合わせ名を迂回リストと照合 → ②上流へ転送 →
// ③一致していれば応答のIPv4アドレスを迂回のsetへ登録 → ④応答を返す。上流の障害時は設定に従い
// フェイルクローズ（SERVFAIL）またはフォールバック。経路の扱い（setRoute）で、問い合わせの送信元を決め、遮断では問い合わせない。

import { buildNxdomain, buildPtrQuery, buildServfail, parseAnswer, parseQuery } from "./dns-message.js";
import { createDomainMatcher, type DomainMatcher } from "./domain-matcher.js";
import { ClientIdResolver } from "./client-id.js";
import { UPSTREAM_TIMEOUT_MS, forwardDoh, forwardPlain } from "./upstream.js";

// 平文DNSの宛先ポート。
const PLAIN_DNS_PORT = 53;

// 経路の扱い。off は設定に従う（今の動き）、open は送信元（出口の網のホスト側アドレス）を指定して上流へ問い合わせ、
// blocked は上流へ問い合わせず失敗を返す。
export type DnsRouteTraffic = "open" | "blocked" | "off";
export interface DnsRoute {
  traffic: DnsRouteTraffic;
  // open のときの送信元（出口の網のホスト側アドレス）。読めていなければ未指定にする（その場合は問い合わせない）。
  sourceAddress?: string;
}

export interface DnsRelayConfig {
  excludedDomains: readonly string[];
  upstreamUrl: string;
  upstreamCaPem: string;
  failureMode: "failClosed" | "fallback";
  fallbackServers: readonly string[];
  // クライアントの名前（DHCPサーバ・ルータが配る名前）を逆引きで得るDNSサーバ。空なら逆引きせず、IPベースのClientIDにする。
  clientNameServers: readonly string[];
}

export interface BypassAddress {
  address: string;
  ttl: number;
}

export interface RelayDependencies {
  // 省略時は、クライアント名の取得先（config.clientNameServers）への逆引きでClientIDを作る（テスト用に差し替え可能）。
  clientIds?: ClientIdResolver;
  // 迂回対象のIPv4アドレスの登録先。nftのsetへの反映が終わってから解決する（応答を返す前に待つ。応答を受け取った
  // クライアントが直ちに接続しても、最初のパケットから迂回されるようにするため）。
  registerBypass: (addresses: readonly BypassAddress[]) => Promise<void> | void;
  // 上流の疎通状態が変わったときの通知（監査ログ用）。
  onUpstreamStateChange: (state: "ok" | "failing", detail?: string) => void;
  onFallback: () => void;
  // 設定の動作検証用の名前の問い合わせを横取りする。trueを返した問い合わせは、上流へ転送せずNXDOMAINで応答する
  // （登録済みの使い捨て名の受信を記録するため）。
  interceptQuery?: (name: string, clientIp: string) => Promise<boolean> | boolean;
  // テスト用フック（既定は実際の転送）。
  doh?: typeof forwardDoh;
  plain?: typeof forwardPlain;
}

export type UpstreamState = "unknown" | "ok" | "failing";

const EMPTY_CONFIG: DnsRelayConfig = {
  excludedDomains: [],
  upstreamUrl: "",
  upstreamCaPem: "",
  failureMode: "failClosed",
  fallbackServers: [],
  clientNameServers: [],
};
// クライアント名の逆引きの1サーバあたりの待ち時間。クライアントの最初の問い合わせを遅らせすぎないよう短くする。
const NAME_LOOKUP_TIMEOUT_MS = 800;

export class DnsRelay {
  private config: DnsRelayConfig = EMPTY_CONFIG;
  private matcher: DomainMatcher = () => false;
  private upstreamState: UpstreamState = "unknown";
  private route: DnsRoute = { traffic: "off" };
  private readonly clientIds: ClientIdResolver;

  constructor(private readonly deps: RelayDependencies) {
    this.clientIds = deps.clientIds ?? new ClientIdResolver(["127.0.0.1"], (clientIp) => this.lookupClientName(clientIp));
  }

  updateConfig(config: DnsRelayConfig): void {
    if (config.clientNameServers.join(",") !== this.config.clientNameServers.join(",")) this.clientIds.clear();
    this.config = config;
    this.matcher = createDomainMatcher(config.excludedDomains);
  }

  /**
   * 目的: 経路の扱いを更新する。次の送信から有効になる（処理中の問い合わせも、
   *      代替サーバへの出し直しなど、これから送る分は新しい扱いに従う。送信済みの分の再送は exit-source-guard.ts の規則が止める）。
   * 入力: route(経路の扱いと、open のときの送信元アドレス)。
   * 既定は { traffic: "off" }（設定に従う。今の動き）。
   */
  setRoute(route: DnsRoute): void {
    this.route = route;
  }

  // 今、上流へ問い合わせてよいか。「通す」で送信元が読めていなければ遮断と同じく問い合わせない（フェイルクローズ）。
  private isBlocked(): boolean {
    return this.route.traffic === "blocked" || (this.route.traffic === "open" && this.route.sourceAddress === undefined);
  }

  // 今の経路から問い合わせの送信元を決める（undefined は送信元を指定しない）。遮断なら例外。送信の直前に毎回呼ぶ。
  private readonly outboundSource = (): string | undefined => {
    if (this.isBlocked()) throw new Error("dns route blocked");
    return this.route.traffic === "open" ? this.route.sourceAddress : undefined;
  };

  /**
   * 目的: クライアントのIPから、DHCPサーバ・ルータが配る名前（例: `Macmini.lan.`）を逆引き（PTR）で得る。
   * 入力: clientIp(クライアントのIPv4アドレス)。
   * 出力: 名前。取得先が未設定・名前が無い・失敗のときはundefined。
   */
  private async lookupClientName(clientIp: string): Promise<string | undefined> {
    const servers = this.config.clientNameServers;
    if (servers.length === 0) return undefined;
    if (this.isBlocked()) return undefined;
    const query = buildPtrQuery(clientIp, Math.floor(Math.random() * 0x10000));
    if (query === undefined) return undefined;
    const plain = this.deps.plain ?? forwardPlain;
    const response = await plain(servers, query, NAME_LOOKUP_TIMEOUT_MS, PLAIN_DNS_PORT, this.outboundSource);
    const answer = parseAnswer(response);
    return answer !== undefined && answer.rcode === 0 ? answer.ptrNames[0] : undefined;
  }

  getUpstreamState(): UpstreamState {
    return this.upstreamState;
  }

  /**
   * 目的: 1件の問い合わせを処理して応答を返す。
   * 入力: query(DNSクエリ), clientIp(問い合わせ元のIPv4アドレス)。
   * 出力: 応答メッセージ。形式が不正なクエリは応答しない（undefined）。
   * 副作用: 迂回対象のドメインに成功応答（NOERROR）が返った場合、そのAレコードを迂回のsetへ登録し、
   *        反映が終わってから応答を返す（登録の失敗は応答を妨げない）。
   */
  async handle(query: Buffer, clientIp: string): Promise<Buffer | undefined> {
    const question = parseQuery(query);
    if (question === undefined) return undefined;
    // 検証用の名前は、クライアント名の逆引き・上流への転送より前に処理する（上流の履歴に残さない）。
    if (this.deps.interceptQuery !== undefined && (await this.deps.interceptQuery(question.name, clientIp))) {
      return buildNxdomain(query, question);
    }
    // 遮断、または「通す」で出口のアドレスが読めていないときは、上流にもクライアント名の逆引きにも問い合わせずに失敗を返す。
    if (this.isBlocked()) return buildServfail(query, question);
    const clientId = await this.clientIds.resolve(clientIp);

    let response: Buffer;
    try {
      response = await this.forward(query, clientId);
    } catch {
      return buildServfail(query, question);
    }

    if (this.matcher(question.name)) {
      const answer = parseAnswer(response);
      if (answer !== undefined && answer.rcode === 0 && answer.aRecords.length > 0) {
        try {
          await this.deps.registerBypass(answer.aRecords);
        } catch {
          // 迂回の登録に失敗しても名前解決自体は返す（失敗はGatewayController側が監査ログへ記録する）。
        }
      }
    }
    return response;
  }

  private async forward(query: Buffer, clientId: string): Promise<Buffer> {
    const doh = this.deps.doh ?? forwardDoh;
    const plain = this.deps.plain ?? forwardPlain;
    const { upstreamUrl, upstreamCaPem, failureMode, fallbackServers } = this.config;

    if (upstreamUrl.length === 0) {
      // 上流が未設定なら、フォールバック先を通常の上流として使う（ClientIDは付けられない）。
      return plain(fallbackServers, query, UPSTREAM_TIMEOUT_MS, PLAIN_DNS_PORT, this.outboundSource);
    }
    // クライアント名の逆引きを待つ間に遮断されていたら、ここで例外になる（上流の障害としては数えない）。
    const localAddress = this.outboundSource();
    try {
      const response = await doh(upstreamUrl, upstreamCaPem, query, clientId, UPSTREAM_TIMEOUT_MS, localAddress);
      this.setUpstreamState("ok");
      return response;
    } catch (error) {
      this.setUpstreamState("failing", error instanceof Error ? error.message : String(error));
      if (failureMode === "fallback" && fallbackServers.length > 0) {
        this.outboundSource();
        this.deps.onFallback();
        return plain(fallbackServers, query, UPSTREAM_TIMEOUT_MS, PLAIN_DNS_PORT, this.outboundSource);
      }
      throw error;
    }
  }

  private setUpstreamState(state: "ok" | "failing", detail?: string): void {
    if (this.upstreamState === state) return;
    this.upstreamState = state;
    this.deps.onUpstreamStateChange(state, detail);
  }
}
