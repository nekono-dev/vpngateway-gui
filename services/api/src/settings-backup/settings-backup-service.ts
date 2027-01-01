// 責務: 設定の書き出し（各保存先からの収集）と読み込み（全項目の検査・差分の作成・反映）。HTTP の扱いはルートに任せる。

import { getGeoIndex } from "../geo/geo-index.js";
import { readCityTab, saveCityTab } from "../locations/city-tab-store.js";
import { assertFavoriteLocations, readFavoriteLocations, replaceFavoriteLocations, type FavoriteLocation } from "../locations/favorite-locations-store.js";
import { readLastLocationId, saveLastLocationId } from "../locations/last-location-store.js";
import { clearSavedUserCountry, readSavedUserCountry, saveUserCountry } from "../locations/user-location-store.js";
import { assertSavedRoutes, readSavedRoutes, replaceSavedRoutes } from "../multihop/saved-routes-store.js";
import { findProvider, getProviders } from "../providers/provider-registry.js";
import { UserSettingsSchema, type UserSettings, type UserSettingsPatch } from "../schemas/settings.js";
import { BACKUP_FORMAT, BACKUP_VERSION, type SettingsBackup, type SettingsBackupResult } from "../schemas/settings-backup.js";
import type { ThemePreference } from "../schemas/ui-preferences.js";
import { applySettingsPatch } from "../settings/apply-settings.js";
import { getSettings, prepareSettingsUpdate } from "../settings/settings-store.js";
import { getUiPreferences, updateUiPreferences } from "../ui-preferences/ui-preferences-store.js";

export class SettingsBackupError extends Error {}

const SETTING_LABELS: Record<keyof UserSettings, string> = {
  killSwitch: "Kill Switch",
  killSwitchExitFallback: "多段でつながらないとき出口だけでつなぐ",
  killSwitchAnyVpn: "VPN を1段でも通れば通信を通す",
  excludedDomains: "迂回ドメイン",
  transparentGatewayEnabled: "透過ゲートウェイモード",
  explicitProxyEnabled: "明示的プロキシモード",
  explicitProxyAllowedCidrs: "明示的プロキシの許可CIDR",
  dnsRelayEnabled: "DNS中継",
  dnsUpstreamUrl: "自宅DNSサーバのURL",
  dnsUpstreamCaPem: "自宅DNSサーバのCA証明書",
  dnsFailureMode: "自宅DNSサーバが応答しないとき",
  dnsFallbackServers: "公開DNS",
  dnsClientNameServers: "クライアント名の取得先",
  dnsRedirectEnabled: "DNSリダイレクト",
  dnsRedirectExcludedCidrs: "DNSリダイレクトの除外",
  verifyEchoUrl: "IP確認サービスのURL",
};
const SETTING_KEYS = Object.keys(UserSettingsSchema.properties) as (keyof UserSettings)[];
const THEME_LABELS: Record<ThemePreference, string> = { system: "OSの設定に合わせる", light: "ライト", dark: "ダーク" };

/** 目的: 現在の設定を 1 つのファイルの内容にまとめる。ログイン情報・管理者アカウント・接続ログは含めない。 */
export function exportSettingsBackup(now: Date = new Date()): SettingsBackup {
  const userCountry = readSavedUserCountry();
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: now.toISOString(),
    settings: getSettings(),
    theme: getUiPreferences().theme,
    ...(userCountry === undefined ? {} : { userCountry }),
    providers: getProviders().map(({ id }) => {
      const lastLocationId = readLastLocationId(id);
      return { id, favorites: readFavoriteLocations(id), ...(lastLocationId === undefined ? {} : { lastLocationId }), cityTab: readCityTab(id) };
    }),
    savedRoutes: readSavedRoutes(),
  };
}

/** 設定の値を、変更点の一覧に出す短い文字列にする。一覧・証明書は中身ではなく件数・有無で示す。 */
function describeSetting(key: keyof UserSettings, value: UserSettings[keyof UserSettings]): string {
  if (typeof value === "boolean") return value ? "有効" : "無効";
  if (Array.isArray(value)) return `${value.length}件`;
  if (key === "dnsUpstreamCaPem") return value === "" ? "なし" : "あり";
  if (key === "dnsFailureMode") return value === "fallback" ? "公開DNSへ切り替える" : "名前解決を止める";
  return value === "" ? "なし" : value;
}

