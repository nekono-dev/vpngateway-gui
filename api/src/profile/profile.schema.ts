// 責務: 管理者向け設定「VPNクライアント操作プロファイル」JSONのTypeBoxスキーマ定義。
// argv配列ベースで保持し、シェル文字列は扱わない。プロバイダごとの機能差・プラン制限・出力の書式もここ（データ）で表現し、
// コード側にプロバイダ固有の既定値を持たない（ベンダー固有になりうる項目は必須にする）。

import { Type, type Static } from "@sinclair/typebox";
import { OPERATION_KEYS } from "../capabilities/operations.js";

// 許可値の出典。
// - "locations": 直前に`listLocations`アクションで取得した接続先から導出した値のみ許可する（Phase 8。
//   許可値は実行時に決まるため、resolveArgvの呼び出し元が渡す）。
// - "input": 利用者入力を`pattern`のみで検証して使う（Phase 9。ログインのユーザー名。許可値の列挙が意味を持たない入力用）。
// - "secret": 秘密の入力（Phase 12。パスワード・2FAコード）。`pattern`のみで検証し、argvには置けず、標準入力（`stdin`）にだけ使う。
export const PlaceholderDefSchema = Type.Object({
  pattern: Type.String(),
  source: Type.Union([Type.Literal("locations"), Type.Literal("input"), Type.Literal("secret")]),
  // `source: "secret"`のとき、値が未指定・空ならその値を使う標準入力の行を出さない（2段階認証コード等）。
  optional: Type.Optional(Type.Boolean()),
});

export const ActionDefSchema = Type.Object({
  argv: Type.Array(Type.String()),
  placeholders: Type.Record(Type.String(), PlaceholderDefSchema),
  timeoutMs: Type.Number(),
  // 設定されている場合、プロセスの終了を待たずstdoutがこの正規表現(文字列)に一致した時点で応答し、
  // プロセス自体はプロキシ側でバックグラウンド実行を継続させる。
  // ログイン代行（`login`アクション）のように、ブラウザでの認証完了まで数分かかる長時間プロセスに対応するための拡張点
  completionPattern: Type.Optional(Type.String()),
  // コマンドが失敗したとき、標準出力・標準エラーがこの正規表現に一致すればプラン制限による失敗とみなす
  // （Phase 9。403 operation_restrictedで通知し、対応するオペレーションを制限として学習する）。
  restrictedPattern: Type.Optional(Type.String()),
  // 終了コードが0以外でも、標準出力・標準エラーがこの正規表現に一致すれば成功とみなす。
  // 成功しても非ゼロの終了コードを返すCLIの操作向け。
  successPattern: Type.Optional(Type.String()),
  // 子プロセスの標準入力へ渡す行のテンプレート（Phase 12。`login`の入力型で使う）。各要素は固定の文字列か、
  // `source: "secret"`のプレースホルダー（例 "%PASSWORD%"）。各行の末尾に改行を付けて連結する。
  stdin: Type.Optional(Type.Array(Type.String())),
});
export type ActionDef = Static<typeof ActionDefSchema>;

// `listLocations`アクション。出力表の列名と、接続時の指定名の出典を指定する（Phase 9。Phase 12で既定値を廃止し必須にした）。
export const ListLocationsActionDefSchema = Type.Composite([
  ActionDefSchema,
  Type.Object({
    // 出力表のヘッダ行に現れる列名。`iso`・`country`は必須、`city`・`ping`は省略可。
    table: Type.Object({
      iso: Type.String(),
      country: Type.String(),
      city: Type.Optional(Type.String()),
      ping: Type.Optional(Type.String()),
    }),
    // `%LOCATION%`へ代入する接続時の指定名。`from`は出典（"city"=都市名／"iso"=ISO国コード）、
    // `stripPattern`は指定名から取り除く部分の正規表現（表示にだけ付く注記の除去等。省略時は加工しない）。
    connectName: Type.Object({
      from: Type.Union([Type.Literal("city"), Type.Literal("iso")]),
      stripPattern: Type.Optional(Type.String()),
    }),
  }),
]);
export type ListLocationsActionDef = Static<typeof ListLocationsActionDefSchema>;

