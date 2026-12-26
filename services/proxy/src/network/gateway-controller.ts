// 責務: 透過ゲートウェイモード・Kill Switchの現在状態（ユーザ向け設定＋VPN接続インターフェース）を保持し、
// 状態変化のたびにnftablesルールセットを再構成する（撤去→再適用）。
// ルール文字列の組み立て（ruleset.ts）・nftコマンド実行（nft-client.ts）とは責務を分離し、
// 本ファイルは「いつ・どの状態で再構成するか」の調停のみを行う。

import { runNftScript, type NftResult } from "./nft-client.js";
import { BYPASS_SET_NAME, GATEWAY_TABLE_NAME, buildGatewayRuleset, buildTeardownScript, type DnsRedirectInput, type ExitBridgeInput } from "./ruleset.js";
import { BypassSet, type BypassAddressInput } from "./bypass-set.js";

// ドメイン迂回・DNSリダイレクトに関する設定。
export interface GatewayDnsSettings {
  // 迂回対象のsetとfwmark、ポリシールーティングを構成するか（DNS中継が有効で、迂回ドメインが1件以上）。
  bypassEnabled: boolean;
  // 宛先ポート53の通信を中継リゾルバへ誘導する設定。undefinedなら誘導しない。
  redirect?: DnsRedirectInput;
}

export interface GatewaySettings {
  transparentGatewayEnabled: boolean;
  killSwitch: boolean;
  dns?: GatewayDnsSettings;
}

// ポリシールーティング（`ip rule`・テーブル100）の管理。テストで差し替えるための最小限の境界。
export interface BypassRouting {
  sync(active: boolean): Promise<boolean>;
}

export interface GatewayControllerOptions {
  policyRouting?: BypassRouting;
  bypassSet?: BypassSet;
  // 明示的プロキシ（3proxy）の実行ユーザーID。ドメイン迂回でホスト自身の発信も対象にする。
  explicitProxyUid?: number;
  onEvent?: (event: Record<string, unknown>) => void;
  onReconcileResult?: (result: GatewayReconcileResult) => void;
}

export interface GatewayReconcileResult {
  ok: boolean;
  error?: string;
}

export interface ReconcileOutcome {
  // Gateway ruleset の適用または正常な撤去が成功したか。
  succeeded: boolean;
  // 有効な Gateway ruleset が存在するか。正常な撤去後は false。
  applied: boolean;
  vpnIface: string | undefined;
  // 今回nftルールの再構成を実際に行ったか（設定・VPN接続状態が前回適用時と同じでスキップした場合はfalse）。
  reconciled: boolean;
  // transparentGatewayEnabled=falseの場合、または`lanIface`未設定の場合は撤去のみ行うためundefined。
  teardown: NftResult | undefined;
  // transparentGatewayEnabled=falseの場合、または`lanIface`未設定の場合はapply自体を行わないためundefined。
  apply: NftResult | undefined;
}

// `GET /status`が返す稼働状況。
export interface GatewayStatus {
  // active: nftルール適用中 / stopped: 透過ゲートウェイ無効 / unconfigured: 有効設定だがLAN_IFACE未設定 /
  // error: 有効設定だが直近のnft適用が失敗（ルールの実態が不明）。
  state: "active" | "stopped" | "unconfigured" | "error";
  // 検出中のVPNトンネルIF名。未接続時は省略。
  vpnInterface?: string;
  // フェイルオープン中（透過ゲートウェイ適用中・VPN未接続・killSwitch=false）に実際にパケットを
  // 送出しているWAN側インターフェース名。それ以外（VPN接続中、killSwitchによる遮断中など）は省略。
  wanInterface?: string;
  // LAN機器の転送が遮断中か（出口の段へ通していないときの Kill Switch による遮断と、経路が指定した遮断）。
  killSwitchBlocking: boolean;
}

const DEFAULT_SETTINGS: GatewaySettings = { transparentGatewayEnabled: false, killSwitch: true };

/**
 * 目的: nft の撤去の失敗が「対象のテーブル（vpngwgui）の不在」だけかを判定する（補助。撤去の命令は add + delete の原子的な形のため、通常は使わない）。
 * 入力: stderr（nft の標準エラー）。標準入力から読んだ命令の診断は `/dev/stdin:行:列-列: Error: Could not process rule: No such file or directory` の形を取りうる。
 * 出力: 「Error: （Could not process rule: の有無は問わず）No such file or directory」の行の直後の行が、対象テーブルの削除命令（行全体の一致）なら true。
 * 失敗時の方針: 類似名の別テーブル（vpngwgui_guard など）・別の表・文言が違う失敗（sudo の失敗・権限の失敗を含む）は false（失敗として扱う）。
 */
