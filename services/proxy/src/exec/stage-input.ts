// 責務: 段コンテナの通信サイズ（MTU・ping）とキャッシュ読み取りの要求の値を、API 由来として 1 か所で検査する。型・範囲・形式を見て、外部コマンドの引数やパスへ渡せる値だけを返す。

// トンネルの MTU の範囲（design の PathMtu。1280 は測れないときの値、1500 は測定の上限）。
export const MTU_MIN = 1280;
export const MTU_MAX = 1500;
// ping の大きさ（ペイロード）の範囲。IP と ICMP のヘッダ 28 バイトを除いた値。
export const PROBE_PAYLOAD_MIN = MTU_MIN - 28;
export const PROBE_PAYLOAD_MAX = MTU_MAX - 28;
// 分割禁止の ping の宛先。暫定。design の Q1（外部の DNS の初期値 1.1.1.1）の決定に合わせて変える。
export const PROBE_DESTINATION = "1.1.1.1";
// キャッシュの読み取りのパス（置き場からの相対パス）の長さの上限。
export const CACHE_PATH_MAX_LENGTH = 256;
// 区切りの名前の形式。先頭は英数字（`.`・`..`・`-` 始まり・隠し名を拒否する）。
const CACHE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
// 宣言された置き場の長さの上限と、制御文字を含まない絶対パスの形式。
const CACHE_ROOT_MAX_LENGTH = 1024;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

// 本文の項目の検査（キーの集合が一致し、値は JSON の値型と範囲で判定する）。
function hasOnlyKeys(body: unknown, keys: readonly string[]): body is Record<string, unknown> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
  const actual = Object.keys(body);
  return actual.length === keys.length && keys.every((key) => actual.includes(key));
}

// JSON の整数（安全な範囲の数値。小数・文字列・配列・NaN を拒否する）。
function isSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

/**
 * 目的: MTU の設定の本文（{ mtu }）を検査し、MTU の値を取り出す。
 * 入力: value（JSON.parse の結果。任意の値）。
 * 出力: 1280〜1500 の整数なら値。形式・範囲が違えば undefined。
 */
export function parseMtuRequest(value: unknown): number | undefined {
  if (!hasOnlyKeys(value, ["mtu"])) return undefined;
  const mtu = value.mtu;
  if (!isSafeInteger(mtu) || mtu < MTU_MIN || mtu > MTU_MAX) return undefined;
  return mtu;
}

/**
 * 目的: 分割禁止の ping の本文（{ payload }）を検査し、ping の大きさを取り出す。宛先は本文から受け取らない（固定の宛先）。
 * 入力: value（任意の値）。
 * 出力: 1252〜1472 の整数なら値。形式・範囲が違えば undefined。
 */
export function parseMtuProbeRequest(value: unknown): number | undefined {
  if (!hasOnlyKeys(value, ["payload"])) return undefined;
  const payload = value.payload;
  if (!isSafeInteger(payload) || payload < PROBE_PAYLOAD_MIN || payload > PROBE_PAYLOAD_MAX) return undefined;
  return payload;
}

/**
 * 目的: キャッシュ読み取りの本文（{ path }）を検査し、置き場からの相対パスを取り出す。`/`・`..`・`.`・空の区切り・空白・記号を拒否する。
 * 入力: value（任意の値）。
 * 出力: 形式が正しい相対パス。違えば undefined。
 * 例: parseCacheRequest({ path: "VPN/serverlist.json" }) // => "VPN/serverlist.json"
 */
export function parseCacheRequest(value: unknown): string | undefined {
  if (!hasOnlyKeys(value, ["path"])) return undefined;
  const path = value.path;
  if (typeof path !== "string" || path.length === 0 || path.length > CACHE_PATH_MAX_LENGTH) return undefined;
  const segments = path.split("/");
  if (segments.some((segment) => !CACHE_SEGMENT.test(segment))) return undefined;
  return path;
}

/**
 * 目的: 宣言された一覧キャッシュの置き場（環境変数 STAGE_CACHE_DIR）を検査する。絶対パスで、制御文字を含まないものだけを受け付ける。
 * 入力: value（環境変数の値。未設定は undefined）。
 * 出力: 使える置き場。宣言がない・形式が違う場合は undefined（読み取りを拒否する）。
 */
export function parseCacheRoot(value: string | undefined): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > CACHE_ROOT_MAX_LENGTH) return undefined;
  if (!value.startsWith("/") || CONTROL_CHARACTERS.test(value)) return undefined;
  return value;
}
