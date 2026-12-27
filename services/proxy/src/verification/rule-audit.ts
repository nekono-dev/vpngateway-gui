// 責務: 設定の動作検証のL1（構成の照合）。適用中のnftルール（nft-listing.tsで解析したチェーンごとのルール行）が、
// ゲートウェイの現在の状態（インターフェース・設定）に対応した形になっているかを判定する純粋関数群。
// チェーン・setの名前はルールセットの生成（network/ruleset.ts）と共有し、二重に定義しない。
// nftが正規化した表記（`0x00000100`等）に依存しないよう、ルールの特徴（インターフェース・動作）で照合する。

import {
  BYPASS_SET_NAME,
  CHAIN_BYPASS_MARK,
  CHAIN_DNS_REDIRECT,
  CHAIN_FORWARD,
  CHAIN_POSTROUTING,
  REDIRECTED_SET_NAME,
  EXIT_MODES,
  buildGatewayRuleset,
  bypassMarkRules,
  rulesetChains,
  type ExitBridgeInput,
} from "../network/ruleset.js";
import { fail, pass, type CheckOutcome } from "./check-outcome.js";

type Chains = ReadonlyMap<string, readonly string[]>;

const RECONFIGURE_HINT =
  "設定を保存し直すと、ルールが再構成されます。解消しない場合は、ゲートウェイのログ（gateway_reconcile_error等）を確認してください。";

function rules(chains: Chains, chain: string): readonly string[] {
  return chains.get(chain) ?? [];
}

function hasRule(chains: Chains, chain: string, ...tokens: string[]): boolean {
  return rules(chains, chain).some((line) => tokens.every((token) => line.includes(token)));
}

function lanDropRule(lanIface: string): string {
  return `iifname "${lanIface}" drop`;
}

export interface GatewayRulesInput {
  lanIface: string | undefined;
  wanIface: string | undefined;
  vpnIface: string | undefined;
  killSwitch: boolean;
  ipForwardEnabled: boolean;
  // 出口が仮想ネットワーク（bridge）の形。省略、または mode が off の場合は、従来どおりVPN・Kill Switchの形を照合する。
  exitBridge?: ExitBridgeInput;
}

// 生成結果と照合するとき、迂回の印の規則だけを除く（迂回の規則は監査の対象外。別の項目で確かめる）。
// 除外は、生成関数が作る正確な行を、そのチェーンに限って行う。別のチェーンに同じ行があれば除かず、食い違いとして数える。
// 印を含む他の規則（余分なマーク規則など）も除かない。
function withoutBypassRules(lines: readonly string[], chain: string, wanIface: string): string[] {
  const bypass = new Set(bypassMarkRules(wanIface).get(chain) ?? []);
  return lines.filter((line) => !bypass.has(line));
}

// 出口の指定の形を、プロパティを参照する前に検査する。null・配列・文字列・型違い・欠落は、例外ではなく不合格の理由にする。
function exitBridgeShapeProblem(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "出口の指定の形が不正（オブジェクトではない）";
  const { mode, bridgeIface } = value as { mode?: unknown; bridgeIface?: unknown };
  if (typeof mode !== "string" || !(EXIT_MODES as readonly string[]).includes(mode)) return "出口の指定のモードが不正";
  if (typeof bridgeIface !== "string") return "出口の網のインターフェース名が不正（文字列ではない）";
  return undefined;
}

// 期待する規則の列と実際の列の食い違いを、利用者向けの文言にする（余分・欠け・順序の違い）。
function describeDifference(chain: string, expected: readonly string[], actual: readonly string[]): string {
  const extra = actual.filter((line) => !expected.includes(line));
  const missing = expected.filter((line) => !actual.includes(line));
  if (extra.length === 0 && missing.length === 0) return `${chain} の規則の順序が期待する形と違う`;
  const list = (lines: string[]): string => (lines.length === 0 ? "なし" : lines.join(" / "));
  return `${chain} の規則が期待する形と一致しない（余分: ${list(extra)}、欠け: ${list(missing)}）`;
}

