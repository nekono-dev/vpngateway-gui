// 責務: 経路のデバイス API（入口の準備・一覧・ログイン操作・削除）のリクエスト・レスポンスの TypeBox スキーマ定義。

import { Type, type Static } from "@sinclair/typebox";
import { HopIdSchema } from "../multihop/chain-spec.js";

// 入口のデバイスの準備の入力。段の名前（hopId）と提供元。提供元の有効性はサービスが確かめる。
export const ChainDevicePrepareSchema = Type.Object({
  provider: Type.String({ minLength: 1, maxLength: 64 }),
  hopId: HopIdSchema,
});
export type ChainDevicePrepare = Static<typeof ChainDevicePrepareSchema>;

export const ChainDeviceParamsSchema = Type.Object({
  deviceId: Type.String({ minLength: 1, maxLength: 64 }),
});

// デバイスの識別の項目。出口の段の名前は "exit"。
export const ChainDeviceSchema = Type.Object({
  deviceId: Type.String(),
  provider: Type.String(),
  role: Type.Union([Type.Literal("exit"), Type.Literal("hop")]),
  hopId: Type.String(),
});
export type ChainDevice = Static<typeof ChainDeviceSchema>;

// 削除できたデバイスの番号。
export const ChainDeviceRemovedSchema = Type.Object({
  deviceId: Type.String(),
});
