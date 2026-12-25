// 責務: 出口の網のアドレスを送信元にしたホスト自身の通信（DNS 中継の問い合わせ）が、実回線へ出ないようにする nft の規則を置く。
// この通信を出口へ送る経路の規則は、遮断や張り直しのときに消える。消えた直後に残っていた通信（再送を含む）は
// ホストの既定経路へ流れるため、経路の規則とは別に、常に効く規則で止める。

import { isValidInterfaceName } from "../lib/interface-name.js";
import { isIpv4Cidr } from "../lib/ipv4-cidr.js";
import { BYPASS_FWMARK } from "./ruleset.js";
import { runNftScript, type NftResult } from "./nft-client.js";

export const EXIT_SOURCE_TABLE_NAME = "vpngwgui_exit_source";
// 出口の網と段の間の網（compose/host-preparation/slot-worker.sh が作る範囲と bridge 名に合わせる）。
const EXIT_NETWORKS = "10.212.0.0/16, 10.213.0.0/16";
const EXIT_BRIDGE_PATTERN = "vgw-*";
// 経路の適用（API の待ち 30 秒）に収まるよう短くする。
const APPLY_TIMEOUT_MS = 1500;

/**
 * 目的: 出口の網のアドレスを送信元にした通信を、出口の網・ホスト自身・LAN 宛て以外は破棄する nft スクリプトを作る。
 *      LAN 宛てを通すのは、LAN 内の DNS サーバを上流にする構成のため（外へは出ない）。
 *      迂回の印が付いた通信を通すのは、利用者が実回線から出すと決めた宛先のため。
 *      LAN 宛ては送信元を LAN 側のアドレスに変える。段の間の網は Docker の internal の網で、変換が付かず、
 *      そのままでは LAN 内の DNS サーバが応答を返せないため。
 * 入力: lanIface(LAN側インターフェース名), lanSubnet(LANのCIDR)。
 * 出力: `nft -f -` に渡すスクリプト（置き直しても同じ結果になる）。
 * 失敗時の方針: 入力の形式が不正なら例外（規則への不正な埋め込みを防ぐ）。
 */
export function buildExitSourceGuard(lanIface: string, lanSubnet: string): string {
  if (!isValidInterfaceName(lanIface)) throw new Error(`invalid interface name: ${lanIface}`);
  if (!isIpv4Cidr(lanSubnet)) throw new Error(`invalid CIDR: ${JSON.stringify(lanSubnet)}`);
  const table = EXIT_SOURCE_TABLE_NAME;
  const from = `add rule inet ${table} output ip saddr { ${EXIT_NETWORKS} }`;
  return [
    `add table inet ${table}`,
    `delete table inet ${table}`,
    `add table inet ${table}`,
    `add chain inet ${table} output { type filter hook output priority 0 ; policy accept ; }`,
    `${from} oifname { "lo", "${EXIT_BRIDGE_PATTERN}" } accept`,
    `${from} oifname "${lanIface}" ip daddr ${lanSubnet} accept`,
    `${from} meta mark ${BYPASS_FWMARK} accept`,
    `${from} drop`,
    `add chain inet ${table} postrouting { type nat hook postrouting priority 100 ; policy accept ; }`,
    `add rule inet ${table} postrouting ip saddr { ${EXIT_NETWORKS} } oifname "${lanIface}" ip daddr ${lanSubnet} masquerade`,
  ].join("\n") + "\n";
}

/**
 * 目的: 上の規則を置く関数を作る。外から消されても次の呼び出し（API が 10 秒ごとに経路を送り直す）で戻るよう、毎回置き直す。
 *      置き直しは 1 回の nft の処理で入れ替わるため、規則の無い瞬間はできない。
 * 出力: 規則が置かれていれば true。false の間、呼び出し側は DNS 中継を遮断のままにする。
 */
export function createExitSourceGuard(
  lanIface: string,
  lanSubnet: string,
  runNft: (script: string, timeoutMs?: number) => Promise<NftResult> = runNftScript,
): () => Promise<boolean> {
  const script = buildExitSourceGuard(lanIface, lanSubnet);
  return async () => (await runNft(script, APPLY_TIMEOUT_MS)).exitCode === 0;
}