/**
 * 目的: 出口が仮想ネットワーク（bridge）の形（通す・遮断・設定に従う）が、生成結果（network/ruleset.ts）の正規化した形と
 *      完全に一致するかを照合する。期待する形は生成関数と同じ入力から作り、ここでは書き換えない。
 * 入力: chains(テーブルのチェーン), input(現在の状態), exit(出口の指定), killSwitch(照合に使う Kill Switch の値)。
 * 出力: 食い違いの一覧（空なら一致）。出口の名前が LAN・WAN と同じ場合、VPNと併用する場合も食い違いにする。
 *      forward と postrouting の規則（迂回の印の規則を除く）が、順序を含めて生成結果と同じであることを要する。
 */
function exitBridgeProblems(chains: Chains, input: GatewayRulesInput & { lanIface: string }, exit: ExitBridgeInput, killSwitch: boolean): string[] {
  const { lanIface } = input;
  const wanIface = input.wanIface ?? lanIface;
  const problems: string[] = [];
  if (input.vpnIface !== undefined) problems.push("出口の形と VPN トンネルの指定が両立しない");
  if (exit.bridgeIface === lanIface || exit.bridgeIface === wanIface) problems.push("出口の網の名前が LAN または WAN と同じ");
  if (problems.length > 0) return problems;

  let expected: Map<string, string[]>;
  try {
    expected = rulesetChains(
      buildGatewayRuleset({ lanIface, wanIface, vpnIface: undefined, killSwitch, transparentGateway: true, exitBridge: exit }),
    );
  } catch {
    return ["出口の指定が不正で、期待する規則を組み立てられない"];
  }
  for (const chain of [CHAIN_FORWARD, CHAIN_POSTROUTING]) {
    const want = expected.get(chain) ?? [];
    const actual = withoutBypassRules(rules(chains, chain), chain, wanIface);
    if (actual.length !== want.length || actual.some((line, index) => line !== want[index])) {
      problems.push(describeDifference(chain, want, actual));
    }
  }
  return problems;
}

/**
 * 目的: 透過ゲートウェイの構成（`gateway-rules`）を照合する。
 * 入力: chains(適用中のテーブルのチェーン。テーブルが無ければundefined), input(現在の状態)。
 * 出力: forward末尾のLAN発のdrop、VPN接続中はトンネルへのNATと転送許可、IPフォワーディングの有効を満たせばpass。
 *      出口が仮想ネットワーク（bridge）の場合は、通す・遮断の形と一致し、IPフォワーディングが有効であればpass。
 */