const ABSENT_ERROR_PATTERN = /Error:\s+(?:Could not process rule:\s+)?No such file or directory\s*$/;
function isTargetTableAbsent(stderr: string): boolean {
  const target = `delete table inet ${GATEWAY_TABLE_NAME}`;
  const lines = stderr.split("\n");
  return lines.some((line, index) => ABSENT_ERROR_PATTERN.test(line) && lines[index + 1]?.trim() === target);
}

// 設定の動作検証が参照する、ゲートウェイの現在の状態（インターフェース・設定）。
export interface GatewayVerificationState {
  lanIface: string | undefined;
  wanIface: string | undefined;
  vpnIface: string | undefined;
  settings: GatewaySettings;
  // 出口の形（仮想ネットワーク）。設定されていなければ undefined。検証の照合は、この形の規則を生成結果と照合する。
  exitBridge?: ExitBridgeInput;
}

export class GatewayController {
  private settings: GatewaySettings = DEFAULT_SETTINGS;
  private vpnIface: string | undefined;
  // reconcile()の呼び出しはHTTPハンドラ（/settings受信時・/net/connection-checks）や状態変化の通知など
  // 複数経路から非同期に発生しうるため、nft操作の直列化に用いる。
  private queue: Promise<ReconcileOutcome> = Promise.resolve({
    succeeded: false,
    applied: false,
    vpnIface: undefined,
    reconciled: false,
    teardown: undefined,
    apply: undefined,
  });
  // 直近のnft操作が成功したか。失敗していれば、設定が同じでも次回の通知で再試行する。
  private lastReconcileSucceeded = false;
  // 一度でも再構成を行ったか（プロセス起動直後は既存ルールの実態が不明なため、必ず1回は再構成する）。
  private hasReconciled = false;

  /**
   * 入力: lanIface(LAN側インターフェース名。未設定＝インストールスクリプト未実行環境),
   *      wanIface(フェイルオープン時の送出インターフェース名。省略時はlanIfaceを用いる),
   *      runNft(nftスクリプト実行関数。省略時は実際に`nft`コマンドを実行するnft-client.tsの実装。
   *      単体テストで実nftバイナリなしに差し替えるためのテスト用フック)。
   */
  constructor(
    private readonly lanIface: string | undefined,
    private readonly wanIface: string | undefined = lanIface,
    private readonly runNft: (script: string) => Promise<NftResult> = runNftScript,
    private readonly options: GatewayControllerOptions = {},
  ) {
    this.bypassSet = options.bypassSet ?? new BypassSet();
  }

  private readonly bypassSet: BypassSet;
  // 出口が仮想ネットワーク（bridge）の形。設定されていれば、この形を nft に反映する（出口の唯一の入口）。
  private exitBridge: ExitBridgeInput | undefined;

  /**
   * 目的: 出口が仮想ネットワーク（bridge）の形（通す・遮断・設定に従う）を設定し、nftルールを再構成する。
   *      undefined で出口の形を外す。
   * 入力: exit(モードと出口の網のホスト側インターフェース名。undefined は外す)。
   * 出力: 再構成結果。同じ形で前回の適用が成功していれば、nftルールに触らず前回の結果を返す（reconciled=false）。
   * 例: await controller.setExitBridge({ mode: "open", bridgeIface: "vgw-l1" })
   */
  setExitBridge(exit: ExitBridgeInput | undefined): Promise<ReconcileOutcome> {
    const same = JSON.stringify(exit ?? null) === JSON.stringify(this.exitBridge ?? null);
    if (same && this.hasReconciled && this.lastReconcileSucceeded) {
      return this.queue.then((outcome) => ({ ...outcome, reconciled: false }));
    }
    this.exitBridge = exit;
    return this.reconcile();
  }

  /**
   * 目的: ユーザ向け設定（killSwitch/transparentGatewayEnabled）の最新値を反映し、nftルールを再構成する。
   * 入力: settings(APIサーバから`POST /settings`で通知された最新のユーザ向け設定の一部)。
   * 出力: 再構成結果。
   * 例: await controller.applySettings({ transparentGatewayEnabled: true, killSwitch: true })
   */
  applySettings(settings: GatewaySettings): Promise<ReconcileOutcome> {
    // APIサーバは設定を定期的に再通知する（services/api/src/server.ts）。前回成功した適用と同じ内容であれば、
    // nftルールを触らず（不要な再構成を避け）前回の結果を返す。プロセス起動後の最初の通知は必ず適用する。
    const unchanged =
      this.hasReconciled && this.lastReconcileSucceeded && JSON.stringify(settings) === JSON.stringify(this.settings);
    this.settings = settings;
    if (unchanged) {
      return this.queue.then((outcome) => ({ ...outcome, reconciled: false }));
    }
    return this.reconcile();
  }