/** ファイルの設定のうち、このサーバが知っている項目だけを取り出す。 */
function knownSettings(settings: UserSettingsPatch): UserSettingsPatch {
  return Object.fromEntries(SETTING_KEYS.filter((key) => settings[key] !== undefined).map((key) => [key, settings[key]]));
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * 目的: 読み込むファイルの全項目を検査し、読み込むと変わる項目を返す（何も書き込まない）。
 * 入力: backup(スキーマの検査を通ったファイルの内容)。
 * 出力: 変わる項目と、このサーバで有効でないため読み込まないベンダーのID。
 * 失敗時の方針: 設定の不正は SettingsValidationError、お気に入りの不正は FavoriteLocationsError、その他は SettingsBackupError を投げる。
 */
export function checkSettingsBackup(backup: SettingsBackup): SettingsBackupResult {
  const ids = backup.providers.map(({ id }) => id);
  if (new Set(ids).size !== ids.length) throw new SettingsBackupError("同じベンダーが2回以上含まれています");
  if (backup.userCountry !== undefined && !getGeoIndex().hasCountry(backup.userCountry)) throw new SettingsBackupError("利用者の場所として選べない国が含まれています");

  const changes: SettingsBackupResult["changes"] = [];
  const add = (label: string, before: string, after: string): void => { changes.push({ label, before, after }); };

  const current = getSettings();
  const next = prepareSettingsUpdate(knownSettings(backup.settings));
  for (const key of SETTING_KEYS) {
    if (same(current[key], next[key])) continue;
    const [before, after] = [describeSetting(key, current[key]), describeSetting(key, next[key])];
    // 件数や有無が同じでも中身が違うときは、変わることが分かるように書き添える。
    add(SETTING_LABELS[key], before, before === after ? `${after}（内容が変わります）` : after);
  }
  const { theme } = getUiPreferences();
  if (theme !== backup.theme) add("テーマ", THEME_LABELS[theme], THEME_LABELS[backup.theme]);
  const country = readSavedUserCountry();
  if (country !== backup.userCountry) add("利用者の場所", country ?? "未設定", backup.userCountry ?? "未設定");

  const skippedProviders: string[] = [];
  for (const item of backup.providers) {
    const favorites = item.favorites as FavoriteLocation[];
    assertFavoriteLocations(favorites);
    const provider = findProvider(item.id);
    if (provider === undefined) {
      skippedProviders.push(item.id);
      continue;
    }
    const saved = readFavoriteLocations(item.id);
    if (!same(saved.map(({ id }) => id), favorites.map(({ id }) => id))) {
      add(`${provider.displayName}のお気に入り`, `${saved.length}件`, saved.length === favorites.length ? `${favorites.length}件（内容が変わります）` : `${favorites.length}件`);
    }
    const last = readLastLocationId(item.id);
    if (item.lastLocationId !== undefined && last !== item.lastLocationId) add(`${provider.displayName}の前回の接続先`, last ?? "なし", item.lastLocationId);
    const tab = readCityTab(item.id);
    const tabLabel = (value: "fastest" | "select"): string => (value === "fastest" ? "最速サーバ" : "サーバを選択");
    if (tab !== item.cityTab) add(`${provider.displayName}の都市一覧のタブ`, tabLabel(tab), tabLabel(item.cityTab));
  }
  if (backup.savedRoutes !== undefined) {
    assertSavedRoutes(backup.savedRoutes);
    const saved = readSavedRoutes();
    if (!same(saved, backup.savedRoutes)) add("保存した経路", `${saved.length}件`, saved.length === backup.savedRoutes.length ? `${saved.length}件（内容が変わります）` : `${backup.savedRoutes.length}件`);
  }
  return { changes, skippedProviders };
}

/**
 * 目的: ファイルの内容を反映する。VPN の接続・切断・ログインの状態には触れない。
 * 入力: backup(ファイルの内容), onNotifyFailure(設定の保存後のプロキシへの通知だけが失敗したときの記録)。
 * 出力: 反映した変更点と、読み込まなかったベンダー。
 * 失敗時の方針: 検査に通らなければ何も変えない。失敗しうるゲートウェイへの反映を最初に行い、失敗したら残りも変えない。
 */
export async function importSettingsBackup(backup: SettingsBackup, onNotifyFailure: (error: unknown) => void): Promise<SettingsBackupResult> {
  const result = checkSettingsBackup(backup);
  await applySettingsPatch(knownSettings(backup.settings), onNotifyFailure);
  updateUiPreferences({ theme: backup.theme });
  if (backup.userCountry === undefined) clearSavedUserCountry();
  else saveUserCountry(backup.userCountry);
  for (const item of backup.providers) {
    if (findProvider(item.id) === undefined) continue;
    replaceFavoriteLocations(item.id, item.favorites as FavoriteLocation[]);
    if (item.lastLocationId !== undefined) saveLastLocationId(item.id, item.lastLocationId);
    saveCityTab(item.id, item.cityTab);
  }
  if (backup.savedRoutes !== undefined) replaceSavedRoutes(backup.savedRoutes);
  return result;
}