export function auditGatewayRules(chains: Chains | undefined, input: GatewayRulesInput): CheckOutcome {
  const expected = "LANからの転送を扱うルールが、VPNの接続状態に合わせて適用され、IPフォワーディングが有効";
  if (input.lanIface === undefined) {
    return fail(expected, "LAN側インターフェースが未設定", "インストーラを実行し、LAN側インターフェースを設定してください。");
  }
  if (chains === undefined) return fail(expected, "ゲートウェイのルールのテーブルが無い", RECONFIGURE_HINT);

  if (input.exitBridge !== undefined) {
    const shapeProblem = exitBridgeShapeProblem(input.exitBridge);
    if (shapeProblem !== undefined) return fail(expected, shapeProblem, RECONFIGURE_HINT);
  }
  const exit = input.exitBridge;
  if (exit !== undefined) {
    const exitExpected =
      exit.mode === "open"
        ? "LANからの転送を出口の網への通信だけに通し、その戻りを許可し、それ以外は破棄する（IPフォワーディングが有効）"
        : exit.mode === "blocked"
          ? "LANからの転送を遮断し、出口の網へ通さない（IPフォワーディングが有効）"
          : "出口を使わず、全体のKill Switchの設定に従う（IPフォワーディングが有効）";
    const exitMissing = exitBridgeProblems(chains, { ...input, lanIface: input.lanIface }, exit, input.killSwitch);
    if (!input.ipForwardEnabled) exitMissing.push("IPフォワーディングが無効");
    if (exitMissing.length > 0) {
      const hint = input.ipForwardEnabled
        ? RECONFIGURE_HINT
        : "ホストでIPフォワーディング（net.ipv4.ip_forward=1）を有効にしてください（インストーラの再実行で設定されます）。";
      return fail(exitExpected, exitMissing.join("、"), hint);
    }
    if (exit.mode === "open") return pass(`LAN（${input.lanIface}）→ 出口の網（${exit.bridgeIface}）の転送とNATを確認`);
    if (exit.mode === "blocked") return pass("出口を通さないため、LANからの転送は遮断中（出口の段の切断時）");
    return pass(
      input.killSwitch
        ? "出口を使わず、設定に従い（Kill Switch 有効）LANからの転送は遮断中"
        : `出口を使わず、設定に従い（Kill Switch 無効）実回線（${input.wanIface ?? input.lanIface}）へ直接転送中`,
    );
  }

  const missing: string[] = [];
  const forward = rules(chains, CHAIN_FORWARD);
  if (forward[forward.length - 1] !== lanDropRule(input.lanIface)) missing.push("転送の遮断ルール（末尾）が無い");
  if (input.vpnIface !== undefined) {
    if (!hasRule(chains, CHAIN_POSTROUTING, `oifname "${input.vpnIface}" masquerade`)) {
      missing.push(`VPNトンネル（${input.vpnIface}）へのNATが無い`);
    }
    if (!hasRule(chains, CHAIN_FORWARD, `iifname "${input.lanIface}" oifname "${input.vpnIface}" accept`)) {
      missing.push(`LANからVPNトンネル（${input.vpnIface}）への転送許可が無い`);
    }
  }
  if (!input.ipForwardEnabled) missing.push("IPフォワーディングが無効");
  if (missing.length > 0) {
    const hint = input.ipForwardEnabled
      ? RECONFIGURE_HINT
      : "ホストでIPフォワーディング（net.ipv4.ip_forward=1）を有効にしてください（インストーラの再実行で設定されます）。";
    return fail(expected, missing.join("、"), hint);
  }
  if (input.vpnIface !== undefined) {
    return pass(`LAN（${input.lanIface}）→ VPNトンネル（${input.vpnIface}）の転送とNATを確認`);
  }
  return pass(
    input.killSwitch
      ? "VPN未接続のため、LANからの転送は遮断中（Kill Switch）"
      : `VPN未接続のため、実回線（${input.wanIface ?? input.lanIface}）へ直接転送中（Kill Switchが無効）`,
  );
}

/**
 * 目的: Kill Switchの構成（`kill-switch-rules`）を照合する。
 * 入力: chains(適用中のテーブルのチェーン), input(現在の状態)。
 * 出力: forward末尾にLAN発のdropがあり、LANから実回線へ直接抜ける許可（フェイルオープン）が無ければpass。
 */
export function auditKillSwitchRules(chains: Chains | undefined, input: GatewayRulesInput): CheckOutcome {
  const expected = "VPNを経由しないLANからの転送を遮断し、VPN切断時に実回線へ抜ける許可が無い";
  if (input.lanIface === undefined) {
    return fail(expected, "LAN側インターフェースが未設定", "インストーラを実行し、LAN側インターフェースを設定してください。");
  }
  if (chains === undefined) return fail(expected, "ゲートウェイのルールのテーブルが無い", RECONFIGURE_HINT);

  // 出口の形（通す・遮断）は、LANから出口の網以外へ抜ける許可が無いこと、末尾の遮断があることを、生成結果と同じ形で照合する。
  // Kill Switch の監査は、Kill Switch が有効な形と照合する（無効な形の WAN への許可は、ここでは不合格）。
  if (input.exitBridge !== undefined) {
    const shapeProblem = exitBridgeShapeProblem(input.exitBridge);
    if (shapeProblem !== undefined) return fail(expected, shapeProblem, RECONFIGURE_HINT);
  }
  const exit = input.exitBridge;
  if (exit !== undefined) {
    const problems = exitBridgeProblems(chains, { ...input, lanIface: input.lanIface }, exit, true);
    if (problems.length > 0) return fail(expected, problems.join("、"), RECONFIGURE_HINT);
    return pass(
      exit.mode === "open"
        ? "LANからの転送は出口の網への通信だけを通し、それ以外は破棄（Kill Switch）。実回線へ抜ける許可なし"
        : exit.mode === "blocked"
          ? "出口を通さないため、LANからの転送は遮断中（Kill Switch）。実回線へ抜ける許可なし"
          : "設定に従い（Kill Switch 有効）、LANからの転送は遮断中。実回線へ抜ける許可なし",
    );
  }
  const forward = rules(chains, CHAIN_FORWARD);
  const problems: string[] = [];
  if (forward[forward.length - 1] !== lanDropRule(input.lanIface)) problems.push("転送の遮断ルール（末尾）が無い");
  const wanIface = input.wanIface ?? input.lanIface;
  if (hasRule(chains, CHAIN_FORWARD, `iifname "${input.lanIface}" oifname "${wanIface}" accept`)) {
    problems.push("LANから実回線へ直接抜ける許可がある");
  }
  if (problems.length > 0) return fail(expected, problems.join("、"), RECONFIGURE_HINT);
  return pass("末尾の遮断ルールあり。VPN切断時に実回線へ抜ける許可なし");
}

