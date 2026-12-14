// 責務: 透過ゲートウェイモード・Kill Switchのnftablesルールセット（`nft -f -`へ渡すスクリプト文字列）を
// 組み立てる。「Kill Switch」に対応する。
// nftコマンドを実際に実行する処理（nft-client.ts）とは分離し、本ファイルは純粋な文字列組み立てのみを行う
// （実nftバイナリなしに単体テスト可能にするため）。

import { isValidInterfaceName } from "../lib/interface-name.js";
import { isIpv4Cidr } from "../lib/ipv4-cidr.js";

// ホスト上の既存ルール（ufw等）と衝突・意図せぬ上書きが起きないよう、専用テーブル名で独立管理する
export const GATEWAY_TABLE_NAME = "vpngwgui";

// ドメイン迂回（split-tunnel）: 迂回対象のIPv4アドレスを入れるsetの名前、迂回する通信に付けるfwmark、
// 迂回経路（実回線のデフォルトゲートウェイ）を置くルーティングテーブルの番号
export const BYPASS_SET_NAME = "bypass4";
export const BYPASS_FWMARK = 0x100;
export const BYPASS_ROUTE_TABLE = 100;

// 53番リダイレクトで誘導した送信元IPv4アドレスを記録するsetの名前と、要素の保持期間（秒）。設定の動作検証が、
// 端末の問い合わせが実際に誘導されたかを判定するために使う。
export const REDIRECTED_SET_NAME = "redirected4";
export const REDIRECTED_RECORD_SECONDS = 600;

// チェーン名（ルールセットの生成と、設定の動作検証による構成の照合で共有する）。
export const CHAIN_FORWARD = "forward";
export const CHAIN_POSTROUTING = "postrouting";
export const CHAIN_BYPASS_MARK = "bypass_mark";
export const CHAIN_DNS_REDIRECT = "dns_redirect";

export interface BypassEntry {
  address: string;
  // setの要素の残り期限（秒）。
  timeoutSeconds: number;
}

export interface BypassRulesetInput {
  // 適用時点でsetへ入れておく要素（再構成で失われないよう、呼び出し元が保持している有効な要素を渡す）。
  entries: readonly BypassEntry[];
  // 明示的プロキシ（3proxy）の実行ユーザーID。指定するとホスト自身の発信（3proxy）も迂回の対象にする。
  explicitProxyUid: number | undefined;
}

export interface DnsRedirectInput {
  // 中継リゾルバの待受アドレス・ポート（DNATの宛先）。
  listenAddress: string;
  port: number;
  // リダイレクトしない宛先のIPv4 CIDR（LAN内のDNSサーバ等）。
  excludedCidrs: readonly string[];
}

// 出口が仮想ネットワーク（出口の網の bridge）の場合の、LAN からの通信の扱い。
// open: LAN から出口の網への通信とその戻りだけを通す。LAN のそれ以外の転送は破棄する。
// blocked: LAN の転送を遮断する。Kill Switch の設定に関わらず、実回線への抜け道を作らない。
// off: 出口を使わない。全体の Kill Switch の設定に従う（出口の網の規則を足さない）。
export const EXIT_MODES = ["open", "blocked", "off"] as const;
export type ExitMode = (typeof EXIT_MODES)[number];

export interface ExitBridgeInput {
  mode: ExitMode;
  // 出口の網のホスト側インターフェース（bridge 名）。
  bridgeIface: string;
}

export interface GatewayRulesetInput {
  // LAN側インターフェース名（インストールスクリプトが検出しnetwork.env経由で渡す）。
  lanIface: string;
  // フェイルオープン時（killSwitch=false かつ VPN未接続時）に直接インターネットへ抜けるための
  // 送出インターフェース名。単一NIC構成（対象ターゲットのRaspberry Pi等）ではlanIfaceと同一になりうる
  // （単一ホスト構成前提を参照）。
  wanIface: string;
  // VPN接続中のトンネルインターフェース名。未接続時はundefined。
  vpnIface: string | undefined;
  // ユーザ向け設定`killSwitch`の現在値。
  killSwitch: boolean;
  // 透過ゲートウェイ（LAN機器の転送・Kill Switch）を構成するか。省略時はtrue。falseの場合は、
  // ドメイン迂回・DNSリダイレクトのための要素のみを含むテーブルを作る（明示的プロキシのみで迂回する場合）。
  transparentGateway?: boolean;
  // ドメイン迂回。省略すると迂回の要素を作らない。
  bypass?: BypassRulesetInput;
  // 宛先ポート53の通信を中継リゾルバへ誘導する。省略するとリダイレクトしない。
  dnsRedirect?: DnsRedirectInput;
  // 出口が仮想ネットワーク（bridge）の場合の形。指定すると、VPNトンネルの規則は使わず、透過ゲートウェイを構成する。
  exitBridge?: ExitBridgeInput;
}