  /**
   * 目的: 現在のVPN接続インターフェース名（未接続ならundefined）を更新し、変化していればnftルールを再構成する。
   * 入力: vpnIface(VPN接続インターフェース名。未接続はundefined)。
   * 出力: 再構成結果。変化がなければ何もせず前回の結果をそのまま返す。
   * 注意: 本番の呼び出し元は 2.11 で削除した（ホストのトンネル監視を外した）。VPN の状態の供給元は 3.x で決める。
   * 例: await controller.updateVpnInterface("tun0")
   */
  updateVpnInterface(vpnIface: string | undefined): Promise<ReconcileOutcome> {
    if (vpnIface === this.vpnIface) {
      return this.queue;
    }
    this.vpnIface = vpnIface;
    return this.reconcile();
  }

  /**
   * 目的: 今の設定・VPN接続状態・出口の形で nft ルールを組み直す（前回と同じ内容でも再適用する）。
   *      API からの即時確認（POST /net/connection-checks）に使う。ホストの既定経路には触れない。
   * 入力: なし。
   * 出力: 再構成結果。nft が失敗すれば succeeded=false（GatewayGuard は onReconcileResult 経由で lease 更新を止める）。
   * 例: const outcome = await controller.reapply()
   */
  reapply(): Promise<ReconcileOutcome> {
    return this.reconcile();
  }

  /**
   * 目的: メモリ上の現在状態から稼働状況を導出する（`GET /status`用）。nft/ipコマンドは実行しない
   *      ため、値は「最後に適用を試みた結果」であり、外部からの手動変更は検知しない。
   * 入力: なし。
   * 出力: GatewayStatus。プロセス起動直後（設定未受信）は設定の既定値（無効）に基づき"stopped"を返す。
   * 例: controller.getStatus() // => { state: "active", vpnInterface: "tun0", killSwitchBlocking: false }
   */
  getStatus(): GatewayStatus {
    const vpnInterface = this.vpnIface !== undefined ? { vpnInterface: this.vpnIface } : {};
    if (!this.settings.transparentGatewayEnabled) {
      return { state: "stopped", ...vpnInterface, killSwitchBlocking: false };
    }
    if (this.lanIface === undefined) {
      return { state: "unconfigured", ...vpnInterface, killSwitchBlocking: false };
    }
    // 有効設定でも、再構成が未完了（起動直後・実行中）または直近の適用が失敗した間はルールの実態が
    // 不明なため"active"と断定しない。
    if (!this.lastReconcileSucceeded) {
      return { state: "error", ...vpnInterface, killSwitchBlocking: false };
    }
    // 段コンテナの経路では、VPN のトンネルはホストに現れない。適用中の出口の形で、通しているか遮断しているかを判断する。
    const exitMode = this.exitBridge?.mode;
    const throughVpn = this.vpnIface !== undefined || exitMode === "open";
    const killSwitchBlocking = exitMode === "blocked" || (this.settings.killSwitch && !throughVpn);
    // フェイルオープン中（VPN未接続・killSwitch=false）のみ、実際に送出に使われるWAN側IF名を返す。
    // VPN接続中やkillSwitchによる遮断中は`wanIface`が実際の転送経路に使われていないため含めない
    // （ruleset.ts参照）。
    const wanInterface =
      !throughVpn && !killSwitchBlocking && this.wanIface !== undefined
        ? { wanInterface: this.wanIface }
        : {};
    return {
      state: "active",
      ...vpnInterface,
      ...wanInterface,
      killSwitchBlocking,
    };
  }

  /** 目的: 設定の動作検証のために、現在のインターフェースと設定を返す（読み取りのみ）。 */
  getVerificationState(): GatewayVerificationState {
    return {
      lanIface: this.lanIface,
      wanIface: this.wanIface ?? this.lanIface,
      vpnIface: this.vpnIface,
      settings: this.settings,
      exitBridge: this.exitBridge,
    };
  }

  /**
   * 目的: 迂回対象のアドレス（DNS中継が得た名前解決結果）を登録する。テーブルが適用済みなら、nftのsetへも追加する。
   *      テーブルが未適用・再構成中の場合は、次の再構成が保持中の要素をまとめて引き継ぐ。
   * 入力: addresses(Aレコードのアドレスとキャッシュ期限)。
   */
  addBypass(addresses: readonly BypassAddressInput[]): Promise<void> {
    const added = this.bypassSet.add(addresses);
    if (added.length === 0 || !this.isBypassActive()) return Promise.resolve();
    const elements = added.map((entry) => `${entry.address} timeout ${entry.timeoutSeconds}s`).join(", ");
    const script = `add element inet ${GATEWAY_TABLE_NAME} ${BYPASS_SET_NAME} { ${elements} }\n`;
    const task = this.queue.then(async (previous) => {
      if (this.lastReconcileSucceeded && this.isBypassActive()) {
        const result = await this.runNft(script);
        if (result.exitCode !== 0) {
          this.options.onEvent?.({ event: "bypass_set_update_error", message: result.stderr.trim() });
        }
      }
      return previous;
    });
    this.queue = task;
    return task.then(() => undefined);
  }