export interface DnsRedirectRulesInput {
  lanIface: string | undefined;
  relayActive: boolean;
  // 構成中のリダイレクト（中継が待受していない間は構成しないためundefined）。
  redirect: { listenAddress: string; port: number; excludedCidrs: readonly string[] } | undefined;
}

/**
 * 目的: 53番リダイレクトの構成（`dns-redirect-rules`）を照合する。
 * 入力: chains(適用中のテーブルのチェーン), input(現在の状態)。
 * 出力: LAN発の53番宛を中継リゾルバへDNATし、誘導した送信元を記録するルールが、除外宛先を除く形であればpass。
 */
export function auditDnsRedirectRules(chains: Chains | undefined, input: DnsRedirectRulesInput): CheckOutcome {
  const expected = "LANからの53番宛（UDP・TCP）を中継リゾルバへ誘導し、除外する宛先を除いている";
  if (!input.relayActive) {
    return fail(expected, "DNS中継が待受していないため、リダイレクトを構成していない", "「DNS中継の待受」の結果を確認してください。");
  }
  if (input.lanIface === undefined || input.redirect === undefined) {
    return fail(expected, "リダイレクトが構成されていない", RECONFIGURE_HINT);
  }
  if (chains === undefined) return fail(expected, "ゲートウェイのルールのテーブルが無い", RECONFIGURE_HINT);
  const { listenAddress, port, excludedCidrs } = input.redirect;
  const excludedAddresses = [listenAddress, ...excludedCidrs.map((cidr) => cidr.replace(/\/32$/, ""))];
  const found = rules(chains, CHAIN_DNS_REDIRECT).some(
    (line) =>
      line.includes(`iifname "${input.lanIface}"`) &&
      line.includes("th dport 53") &&
      line.includes(`@${REDIRECTED_SET_NAME}`) &&
      line.includes(`dnat ip to ${listenAddress}:${port}`) &&
      excludedAddresses.every((address) => line.includes(address)),
  );
  if (!found) return fail(expected, "誘導のルールが無い、または宛先・除外が設定と異なる", RECONFIGURE_HINT);
  return pass(`53番宛を ${listenAddress}:${port} へ誘導（除外 ${excludedCidrs.length} 件）`);
}

/**
 * 目的: 迂回対象の宛先へ印（fwmark）を付けるルールがあるかを判定する（`bypass-routing`の一部）。
 * 入力: chains(適用中のテーブルのチェーン), lanIface(LAN側インターフェース名)。
 * 出力: LAN発の迂回対象宛に印を付けるルールがあればtrue。
 */
export function hasBypassMarkRule(chains: Chains | undefined, lanIface: string): boolean {
  if (chains === undefined) return false;
  return hasRule(chains, CHAIN_BYPASS_MARK, `iifname "${lanIface}"`, `ip daddr @${BYPASS_SET_NAME}`, "meta mark set");
}
