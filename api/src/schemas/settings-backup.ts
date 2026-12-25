// 責務: 設定の書き出し・読み込み（`/v1/settings-backup`）のファイル形式と応答のTypeBoxスキーマ定義。
// ファイルには VPN のログイン情報・管理者アカウント・接続ログを含めない。

import { Type, type Static } from "@sinclair/typebox";
import { LOCATION_ID_PATTERN } from "../locations/location-id.js";
import { CityTabSchema, FavoriteItemRequestSchema } from "./location.js";
import { SavedRoutesSchema } from "./saved-routes.js";
import { UserSettingsPatchSchema } from "./settings.js";
import { ThemePreferenceSchema } from "./ui-preferences.js";

export const BACKUP_FORMAT = "vpngateway-gui-settings";
export const BACKUP_VERSION = 1;

const ProviderBackupSchema = Type.Object({
  // ベンダーのID。このサーバで有効でないベンダーの分は読み込まない。
  id: Type.String({ pattern: "^[a-z][a-z0-9]{0,31}$" }),
  favorites: Type.Array(FavoriteItemRequestSchema, { maxItems: 200 }),
  lastLocationId: Type.Optional(Type.String({ pattern: LOCATION_ID_PATTERN })),
  cityTab: CityTabSchema,
});

export const SettingsBackupSchema = Type.Object({
  format: Type.Literal(BACKUP_FORMAT),
  version: Type.Literal(BACKUP_VERSION),
  exportedAt: Type.String({ maxLength: 64 }),
  // 運用設定。無い項目は、読み込み先の今の値を残す。
  settings: UserSettingsPatchSchema,
  theme: ThemePreferenceSchema,
  // 利用者の場所（国コード）。書き出し元で未保存なら無い。
  userCountry: Type.Optional(Type.String({ pattern: "^[A-Z]{2,3}$" })),
  providers: Type.Array(ProviderBackupSchema, { maxItems: 32 }),
  // 名前を付けて保存した多段の経路。無いファイルは、読み込み先の今の経路を残す。
  savedRoutes: Type.Optional(SavedRoutesSchema),
});
export type SettingsBackup = Static<typeof SettingsBackupSchema>;

// 読み込みで変わる項目と、読み込まない（有効でない）ベンダー。
export const SettingsBackupResultSchema = Type.Object({
  changes: Type.Array(Type.Object({ label: Type.String(), before: Type.String(), after: Type.String() })),
  skippedProviders: Type.Array(Type.String()),
});
export type SettingsBackupResult = Static<typeof SettingsBackupResultSchema>;
