// 責務: 監査ログ（コマンド実行要求・結果の記録）のTypeBoxスキーマ定義。

import { Type, type Static } from "@sinclair/typebox";

export const AuditLogEntrySchema = Type.Object({
  timestamp: Type.String(),
  action: Type.String(),
  // 操作の対象だったベンダーID（旧形式のエントリには無い）。
  provider: Type.Optional(Type.String()),
  input: Type.Optional(Type.Unknown()),
  // 自動の処理（切断の検知・つなぎ直し・起動時の引き継ぎ）か、利用者の操作か（旧形式のエントリには無い）。
  trigger: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("manual")])),
  exitCode: Type.Optional(Type.Number()),
  error: Type.Optional(Type.String()),
});
export type AuditLogEntry = Static<typeof AuditLogEntrySchema>;

export const AuditLogResponseSchema = Type.Array(AuditLogEntrySchema);
