// 責務: 多段経路 API の要求・応答を TypeBox で定義する。設計の ChainStatus（位置は入口が 1、通信の扱いを含む）に合わせる。

import { Type, type Static } from "@sinclair/typebox";
import { ChainSpecSchema, HopIdSchema, HopFailurePolicySchema, HopProviderSchema } from "../multihop/chain-spec.js";

const SelectionSchema = Type.Union([Type.Literal("random"), Type.Literal("provider"), Type.Literal("manual")]);
const StateSchema = Type.Union([Type.Literal("connected"), Type.Literal("disconnected"), Type.Literal("unknown")]);

export const ChainHopStatusSchema = Type.Object({
  position: Type.Integer({ minimum: 1, description: "入口から出口の順の段の位置（1 が最も外側、出口が最後）" }),
  hopId: Type.String({ description: "段の名前。出口は exit" }),
  deviceId: Type.String({ description: "段のデバイスの番号" }),
  provider: Type.String(),
  selection: SelectionSchema,
  onFailure: Type.Union([Type.Literal("dropHop"), Type.Literal("blockAll")]),
  locationId: Type.Optional(Type.String()),
  country: Type.Optional(Type.String()),
  location: Type.Optional(Type.String({ description: "自動接続の段の、つながった接続先の表示名（locationId があれば付かない）" })),
  state: StateSchema,
});

export const ChainStatusSchema = Type.Object({
  state: StateSchema,
  traffic: Type.Union([Type.Literal("open"), Type.Literal("blocked"), Type.Literal("direct")], {
    description: "通信の扱い。open は経路を通す、blocked は遮断、direct は VPN を通さず通す",
  }),
  hops: Type.Array(ChainHopStatusSchema),
  reached: Type.Optional(Type.Integer({ minimum: 1, description: "途中の段までで稼働しているときの、つながっている段の数（入口側から）。全段がつながっていれば付かない" })),
  egress: Type.Optional(Type.Integer({ minimum: 1, description: "いま通信を出している段の位置（途中を含む）。VPN から出していなければ付かない" })),
  exitOnly: Type.Optional(
    Type.Object({ position: Type.Integer({ minimum: 1 }) }, { description: "多段でつながらず、出口だけでつないでいるときに付く。position は原因の段の位置（元の経路での位置）" }),
  ),
  reconnect: Type.Optional(
    Type.Object(
      {
        at: Type.String({ description: "切れた時刻" }),
        attempts: Type.Integer({ minimum: 0, description: "失敗したつなぎ直しの回数" }),
        nextAt: Type.Optional(Type.String({ description: "次に試す時刻。付かなければ、つなぎ直しをやめている" })),
      },
      { description: "出口だけの経路が意図せず切れて、まだつながっていないときに付く" },
    ),
  ),
  lastDrop: Type.Optional(
    Type.Object({
      position: Type.Integer({ minimum: 1 }),
      hopId: Type.String(),
      action: Type.Union([Type.Literal("blocked"), Type.Literal("continued")]),
      at: Type.String(),
    }),
  ),
  mtu: Type.Optional(Type.Integer()),
  progress: Type.Optional(
    Type.Array(
      Type.Object({
        position: Type.Integer({ minimum: 1 }),
        hopId: Type.String(),
        state: Type.Union([
          Type.Literal("waiting"),
          Type.Literal("preparing"),
          Type.Literal("connecting"),
          Type.Literal("retrying"),
          Type.Literal("connected"),
          Type.Literal("disconnecting"),
          Type.Literal("disconnected"),
          Type.Literal("failed"),
        ]),
      }),
      { description: "接続・つなぎ直し・切断の途中だけ付く、段ごとの状況（入口から出口の順）。接続先を決めている間は空" },
    ),
  ),
});

/** 経路の失敗の応答。error は固定の理由の語、position は段の位置（ChainStatus と同じ数え方。入口が 1、出口が最後）で、段に紐づく失敗のときだけ付く。 */
export const ChainErrorResponseSchema = Type.Object({
  error: Type.String(),
  message: Type.Optional(Type.String()),
  position: Type.Optional(Type.Integer({ minimum: 1 })),
});

export const ChainRequestSchema = ChainSpecSchema;
// 段の並べ替えと削除。from は今の並び（画面が見ている並びと実際が違うときに断るための確認）、to は変えた後の並び。どちらも段の名前（hopId）を入口から出口の順に並べる。
export const ChainArrangeSchema = Type.Object({ from: Type.Array(HopIdSchema), to: Type.Array(HopIdSchema) }, { additionalProperties: false });
export const ChainPositionParamsSchema = Type.Object({ position: Type.Integer({ minimum: 1 }) });
// 入口 1 段の指定の置き換え。接続先（manualLocationId）は、手動選択のときだけ使う。ランダム・プロバイダ選択に付けた場合はサービスが hop-read-only で拒否する。
export const ChainChangeSchema = Type.Object(
  {
    selection: SelectionSchema,
    provider: HopProviderSchema,
    onFailure: HopFailurePolicySchema,
    manualLocationId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  },
  { additionalProperties: false },
);

export type ChainRequest = Static<typeof ChainRequestSchema>;
export type ChainChange = Static<typeof ChainChangeSchema>;
export type ChainStatus = Static<typeof ChainStatusSchema>;
export type ChainHopStatus = Static<typeof ChainHopStatusSchema>;