const IPV4_ADDRESS_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function isIpv4Address(value: string): boolean {
  const match = IPV4_ADDRESS_PATTERN.exec(value);
  return match !== null && match.slice(1).every((octet) => Number(octet) <= 255);
}

/**
 * 目的: buildGatewayRulesetの出力を、チェーンごとのルール行（nftの一覧と同じ形：先頭の`add rule inet <テーブル> `を除く）へ直す。
 *      設定の動作検証（監査）が、生成結果を正規化した形と照合するために使う。
 * 入力: script(buildGatewayRulesetの出力)。
 * 出力: チェーン名→ルール行の対応（宣言されたチェーンだけを持つ）。
 * 例: rulesetChains('add chain inet vpngwgui forward { ... }\nadd rule inet vpngwgui forward iifname "eth0" drop\n').get("forward") // => ['iifname "eth0" drop']
 */
export function rulesetChains(script: string): Map<string, string[]> {
  const chains = new Map<string, string[]>();
  const chainPattern = new RegExp(`^add chain inet ${GATEWAY_TABLE_NAME} (\\S+) `);
  const rulePattern = new RegExp(`^add rule inet ${GATEWAY_TABLE_NAME} (\\S+) (.*)$`);
  for (const line of script.trimEnd().split("\n")) {
    const chain = chainPattern.exec(line);
    if (chain !== null) {
      chains.set(chain[1], []);
      continue;
    }
    const rule = rulePattern.exec(line);
    if (rule !== null) chains.get(rule[1])?.push(rule[2]);
  }
  return chains;
}

/**
 * 目的: 迂回の印（fwmark）の規則のうち、buildGatewayRulesetが作る行を、チェーンごとに、nftの一覧の表記で列挙する。
 *      監査が、迂回の規則だけを照合の対象外にするために使う。チェーンを区別するので、別のチェーンに同じ行があれば除外しない。
 * 入力: wanIface(迂回の通信を出す実回線のインターフェース名)。
 * 出力: チェーン名→行の対応。forward には迂回の印の転送許可（`ct mark`）、postrouting には実回線側のNAT（`meta mark`）の行。
 *      各行は生成結果の10進の表記と、nftが一覧で表記する0x・8桁の表記の両方を含む。
 * 例: bypassMarkRules("eth0").get("forward") // => ['ct mark 256 accept', 'ct mark 0x00000100 accept']
 */
export function bypassMarkRules(wanIface: string): Map<string, string[]> {
  const forms = [String(BYPASS_FWMARK), `0x${BYPASS_FWMARK.toString(16).padStart(8, "0")}`];
  return new Map([
    [CHAIN_FORWARD, forms.map((mark) => `ct mark ${mark} accept`)],
    [CHAIN_POSTROUTING, forms.map((mark) => `meta mark ${mark} oifname "${wanIface}" masquerade`)],
  ]);
}

/**
 * 目的: `inet vpngwgui`テーブルを撤去するnftスクリプトを組み立てる。
 * 入力: なし。
 * 出力: nftスクリプト文字列。テーブルを作ってから消す 1 組の命令（add + delete）。テーブルが無くても失敗しない
 *      （delete だけだと、テーブルが無いときに nft が位置情報付きの失敗を返すため）。
 * 例: buildTeardownScript() // => "add table inet vpngwgui\ndelete table inet vpngwgui\n"
 */
export function buildTeardownScript(): string {
  return `add table inet ${GATEWAY_TABLE_NAME}\ndelete table inet ${GATEWAY_TABLE_NAME}\n`;
}

/**
 * 目的: 現在の設定・VPN接続状態から、透過ゲートウェイ＋Kill Switchを実現するnftルールセット全体を
 *      組み立てる。`nft -f -`へそのまま渡せる形式。
 * 入力: input(lanIface/wanIface/vpnIface/killSwitch)。
 * 出力: nftスクリプト文字列。
 * 失敗時の方針: lanIface/wanIface/vpnIfaceがLinuxインターフェース名として不正な形式の場合は例外を投げる
 *              （ルール文字列への不正な埋め込み＝インジェクションを防ぐため。呼び出し元でログに残し、
 *              安全側としてルール適用自体を諦める）。
 * 例: buildGatewayRuleset({ lanIface: "eth0", wanIface: "eth0", vpnIface: "tun0", killSwitch: true })
 */
