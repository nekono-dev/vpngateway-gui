// 責務: CLI の出力を応答やログに出す前に、認可 URL・トークン・秘密の値らしい部分を伏せる。

/**
 * 目的: CLI の出力から、認可 URL、「名前=値」の秘密の値、長い英数字の並び（トークンらしい値）を伏せる。
 * 入力: text(CLI の出力)。
 * 出力: 伏せた文字列。該当が無ければ text のまま。
 * 例: redactCliOutput("token=abc") // => "token=[REDACTED]"
 */
export function redactCliOutput(text: string): string {
  return text
    .replace(/https?:\/\/\S+/g, "[URL]")
    .replace(/([\w-]*(?:token|secret|password|code|key)[\w-]*)\s*[=:]\s*\S+/gi, (_match, name: string) => `${name}=[REDACTED]`)
    .replace(/[A-Za-z0-9._-]{32,}/g, "[REDACTED]");
}
