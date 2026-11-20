// 責務: 多段経路 API の要求・応答を TypeBox で定義する。

import { Type, type Static } from "@sinclair/typebox";
import { ChainSpecSchema } from "../multihop/chain-spec.js";

export const ChainHopStatusSchema = Type.Object({
  position: Type.Integer({ minimum: 1 }), locationId: Type.String(), provider: Type.String(),
  selection: Type.Union([Type.Literal("random"), Type.Literal("provider"), Type.Literal("manual")]),
  state: Type.Union([Type.Literal("connected"), Type.Literal("disconnected"), Type.Literal("unknown")]),
  onFailure: Type.Union([Type.Literal("dropHop"), Type.Literal("blockAll")]),
});
export const ChainStatusSchema = Type.Object({
  state: Type.Union([Type.Literal("connected"), Type.Literal("disconnected"), Type.Literal("blocked"), Type.Literal("unknown"), Type.Literal("blockFailed")]),
  hops: Type.Array(ChainHopStatusSchema), exitMtu: Type.Optional(Type.Integer()),
});
export const ChainRequestSchema = ChainSpecSchema;
export const ChainPositionParamsSchema = Type.Object({ position: Type.Integer({ minimum: 1 }) });
export const ChainChangeSchema = Type.Object({ selection: Type.Union([Type.Literal("random"), Type.Literal("provider"), Type.Literal("manual")]) });
export type ChainRequest = Static<typeof ChainRequestSchema>;
