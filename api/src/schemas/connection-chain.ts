// 責務: 多段経路 API の要求・応答を TypeBox で定義する。

import { Type, type Static } from "@sinclair/typebox";
import { ChainSpecSchema } from "../multihop/chain-spec.js";

const SelectionSchema = Type.Union([Type.Literal("random"), Type.Literal("provider"), Type.Literal("manual")]);

export const ChainHopStatusSchema = Type.Object({
  position: Type.Integer({ minimum: 1, description: "入口から出口の順の段の位置（1 が最も外側、出口が最後）" }),
  locationId: Type.String(),
  provider: Type.String(),
  selection: SelectionSchema,
  state: Type.Union([Type.Literal("connected"), Type.Literal("disconnected"), Type.Literal("unknown")]),
  onFailure: Type.Union([Type.Literal("dropHop"), Type.Literal("blockAll")]),
});

export const ChainStatusSchema = Type.Object({
  state: Type.Union([
    Type.Literal("connected"),
    Type.Literal("disconnected"),
    Type.Literal("blocked"),
    Type.Literal("unknown"),
    Type.Literal("blockFailed"),
  ]),
  hops: Type.Array(ChainHopStatusSchema),
  exitMtu: Type.Optional(Type.Integer()),
});

/** 経路の失敗の応答。hopIndex は段の指定の並び（0 が出口の 1 つ前）で、段に紐づく失敗のときだけ付く。 */
export const ChainErrorResponseSchema = Type.Object({
  error: Type.String(),
  message: Type.Optional(Type.String()),
  hopIndex: Type.Optional(Type.Integer({ minimum: 0 })),
});

export const ChainRequestSchema = ChainSpecSchema;
export const ChainPositionParamsSchema = Type.Object({ position: Type.Integer({ minimum: 1 }) });
export const ChainChangeSchema = Type.Object({ selection: SelectionSchema });

export type ChainRequest = Static<typeof ChainRequestSchema>;
export type ChainChange = Static<typeof ChainChangeSchema>;
