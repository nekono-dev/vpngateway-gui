// 責務: 透過ゲートウェイモード・Kill Switchの現在状態（ユーザ向け設定＋VPN接続インターフェース）を保持し、
// 状態変化のたびにnftablesルールセットを再構成する（撤去→再適用）。
// ルール文字列の組み立て（ruleset.ts）・nftコマンド実行（nft-client.ts）とは責務を分離し、
// 本ファイルは「いつ・どの状態で再構成するか」の調停のみを行う。

import { runNftScript, type NftResult } from "./nft-client.js";
import { BYPASS_SET_NAME, GATEWAY_TABLE_NAME, buildGatewayRuleset, buildTeardownScript, type DnsRedirectInput, type ExitBridgeInput } from "./ruleset.js";
import { BypassSet, type BypassAddressInput } from "./bypass-set.js";
import { buildExitGatewayRules } from "./multihop-rules.js";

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
  // 出口ランナーの状態。Docker inspect 等の取得処理は呼び出し側から注入する。
  exitGatewayState?: (providerId?: string) => Promise<{ connected: boolean; bridgeIface: string; address: string } | undefined>;
  runIpCommand?: (command: string) => Promise<boolean>;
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
  // Kill Switchによりforwardが遮断中（透過ゲートウェイ適用中・VPN未接続・killSwitch=true）か。
  killSwitchBlocking: boolean;
}

const DEFAULT_SETTINGS: GatewaySettings = { transparentGatewayEnabled: false, killSwitch: true };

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
  // reconcile()の呼び出しはHTTPハンドラ（/settings受信時）・監視ループ（接続状態ポーリング）・
  // コマンド実行後（/exec完了時）の複数経路から非同期に発生しうるため、nft操作の直列化に用いる。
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
  private exitState: { connected: boolean; bridgeIface: string; address: string } | undefined;
  private exitProviderId?: string;
  // 出口が仮想ネットワーク（bridge）の形。設定されていれば、既存の出口の経路（exitGatewayState）は使わず、この形を nft に反映する。
  private exitBridge: ExitBridgeInput | undefined;

  setExitProvider(providerId: string): void { this.exitProviderId = providerId; void this.refreshExitGateway(); }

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
    // APIサーバは設定を定期的に再通知する（api/src/server.ts）。前回成功した適用と同じ内容であれば、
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
   * 目的: 現在のVPN接続インターフェース名（未接続ならundefined）を更新し、変化していればnftルールを
   *      再構成する。再接続・国変更・切断検知のいずれの経路からも呼び出せる共通の入り口。
   * 入力: vpnIface(`tunnel-interface.ts`の`getEgressInterface()`が返す値)。
   * 出力: 再構成結果。変化がなければ何もせず前回の結果をそのまま返す。
   * 例: await controller.updateVpnInterface("tun0")
   */
  updateVpnInterface(vpnIface: string | undefined): Promise<ReconcileOutcome> {
    if (this.options.exitGatewayState !== undefined) return this.refreshExitGateway();
    if (vpnIface === this.vpnIface) {
      return this.queue;
    }
    this.vpnIface = vpnIface;
    return this.reconcile();
  }

  /** 出口コンテナの状態を再取得し、取得不能を含めて規則を再構成する。 */
  async refreshExitGateway(): Promise<ReconcileOutcome> {
    if (this.options.exitGatewayState === undefined) return this.queue;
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
    const killSwitchBlocking = this.settings.killSwitch && this.vpnIface === undefined;
    // フェイルオープン中（VPN未接続・killSwitch=false）のみ、実際に送出に使われるWAN側IF名を返す。
    // VPN接続中やkillSwitchによる遮断中は`wanIface`が実際の転送経路に使われていないため含めない
    // （ruleset.ts参照）。
    const wanInterface =
      this.vpnIface === undefined && !this.settings.killSwitch && this.wanIface !== undefined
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

  /**
   * 目的: ポリシールーティングを現状に合わせ直す（接続監視ごとに呼ぶ。VPN接続でメインテーブルが書き換わった後や、
   *      ゲートウェイの変化への追従）。迂回が無効なら何もしない。
   */
  async refreshPolicyRouting(): Promise<void> {
    if (!this.isBypassActive()) return;
    await this.syncPolicyRouting(true);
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
    const reconciliation = this.queue.then(async () => {
      // 出口の形を指定しているときは、既存の出口の経路の状態を取得しない（形は setExitBridge の値だけで決まる）。
      if (this.options.exitGatewayState !== undefined && this.exitBridge === undefined) {
        try { this.exitState = await this.options.exitGatewayState(this.exitProviderId); }
        catch { this.exitState = undefined; }
      }
      return this.applyCurrentState();
    });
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
      // 撤去のみで終える。テーブルが存在しない場合nftはエラー終了しうるが、撤去が目的のため結果は無視する。
      const teardown = await this.runNft(buildTeardownScript());
      this.bypassSet.clear();
      await this.syncPolicyRouting(false);
      this.lastReconcileSucceeded = true;
      return { succeeded: true, applied: false, vpnIface: this.vpnIface, reconciled: true, teardown, apply: undefined };
    }
    if (!bypassEnabled) this.bypassSet.clear();

    // 再接続・国変更・設定変更のいずれでも、旧ルールが残ったまま新ルールが重複しないよう、毎回テーブル全体を
    // 組み立て直す。
    // 撤去と適用は1回のnft呼び出し内の原子的な置換（ruleset.ts参照）で行い、フィルタ不在の瞬間を作らない。
    // 出口の形があれば、旧形式の出口の経路（exitRules）は足さない。出口の形は VPN トンネルの規則と併用しない（ruleset.ts）。
    const exitManaged = chainExit === undefined && this.options.exitGatewayState !== undefined;
    const baseScript = buildGatewayRuleset({
      lanIface: this.lanIface,
      wanIface: this.wanIface ?? this.lanIface,
      vpnIface: chainExit === undefined ? this.vpnIface : undefined,
      killSwitch: this.settings.killSwitch,
      transparentGateway: chainExit !== undefined ? true : exitManaged ? false : transparent,
      // 再構成で失われないよう、保持中の迂回対象を新しいテーブルへ同時に入れる（原子的な置換）。
      bypass: bypassEnabled ? { entries: this.bypassSet.live(), explicitProxyUid: this.options.explicitProxyUid } : undefined,
      dnsRedirect: dns?.redirect,
      exitBridge: chainExit,
    });
    const exitState = this.exitState;
    const exitRules = exitManaged && this.lanIface !== undefined
      ? buildExitGatewayRules({
          lanIface: this.lanIface,
          exitBridgeIface: exitState?.bridgeIface ?? "br-blocked",
          exitContainerAddress: exitState?.address ?? "0.0.0.0",
          blocked: !transparent || exitState?.connected !== true,
        })
      : undefined;
    const script = exitRules === undefined ? baseScript : `${baseScript}${exitRules.nftRules}`;
    const apply = await this.runNft(script);
    if (apply.exitCode === 0 && exitRules !== undefined && exitState?.connected === true && this.options.runIpCommand !== undefined) {
      for (const command of exitRules.ipCommands) {
        if (!(await this.options.runIpCommand(command))) {
          this.lastReconcileSucceeded = false;
          return { succeeded: false, applied: false, vpnIface: undefined, reconciled: true, teardown: undefined, apply };
        }
      }
    }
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