export function buildGatewayRuleset(input: GatewayRulesetInput): string {
  const { lanIface, wanIface, vpnIface, killSwitch, bypass, dnsRedirect } = input;
  const transparentGateway = input.transparentGateway ?? true;
  const exitBridge = input.exitBridge;

  // 出口の指定は、型・モードを先に検査する（正規表現は undefined も通してしまうため、型の検査を先に行う）。
  if (exitBridge !== undefined) {
    if (!(EXIT_MODES as readonly unknown[]).includes(exitBridge.mode)) {
      throw new Error(`invalid exit mode: ${JSON.stringify(exitBridge.mode)}`);
    }
    if (typeof exitBridge.bridgeIface !== "string") {
      throw new Error(`invalid interface name: ${String(exitBridge.bridgeIface)}`);
    }
    // 出口の網の形と、VPNトンネルの規則は同時に使わない（出口の段がトンネルを持つため、ホストにはトンネルを置かない）。
    if (vpnIface !== undefined) throw new Error("exit bridge and VPN tunnel are exclusive");
    // 出口の形は、透過ゲートウェイの転送のチェーンの上に作る。
    if (!transparentGateway) throw new Error("exit bridge requires the transparent gateway");
    // 出口の網は LAN・WAN と別の NIC でなければならない。同じ名前だと、LAN から WAN への直接転送の許可と同じ規則になる。
    if (exitBridge.bridgeIface === lanIface || exitBridge.bridgeIface === wanIface) {
      throw new Error("exit bridge must differ from the LAN and WAN interfaces");
    }
  }

  // 動的に決まる値（vpnIfaceはip routeの解析結果、lan/wanIfaceは設定ファイル由来）を
  // ルール文字列へ埋め込む前に必ず形式検証する（と同様、内部コンポーネント間の値であっても外部由来の文字列は信用しない方針）。
  const ifaces = [lanIface, wanIface, vpnIface, exitBridge?.bridgeIface];
  for (const iface of ifaces.filter((v): v is string => v !== undefined)) {
    if (!isValidInterfaceName(iface)) {
      throw new Error(`invalid interface name: ${iface}`);
    }
  }
  // 迂回・リダイレクトの値も、ルール文字列へ埋め込むため検証する。
  for (const entry of bypass?.entries ?? []) {
    if (!isIpv4Address(entry.address) || !Number.isInteger(entry.timeoutSeconds) || entry.timeoutSeconds < 1) {
      throw new Error(`invalid bypass entry: ${JSON.stringify(entry)}`);
    }
  }
  if (bypass?.explicitProxyUid !== undefined && (!Number.isInteger(bypass.explicitProxyUid) || bypass.explicitProxyUid < 0)) {
    throw new Error(`invalid uid: ${bypass.explicitProxyUid}`);
  }
  if (dnsRedirect !== undefined) {
    if (!isIpv4Address(dnsRedirect.listenAddress)) throw new Error(`invalid listen address: ${dnsRedirect.listenAddress}`);
    if (!Number.isInteger(dnsRedirect.port) || dnsRedirect.port < 1 || dnsRedirect.port > 65535) {
      throw new Error(`invalid port: ${dnsRedirect.port}`);
    }
    for (const cidr of dnsRedirect.excludedCidrs) {
      if (!isIpv4Cidr(cidr)) throw new Error(`invalid CIDR: ${JSON.stringify(cidr)}`);
    }
  }

  const lines: string[] = [
    // `nft -f`は全体を1トランザクションで適用する。「add（無ければ作成）→delete→add」の順にすることで、
    // 既存テーブルの有無に関わらずエラーにならず、旧ルールの撤去と新ルールの適用が原子的に行われる。
    // 撤去と適用を別々のnft呼び出しにすると、その間フィルタが存在しない一瞬にLAN機器の通信が
    // 漏れうる（設定の定期再通知で10秒ごとに再構成されるため、この窓を排除する）。
    `add table inet ${GATEWAY_TABLE_NAME}`,
    `delete table inet ${GATEWAY_TABLE_NAME}`,
    `add table inet ${GATEWAY_TABLE_NAME}`,
  ];
  const rule = (body: string): void => {
    lines.push(`add rule inet ${GATEWAY_TABLE_NAME} ${body}`);
  };

  // natのpostroutingチェーン。透過ゲートウェイ（トンネル・WAN側へのマスカレード）と、ドメイン迂回（実回線側への
  // マスカレード）の両方が使う。
  if (transparentGateway || bypass !== undefined) {
    lines.push(`add chain inet ${GATEWAY_TABLE_NAME} postrouting { type nat hook postrouting priority 100 ; }`);
  }
  if (transparentGateway) {
    lines.push(
      // forwardチェーンは`policy accept`とし、末尾の`iifname "<lan>" drop`で「LAN側インターフェースから入ってきた
      // 転送」だけを遮断対象にする。`policy drop`だと、同居する他のDockerコンテナ等ゲートウェイ機能と無関係な
      // 転送（コンテナのインターネット向け通信）まで巻き込んで遮断してしまうため（実機検証で確認）。
      `add chain inet ${GATEWAY_TABLE_NAME} forward { type filter hook forward priority 0 ; policy accept ; }`,
    );
  }

  if (bypass !== undefined) {
    lines.push(`add set inet ${GATEWAY_TABLE_NAME} ${BYPASS_SET_NAME} { type ipv4_addr ; flags timeout ; }`);
    if (bypass.entries.length > 0) {
      const elements = bypass.entries.map((entry) => `${entry.address} timeout ${entry.timeoutSeconds}s`).join(", ");
      lines.push(`add element inet ${GATEWAY_TABLE_NAME} ${BYPASS_SET_NAME} { ${elements} }`);
    }
    // LAN機器からの通信のうち、宛先が迂回対象のものへfwmarkを付ける（ルーティング判定の前=prerouting・mangle優先度）。
    // 応答方向をforwardで許可できるよう、conntrackにも同じマークを付ける。
    lines.push(`add chain inet ${GATEWAY_TABLE_NAME} bypass_mark { type filter hook prerouting priority -150 ; }`);
    rule(`bypass_mark iifname "${lanIface}" ip daddr @${BYPASS_SET_NAME} meta mark set ${BYPASS_FWMARK} ct mark set ${BYPASS_FWMARK}`);
    if (bypass.explicitProxyUid !== undefined) {
      // ホスト自身の発信（明示的プロキシ）。`type route`はマーク変更後に経路を再評価する。
      lines.push(`add chain inet ${GATEWAY_TABLE_NAME} bypass_mark_output { type route hook output priority -150 ; }`);
      rule(`bypass_mark_output meta skuid ${bypass.explicitProxyUid} ip daddr @${BYPASS_SET_NAME} meta mark set ${BYPASS_FWMARK}`);
    }
    // 迂回する通信を実回線側でマスカレードする。ホスト自身の発信（明示的プロキシ）は、接続時にVPN側の経路で送信元
    // アドレスが選ばれた後にマークで実回線へ経路が変わるため、送信元がVPN側のアドレスのまま出てしまい、応答が戻らない
    // （実機検証で確認）。LAN機器からの転送も同じ規則で、実回線側のアドレスへ揃える。
    rule(`postrouting meta mark ${BYPASS_FWMARK} oifname "${wanIface}" masquerade`);
  }

  if (dnsRedirect !== undefined) {
    // 宛先ポート53のLAN発の通信を、中継リゾルバへ誘導する（手動でDNSを指定した端末も対象にする）。
    // ゲートウェイ自身宛と、利用者が除外したCIDR宛は誘導しない。
    // 誘導した送信元を`redirected4`へ記録する（`update`は既存の要素の期限も更新する）。設定の動作検証が、要素の残り
    // 期限から「直前に誘導された」ことを判定する。
    lines.push(
      `add set inet ${GATEWAY_TABLE_NAME} ${REDIRECTED_SET_NAME} { type ipv4_addr ; flags dynamic,timeout ; timeout ${REDIRECTED_RECORD_SECONDS}s ; }`,
    );
    lines.push(`add chain inet ${GATEWAY_TABLE_NAME} ${CHAIN_DNS_REDIRECT} { type nat hook prerouting priority -100 ; }`);
    const excluded = [dnsRedirect.listenAddress, ...dnsRedirect.excludedCidrs].join(", ");
    rule(
      `${CHAIN_DNS_REDIRECT} iifname "${lanIface}" meta l4proto { udp, tcp } th dport 53 ip daddr != { ${excluded} } ` +
        `update @${REDIRECTED_SET_NAME} { ip saddr timeout ${REDIRECTED_RECORD_SECONDS}s } ` +
        `dnat ip to ${dnsRedirect.listenAddress}:${dnsRedirect.port}`,
    );
  }

  if (!transparentGateway) {
    return lines.map((line) => `${line}\n`).join("");
  }

  // (1) Dockerの公開ポート（web UIの8080等）宛の転送はDNAT済みのconntrackエントリを持つ。LAN側からこの経路で
  // 到達するWeb UIまでもが遮断されると、透過ゲートウェイ有効化後にWeb UIから設定を戻せなくなるため、
  // `ct status dnat`（DNAT済みの接続とその応答）は常に許可する。LAN機器がゲートウェイとして転送させる
  // 通信はDNATされないため、Kill Switchの遮断範囲には影響しない（実機検証で発覚）。
  rule("forward ct status dnat accept");
  // (2) LAN側以外へ向かう「応答方向」の確立済み通信を許可する。単一NIC構成では、同居コンテナ自身の
  // インターネット向け通信の応答パケットもLAN側インターフェースから入ってくる（宛先はコンテナ側ブリッジ）ため、
  // 末尾の遮断に巻き込まれないようにする。`ct direction reply`により、LAN機器発の確立済み通信（オリジナル
  // 方向）はここでは許可されない（KS ON切替後に旧接続が漏れ続けるのを防ぐ）。
  rule(`forward oifname != "${lanIface}" ct direction reply ct state established,related accept`);
  if (bypass !== undefined) {
    // (3) 迂回対象として印を付けた通信は、VPN未接続・Kill Switch ONでも許可する（利用者が迂回を指定した通信であり、
    // 実回線から出る）。単一NICでは応答方向もLAN側インターフェースから入ってくるため、conntrackのマークで双方向を許可する。
    rule(`forward ct mark ${BYPASS_FWMARK} accept`);
  }

  if (exitBridge !== undefined && exitBridge.mode === "open") {
    // 出口の網を通す: LAN から出口の網への通信だけを許可し、そのNATと戻りの確立済みの通信を許可する。
    // 出口の網から入る新しい接続は、ここでは破棄しない（出口の段の規則が拒否する）。末尾の遮断が、LAN のそれ以外を止める。
    rule(`postrouting iifname "${lanIface}" oifname "${exitBridge.bridgeIface}" masquerade`);
    rule(`forward iifname "${lanIface}" oifname "${exitBridge.bridgeIface}" accept`);
    // 戻りは確立済みの通信だけ（関連の通信は許可しない）。
    rule(`forward iifname "${exitBridge.bridgeIface}" oifname "${lanIface}" ct state established accept`);
  } else if (exitBridge !== undefined && exitBridge.mode === "blocked") {
    // 出口を通さない: 許可を一つも置かず、末尾の遮断で LAN の転送を止める（Kill Switch の設定に関わらず強制する）。
    // 実回線への抜け道（フェイルオープン）も作らない。
  } else if (vpnIface !== undefined) {
    // VPN接続中: トンネル経由の転送のみを許可する（フェイルクローズ・フェイルオープン共通の経路）。
    rule(`postrouting oifname "${vpnIface}" masquerade`);
    rule(`forward iifname "${lanIface}" oifname "${vpnIface}" accept`);
    rule(`forward iifname "${vpnIface}" oifname "${lanIface}" ct state established,related accept`);
    // トンネル側から入ってくる確立済み応答以外（VPN側からのLAN機器宛の新規接続）は許可しない。
    rule(`forward iifname "${vpnIface}" drop`);
  } else if (!killSwitch) {
    // VPN未接続 かつ killSwitch=false: フェイルオープン。WAN側インターフェースへ直接転送する
    rule(`postrouting oifname "${wanIface}" masquerade`);
    rule(`forward iifname "${lanIface}" oifname "${wanIface}" accept`);
    rule(`forward iifname "${wanIface}" oifname "${lanIface}" ct state established,related accept`);
  }
  // 上記のいずれにも該当しなかったLAN側からの転送を遮断する。VPN未接続かつkillSwitch=trueの場合は
  // ここまでLAN機器向けのacceptが一つも無いため、LAN機器の通信は全て遮断される（フェイルクローズ）。
  rule(`forward iifname "${lanIface}" drop`);

  return lines.map((line) => `${line}\n`).join("");
}