// 国ごとの都市一覧取得。国コードをLOCATIONプレースホルダーとして渡し、表の都市名・機能列を宣言する。
export const ListCitiesActionDefSchema = Type.Composite([
  ActionDefSchema,
  Type.Object({
    table: Type.Object({ city: Type.String(), features: Type.String() }),
  }),
]);
export type ListCitiesActionDef = Static<typeof ListCitiesActionDefSchema>;

// CLIが管理するサーバ一覧キャッシュの項目名（読み取り専用）。
export const ServerCatalogSchema = Type.Object({
  file: Type.String({ minLength: 1 }),
  list: Type.String({ minLength: 1 }),
  name: Type.String({ minLength: 1 }),
  country: Type.String({ minLength: 1 }),
  city: Type.String({ minLength: 1 }),
  tier: Type.String({ minLength: 1 }),
  features: Type.String({ minLength: 1 }),
  status: Type.String({ minLength: 1 }),
  score: Type.String({ minLength: 1 }),
  load: Type.String({ minLength: 1 }),
});
export type ServerCatalog = Static<typeof ServerCatalogSchema>;

// 接続先IDを接続引数へ解決するプロバイダー固有の規則。
export const LocationTargetSchema = Type.Object({
  city: Type.Union([Type.Literal("fastestServer"), Type.Literal("cityName")]),
  unavailableFavorite: Type.Union([Type.Literal("countryFallback"), Type.Literal("error")]),
  fallbackProvider: Type.Optional(Type.String()),
  errorProvider: Type.Optional(Type.String()),
});
export type LocationTargetDef = Static<typeof LocationTargetSchema>;

// 契約プランの定義。`account`の出力が`pattern`に一致したときそのプランと判定し、`restricts`のオペレーションを制限する。
export const PlanDefSchema = Type.Object({
  id: Type.String(),
  label: Type.String(),
  pattern: Type.String(),
  restricts: Type.Array(Type.Union(OPERATION_KEYS.map((key) => Type.Literal(key)))),
  // 制限理由として画面に出す文。省略時は「現在のプラン（<label>）では利用できません」。
  restrictionMessage: Type.Optional(Type.String()),
  // このプランで接続できる接続先（国・都市）の参考一覧の出典（Phase 14）。CLIが接続先を指定させないプランでも、
  // 「自動接続でどこへ繋がりうるか」を画面に出すため、CLIがキャッシュしたサーバ一覧（JSON）を宣言に従って読む。
  availableLocations: Type.Optional(
    Type.Object({
      // `<PROVIDER_CACHE_DIR>/<ベンダーID>/`からの相対パス。
      file: Type.String({ minLength: 1 }),
      // サーバの配列を持つ最上位のキー、各サーバの国コード・都市名の項目名。
      list: Type.String({ minLength: 1 }),
      country: Type.String({ minLength: 1 }),
      city: Type.Optional(Type.String({ minLength: 1 })),
      // 当該プランで使えるサーバの条件（全て満たすもの）。
      where: Type.Optional(
        Type.Array(Type.Object({ field: Type.String({ minLength: 1 }), equals: Type.Union([Type.String(), Type.Number()]) })),
      ),
      // 国コードの読み替え（ISO 3166-1と異なる独自コードの名称解決用）。
      countryAliases: Type.Optional(Type.Record(Type.String(), Type.String())),
    }),
  ),
  // このプランの利用者向け補足情報（例: 今月分の残りデータ通信量）の出典（Phase 13）。`account`の出力に対して
  // `pattern`を評価し、一致すれば第1キャプチャをそのまま`SessionInfo.plan.usageNote`として表示する
  // （意味の解釈・数値変換はしない）。
  usageNote: Type.Optional(
    Type.Object({
      pattern: Type.String({ minLength: 1 }),
    }),
  ),
});
export type PlanDef = Static<typeof PlanDefSchema>;

// `account`アクション。ログイン状態・プランを判定する副作用のない読み取り専用コマンド
export const AccountActionDefSchema = Type.Composite([
  ActionDefSchema,
  Type.Object({
    // 出力（終了コードを問わない）がこれに一致すれば未ログイン。
    notLoggedInPattern: Type.Optional(Type.String()),
    plans: Type.Array(PlanDefSchema),
    // どの`plans`にも一致しなかったときのプラン。
    defaultPlan: Type.Object({ id: Type.String(), label: Type.String() }),
  }),
]);
export type AccountActionDef = Static<typeof AccountActionDefSchema>;