  /** 目的: 保持中（期限内）の迂回対象アドレス数を返す（`GET /status`用）。 */
  bypassEntryCount(): number {
    return this.bypassSet.size();
  }

  private isBypassActive(): boolean {
    return this.lanIface !== undefined && this.settings.dns?.bypassEnabled === true;
  }

  private async syncPolicyRouting(active: boolean): Promise<void> {
    if (this.options.policyRouting === undefined) return;
    const ok = await this.options.policyRouting.sync(active);
    if (!ok) this.options.onEvent?.({ event: "bypass_routing_error", message: "迂回用の経路を設定できない（デフォルトゲートウェイを特定できない等）" });
  }

  private reconcile(): Promise<ReconcileOutcome> {
    this.hasReconciled = true;
    const reconciliation = this.queue.then(() => this.applyCurrentState());
    const observed = reconciliation.then((outcome) => {
      this.options.onReconcileResult?.({ ok: this.lastReconcileSucceeded });
      return outcome;
    }, (error: unknown) => {
      this.lastReconcileSucceeded = false;
      this.options.onReconcileResult?.({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    });
    // 失敗した reconcile の後続も実行できるよう、内部キューだけは成功状態へ戻す。
    this.queue = observed.then((outcome) => outcome, () => ({
      succeeded: false,
      applied: false,
      vpnIface: this.vpnIface,
      reconciled: true,
      teardown: undefined,
      apply: undefined,
    }));
    return observed;
  }

  private async applyCurrentState(): Promise<ReconcileOutcome> {
    const dns = this.settings.dns;
    const transparent = this.settings.transparentGatewayEnabled;
    const bypassEnabled = dns?.bypassEnabled === true;
    // 出口の形（仮想ネットワーク）は透過ゲートウェイの転送の上に作るため、その形があるときは透過ゲートウェイを有効とみなす。
    const chainExit = this.exitBridge;
    const transparentEffective = transparent || chainExit !== undefined;
    if (this.lanIface === undefined || (!transparentEffective && !bypassEnabled && dns?.redirect === undefined)) {
      // 透過ゲートウェイ・ドメイン迂回・DNSリダイレクトのいずれも不要、またはインストールスクリプト未実行等で
      // LAN側インターフェースが不明な場合は、安全に構成できない（誤ったインターフェースでの転送を避ける）ため
      // 撤去のみで終える。テーブルが存在しない（既に撤去済み）のは正常（撤去の命令は add + delete のため失敗しない）。それ以外の nft の失敗は撤去の失敗として返す
      // （規則が残っている可能性があるため、成功扱いにしない）。経路の後始末は、撤去の結果にかかわらず行う。
      const teardown = await this.runNft(buildTeardownScript());
      this.bypassSet.clear();
      await this.syncPolicyRouting(false);
      // 起動に失敗した（終了コード -1）場合は、文言に関わらず失敗とする。
      const torndown = teardown.exitCode === 0 || (teardown.exitCode !== -1 && isTargetTableAbsent(teardown.stderr));
      this.lastReconcileSucceeded = torndown;
      return { succeeded: torndown, applied: false, vpnIface: this.vpnIface, reconciled: true, teardown, apply: undefined };
    }
    if (!bypassEnabled) this.bypassSet.clear();

    // 再接続・国変更・設定変更のいずれでも、旧ルールが残ったまま新ルールが重複しないよう、毎回テーブル全体を
    // 組み立て直す。
    // 撤去と適用は1回のnft呼び出し内の原子的な置換（ruleset.ts参照）で行い、フィルタ不在の瞬間を作らない。
    // 出口の形は VPN トンネルの規則と併用しない（ruleset.ts）。
    const script = buildGatewayRuleset({
      lanIface: this.lanIface,
      wanIface: this.wanIface ?? this.lanIface,
      vpnIface: chainExit === undefined ? this.vpnIface : undefined,
      killSwitch: this.settings.killSwitch,
      transparentGateway: transparentEffective,
      // 再構成で失われないよう、保持中の迂回対象を新しいテーブルへ同時に入れる（原子的な置換）。
      bypass: bypassEnabled ? { entries: this.bypassSet.live(), explicitProxyUid: this.options.explicitProxyUid } : undefined,
      dnsRedirect: dns?.redirect,
      exitBridge: chainExit,
    });
    const apply = await this.runNft(script);
    this.lastReconcileSucceeded = apply.exitCode === 0;
    await this.syncPolicyRouting(bypassEnabled);
    return {
      succeeded: apply.exitCode === 0,
      applied: apply.exitCode === 0,
      vpnIface: this.vpnIface,
      reconciled: true,
      teardown: undefined,
      apply,
    };
  }
}
