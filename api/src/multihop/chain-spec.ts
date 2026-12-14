// 責務: 多段接続の経路の指定（出口と段ごとの指定）のスキーマと型を定義する。計算や副作用は持たない。
// 段の選び方と提供元の組み合わせは、判別可能な共用体で表し、手動選択の接続先の有無を型で強制する。

import { Kind, Type, TypeRegistry, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

// ベンダーIDの形（英小文字で始まり、英小文字と数字のみ、32 文字まで）。"any"（全提供元）と "exit"（出口と同じ提供元の指定）は予約語で、ベンダーIDにはしない。
const VendorIdPattern = "(?!(any|exit)$)[a-z][a-z0-9]{0,31}";

// 段の提供元の指定。"exit"＝出口と同じ提供元（既定）、それ以外はベンダーID。
export const HopProviderSchema = Type.String({ pattern: `^(exit|${VendorIdPattern})$` });
export type HopProvider = Static<typeof HopProviderSchema>;

// 段の名前（hopId）。英小文字で始まり、英小文字・数字・ハイフンのみ、64 文字まで。"exit" は出口の名前なので使えない。
export const HopIdSchema = Type.String({ pattern: "^(?!exit$)[a-z][a-z0-9-]{0,63}$" });

// 段の切断時の動作。"blockAll"＝どの段の切断でも遮断（既定）、"dropHop"＝この段を外して残りで継続。
export const HopFailurePolicySchema = Type.Union([Type.Literal("blockAll"), Type.Literal("dropHop")]);
export type HopFailurePolicy = Static<typeof HopFailurePolicySchema>;

const ChainLocationIdSchema = Type.String({ minLength: 1, maxLength: 128 });

// 接続先を利用者が選ぶ段（手動選択）。接続先の指定が必須。
const ManualHopSchema = Type.Object(
  {
    selection: Type.Literal("manual"),
    hopId: HopIdSchema,
    provider: HopProviderSchema,
    manualLocationId: ChainLocationIdSchema,
    onFailure: HopFailurePolicySchema,
  },
  { additionalProperties: false },
);

// 接続先を選び方で決める段（ランダム・プロバイダ選択）。接続先の指定は持たない。
const AutoHopSchema = Type.Object(
  {
    selection: Type.Union([Type.Literal("random"), Type.Literal("provider")]),
    hopId: HopIdSchema,
    provider: HopProviderSchema,
    onFailure: HopFailurePolicySchema,
  },
  { additionalProperties: false },
);

export const HopSpecSchema = Type.Union([ManualHopSchema, AutoHopSchema]);
export type HopSpec = Static<typeof HopSpecSchema>;

// 経路の指定。hops は入口から出口の順（hops[0] が入口）。出口は含まない。hops が空なら段数 1（出口だけ）。
// 出口の提供元は省略すると選択中の提供元、接続先は省略すると自動接続になる。
const ChainSpecBaseSchema = Type.Object(
  {
    exit: Type.Object(
      {
        provider: Type.Optional(Type.String({ pattern: `^${VendorIdPattern}$` })),
        locationId: Type.Optional(ChainLocationIdSchema),
      },
      { additionalProperties: false },
    ),
    hops: Type.Array(HopSpecSchema),
  },
  { additionalProperties: false },
);
const chainSpecKind = "ChainSpecWithUniqueHopIds";
TypeRegistry.Set(chainSpecKind, (_schema, value) => Value.Check(ChainSpecBaseSchema, value)
  && new Set((value as Static<typeof ChainSpecBaseSchema>).hops.map((hop) => hop.hopId)).size === (value as Static<typeof ChainSpecBaseSchema>).hops.length);
export const ChainSpecSchema = Type.Unsafe<Static<typeof ChainSpecBaseSchema>>({ ...ChainSpecBaseSchema, [Kind]: chainSpecKind });
export type ChainSpec = Static<typeof ChainSpecSchema>;