// "json"は`status`・`country`を持つ内部規約（モックCLI用）、"text"は人間可読なテキスト出力を`output`の正規表現で解釈する。
export const OutputFormatSchema = Type.Union([Type.Literal("json"), Type.Literal("text")]);

// ログイン方式。"deviceUrl"=`login`が認証URLを出力し、ブラウザでの認証完了を待つ、
// "credentials"=ユーザー名・パスワード（・2FAコード）の入力型（`login.stdin`で標準入力の書式を宣言する）。
export const LoginMethodSchema = Type.Union([Type.Literal("deviceUrl"), Type.Literal("credentials")]);
export type LoginMethod = Static<typeof LoginMethodSchema>;

// 段の選び方の宣言（多段接続）。プロバイダごとに、候補の値（列・キャッシュの項目）と最小化の向きを宣言する。
// "listLocations"＝接続先一覧の列（例: ping）から値を取る。"cacheFile"＝CLIがキャッシュしたサーバ一覧（JSON）の項目から値を取る。
// 対象の値は最小のものを選ぶ（direction は "min" のみ）。
export const HopSelectionSchema = Type.Union([
  Type.Object(
    {
      source: Type.Literal("listLocations"),
      value: Type.String({ minLength: 1 }),
      direction: Type.Literal("min"),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      source: Type.Literal("cacheFile"),
      value: Type.String({ minLength: 1 }),
      direction: Type.Literal("min"),
      // `<PROVIDER_CACHE_DIR>/<ベンダーID>/`からの相対パス（availableLocationsと同じ規約）。
      file: Type.String({ minLength: 1 }),
      // サーバの配列を持つ最上位のキー、国コード・都市名の項目名（availableLocationsと同じ意味）。
      list: Type.String({ minLength: 1 }),
      country: Type.String({ minLength: 1 }),
      city: Type.Optional(Type.String({ minLength: 1 })),
    },
    { additionalProperties: false },
  ),
]);
export type HopSelection = Static<typeof HopSelectionSchema>;

// 段コンテナの実行環境の宣言（多段接続）。常駐処理は依頼の内容ではなく、ホストに導入したこの宣言からイメージ・保存領域・装置を読む。
// 保存領域の名前は、ベンダーの compose が宣言する名前（プロジェクト名の接頭辞を含まない）。
export const SlotVolumeSchema = Type.Object(
  {
    // 保存領域の名前（英数字で始まり、英数字・`_`・`.`・`-`のみ）。
    name: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$", maxLength: 128 }),
    // コンテナ内の場所（絶対パス。改行・制御文字を含まない）。
    path: Type.String({ pattern: "^/[^\\u0000-\\u001f\\u007f]*$", maxLength: 255 }),
  },
  { additionalProperties: false },
);
export type SlotVolume = Static<typeof SlotVolumeSchema>;

// イメージ参照（Docker の参照の形）の部品。
// - レジストリ: 任意。`host[:port]/` の形（host は `.` 区切りの英数字とハイフン）。
// - リポジトリ名: `/` 区切りの各要素が小文字英数字で、要素内の区切りは `.` `_` `__` `-`（連続する `-` 可）のみ。
//   各要素は英数字で始まり終わり、空要素を含まない。
// - タグ: 任意。`:` に続けて `[\w][\w.-]{0,127}`。
const IMAGE_DOMAIN_COMPONENT = "[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?";
const IMAGE_PATH_COMPONENT = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
const IMAGE_REFERENCE_PATTERN =
  `^(?:${IMAGE_DOMAIN_COMPONENT}(?:\\.${IMAGE_DOMAIN_COMPONENT})*(?::[0-9]+)?/)?` +
  `${IMAGE_PATH_COMPONENT}(?:/${IMAGE_PATH_COMPONENT})*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?$`;

