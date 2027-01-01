// 責務: ユーザ向け設定（Web UIから変更可能な運用設定）のTypeBoxスキーマ定義。

import { Type, type Static } from "@sinclair/typebox";

export const UserSettingsSchema = Type.Object({
  killSwitch: Type.Boolean(),
  // Kill Switch が有効なとき、多段でつながらなければ出口だけでつなぐか（出口もつながらなければ遮断する）。killSwitch が無効なら使わない。
  killSwitchExitFallback: Type.Boolean(),
  // Kill Switch が有効なとき、VPN を 1 段でも通れば通信を通すか（切れていない段から出す）。killSwitch が無効なら使わない。有効なら killSwitchExitFallback より優先する。
  killSwitchAnyVpn: Type.Boolean(),
  excludedDomains: Type.Array(Type.String()),
  transparentGatewayEnabled: Type.Boolean(),
  explicitProxyEnabled: Type.Boolean(),
  explicitProxyAllowedCidrs: Type.Array(Type.String()),
  // DNS中継・ドメイン迂回。
  dnsRelayEnabled: Type.Boolean(),
  dnsUpstreamUrl: Type.String(),
  dnsUpstreamCaPem: Type.String(),
  dnsFailureMode: Type.Union([Type.Literal("failClosed"), Type.Literal("fallback")]),
  dnsFallbackServers: Type.Array(Type.String()),
  // クライアント名の取得先（DHCPサーバ・ルータのDNS。逆引きでクライアントの名前を得て、ClientIDにする）。
  dnsClientNameServers: Type.Array(Type.String()),
  dnsRedirectEnabled: Type.Boolean(),
  dnsRedirectExcludedCidrs: Type.Array(Type.String()),
  // 設定の動作検証で出口IPを取得するIP確認サービスのURL（ゲートウェイとブラウザの双方が使う）。
  verifyEchoUrl: Type.String(),
});
export type UserSettings = Static<typeof UserSettingsSchema>;

// PUTは部分更新を許可する（Web UIは設定ダイアログの全項目を一括送信する想定だが、
// スキーマとしては将来の部分更新にも対応できるようPartialにしておく）。
export const UserSettingsPatchSchema = Type.Partial(UserSettingsSchema);
export type UserSettingsPatch = Static<typeof UserSettingsPatchSchema>;

// 成功した通知でも applied=false は透過ゲートウェイ無効という実効状態を表す。旧proxyでは succeeded が省略される。
export const GatewaySettingsResultSchema = Type.Object({
  succeeded: Type.Optional(Type.Boolean()),
  applied: Type.Boolean(),
});
export type GatewaySettingsResult = Static<typeof GatewaySettingsResultSchema>;

export const SettingsApplyErrorResponseSchema = Type.Object({
  error: Type.Union([Type.Literal("kill_switch_not_applied"), Type.Literal("gateway_setting_not_applied")]),
});
export type SettingsApplyErrorResponse = Static<typeof SettingsApplyErrorResponseSchema>;
