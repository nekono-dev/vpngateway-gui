// 責務: 接続状態・接続操作に関するリクエスト/レスポンスのTypeBoxスキーマ定義。
// このスキーマがそのまま実装の型定義とOpenAPI仕様の唯一の情報源になる。

import { Type, type Static } from "@sinclair/typebox";
import { LOCATION_ID_PATTERN } from "../locations/location-id.js";

export const ConnectionStatusSchema = Type.Object({
  status: Type.Union([Type.Literal("connected"), Type.Literal("disconnected")]),
  // 接続時に要求した国コード（例: "jp"）。APIが接続成功時に永続化した値で、接続先が変わっていれば返さない。
  country: Type.Optional(Type.String()),
  // 実CLIが報告する接続先（都市名。例: "TOKYO"）。国コードとは別に、実際の接続先を示す。
  location: Type.Optional(Type.String()),
  // 接続時に要求した接続先のID（例: "jp-tokyo"。`GET /v1/connection/locations`の`id`）。`country`と同様、
  // APIが保存した値で、接続先が変わっていれば返さない。Web UIが「現在の接続先」を特定するために使う。
  locationId: Type.Optional(Type.String()),
});
export type ConnectionStatus = Static<typeof ConnectionStatusSchema>;

export const ConnectionPutBodySchema = Type.Object({
  connect: Type.Boolean(),
  // 接続先のID（都市単位の ID。GET /v1/connection/locations/:country/cities の id）。
  // 省略して connect=true にすると、提供元が接続先を指定しない接続（自動）に対応するときだけ接続する。非対応の提供元では拒否される。
  // 接続中に別の ID で呼ぶと接続先を変更する。
  locationId: Type.Optional(
    Type.String({
      pattern: LOCATION_ID_PATTERN,
      description:
        "接続先のID（都市単位。GET /v1/connection/locations/:country/cities の id）。省略して connect=true にすると、提供元が接続先を指定しない接続に対応するときだけ接続する（非対応の提供元では拒否される）。接続中に別の ID で呼ぶと接続先を変更する。",
    }),
  ),
});
export type ConnectionPutBody = Static<typeof ConnectionPutBodySchema>;

export const ErrorResponseSchema = Type.Object({
  error: Type.String(),
  message: Type.Optional(Type.String()),
  protectionModeMismatch: Type.Optional(Type.Boolean()),
  exitCode: Type.Optional(Type.Number()),
  stderr: Type.Optional(Type.String()),
  // 経路の失敗の段の位置（入口が 1、出口が最後）。多段の経路の失敗のときだけ付く。
  position: Type.Optional(Type.Integer({ minimum: 1 })),
});

export const GatewayProtectionMismatchResponseSchema = Type.Object({
  error: Type.Literal("gateway_protection_mismatch"),
  message: Type.Optional(Type.String()),
  protectionModeMismatch: Type.Literal(true),
});