export const SlotRuntimeSchema = Type.Object(
  {
    // 段コンテナのイメージ名（Docker の参照の形。任意のレジストリ host[:port]・リポジトリ名・任意のタグ。上の部品を参照）。
    image: Type.String({ pattern: IMAGE_REFERENCE_PATTERN, maxLength: 255 }),
    // 段コンテナに付ける保存領域（名前と場所の組）。ログインの保持に使う。空配列を許す。
    volumes: Type.Array(SlotVolumeSchema),
    // 一覧キャッシュを置くコンテナ内の場所（絶対パス）。キャッシュの無いベンダーは省略する。
    cacheDir: Type.Optional(Type.String({ pattern: "^/[^\\u0000-\\u001f\\u007f]*$", maxLength: 255 })),
    // 段コンテナに渡す装置（ホストの `/dev` 配下の絶対パス）。`..` を含まない。空配列を許す。
    devices: Type.Array(Type.String({ pattern: "^/dev/(?!.*\\.\\.)[A-Za-z0-9_][A-Za-z0-9_./-]*$", maxLength: 255 })),
  },
  { additionalProperties: false },
);
export type SlotRuntime = Static<typeof SlotRuntimeSchema>;

export const VendorProfileSchema = Type.Object({
  vendor: Type.String(),
  // 画面に出すベンダー名（Phase 11）。省略時は`vendor`。
  displayName: Type.Optional(Type.String()),
  binary: Type.String(),
  outputFormat: OutputFormatSchema,
  // Phase 12で必須（既定なし）。
  loginMethod: LoginMethodSchema,
  // 接続状態のテキスト出力の解釈（Phase 9・12）。`outputFormat: "text"`のとき、両方とも必須（validateProfileで検証する）。
  output: Type.Optional(
    Type.Object({
      // 標準出力が一致すれば接続中と判定する正規表現（フラグi）。
      connectedPattern: Type.Optional(Type.String()),
      // 接続先（表示名）を取り出す正規表現（フラグim。第1キャプチャが接続先）。
      locationPattern: Type.Optional(Type.String()),
    }),
  ),
  // プロバイダの機能対応（Phase 9。省略時はtrue）。falseなら該当オペレーションを`unsupported`として扱う。
  features: Type.Optional(
    Type.Object({
      changeLocation: Type.Optional(Type.Boolean()),
      locationPing: Type.Optional(Type.Boolean()),
    }),
  ),
  // 多段接続で段の接続先を選ぶ規則（省略可。多段接続に使うプロバイダは必須。計画の段階で判定する）。
  hopSelection: Type.Optional(HopSelectionSchema),
  // 段コンテナの実行環境（多段接続。省略可。多段接続に使うプロバイダは必須。段を準備する段階で判定する）。
  slotRuntime: Type.Optional(SlotRuntimeSchema),
  // ベンダーの国コードを、同梱データ（ISO 3166-1 alpha-2 や ADM0_A3）の国の識別キーへ読み替える対応（任意）。
  // 距離の注釈と参考一覧の名称解決が、この共通の対応を使う。
  countryAliases: Type.Optional(Type.Record(Type.String(), Type.String())),
  // 都市・サーバ解決に使うCLI管理キャッシュの書式（対応しないプロバイダでは省略）。
  serverCatalog: Type.Optional(ServerCatalogSchema),
  locationTarget: Type.Optional(LocationTargetSchema),
  actions: Type.Object({
    // 接続先を指定する接続（`%LOCATION%`を含む）。`listLocations`と組で`connectToLocation`になる。
    // Phase 9で省略可に変更（`connectAuto`のみのプロバイダに対応）。
    connect: Type.Optional(ActionDefSchema),
    // 接続先を指定しない接続（プロバイダが最速・既定のサーバを選ぶ。Phase 9で追加）。
    connectAuto: Type.Optional(ActionDefSchema),
    disconnect: ActionDefSchema,
    status: ActionDefSchema,
    // ログイン代行（`POST /v1/session`）用アクション。Phase 2で追加、Phase 9で省略可に変更。
    login: Type.Optional(ActionDefSchema),
    // ログアウト（`DELETE /v1/session`）用アクション（Phase 9で追加）。
    logout: Type.Optional(ActionDefSchema),
    // 接続先一覧（`list-locations`）の取得アクション。Phase 8で追加（静的な`countries`一覧を廃止した代わり）、
    // Phase 9で省略可に変更。
    listLocations: Type.Optional(ListLocationsActionDefSchema),
    // 国ごとの都市一覧を取得するアクション。
    listCities: Type.Optional(ListCitiesActionDefSchema),
    // ログイン状態・プランの判定（Phase 9で追加）。
    account: Type.Optional(AccountActionDefSchema),
  }),
});
export type VendorProfile = Static<typeof VendorProfileSchema>;
