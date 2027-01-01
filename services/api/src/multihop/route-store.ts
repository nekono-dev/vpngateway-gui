// 責務: 経路（版・意図・多段の要求・段数・指定・計画・直近の切断）を唯一のファイルへ一時ファイルからの置き換えで保存し、読み込む。読めない・整合しない内容は切断として扱う。旧形式は読まない。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { stateDir } from "../providers/provider-state-paths.js";
import { ChainSpecSchema, LegacyHopFailureSchema } from "./chain-spec.js";

const SelectionSchema = Type.Union([Type.Literal("random"), Type.Literal("provider"), Type.Literal("manual")]);

const HopPlanSchema = Type.Object(
  {
    position: Type.Integer({ minimum: 1 }),
    locationId: Type.Optional(Type.String()),
    name: Type.Optional(Type.String()),
    country: Type.Optional(Type.String()),
    provider: Type.String(),
    hopId: Type.String(),
    deviceId: Type.String(),
    selection: SelectionSchema,
    onFailure: LegacyHopFailureSchema,
  },
  { additionalProperties: false },
);

const RouteSchema = Type.Object(
  {
    version: Type.Literal(1),
    intent: Type.Union([Type.Literal("connected"), Type.Literal("blocked"), Type.Literal("disconnected")]),
    // 多段の要求かどうか（段数 2 以上で要求したか）。段を外しても変わらない。指定があるときは必須。
    multiHop: Type.Optional(Type.Boolean()),
    // 要求した段数（出口を含む接続の本数）。指定があるときは必須。
    stageCount: Type.Optional(Type.Integer({ minimum: 1 })),
    // 途中の段までで稼働しているときの、つながっている段の数（入口側から）。全段がつながっているときは付かない。
    reached: Type.Optional(Type.Integer({ minimum: 1 })),
    // 多段でつながらず、出口だけでつないでいるときの、原因の段の位置（元の経路での位置）。
    exitOnly: Type.Optional(Type.Object({ position: Type.Integer({ minimum: 1 }) }, { additionalProperties: false })),
    // 意図せず切れた経路と、途中の段までの経路の、つなぎ直しの記録。at は切れた時刻、attempts は失敗した回数、nextAt は次に試す時刻（無ければ、やめた）。
    reconnect: Type.Optional(Type.Object({ at: Type.String(), attempts: Type.Integer({ minimum: 0 }), nextAt: Type.Optional(Type.String()) }, { additionalProperties: false })),
    // 最後に自動で全段をつなぎ直せた時刻。直後にまた切れたとき、つなぎ直しを急がないために使う。
    recoveredAt: Type.Optional(Type.String()),
    spec: Type.Optional(ChainSpecSchema),
    plan: Type.Optional(Type.Object({ hops: Type.Array(HopPlanSchema), exit: HopPlanSchema }, { additionalProperties: false })),
    lastDrop: Type.Optional(
      Type.Object(
        {
          position: Type.Integer({ minimum: 1 }),
          hopId: Type.String(),
          action: Type.Union([Type.Literal("blocked"), Type.Literal("continued")]),
          at: Type.String(),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

/** 保存する経路。intent は接続・遮断・切断の意図。接続・遮断のときは spec と plan が揃っている。 */
export type RouteRecord = Static<typeof RouteSchema>;

export interface LoadedRoute {
  route: RouteRecord;
  // 保存を読めなかったときの理由。保存が無い場合は付かない。
  warning?: string;
}

function disconnected(): RouteRecord {
  return { version: 1, intent: "disconnected" };
}

/** 経路の保存先。 */
export function routeFile(): string {
  return join(stateDir(), "multihop", "route.json");
}

/**
 * 指定・計画・段数の対応を確かめる。合わなければ理由を返す。
 * 段数は出口を含む本数（入口の数＋1）。多段の要求は段数 2 以上で、計画の位置は入口から 1 始まりで出口が最後。
 */
function inconsistency(route: RouteRecord): string | undefined {
  if (route.intent !== "disconnected" && (route.spec === undefined || route.plan === undefined)) return "接続・遮断の経路に指定か計画が無い";
  if (route.spec === undefined) return route.plan === undefined ? undefined : "指定が無いのに計画がある";
  if (route.stageCount !== route.spec.hops.length + 1) return "段数が指定と合わない";
  // 入口を外して段数 1 になった多段の要求は、多段のまま（multiHop が真で段数 1）保存する。段数 2 以上の要求は multiHop が真でなければならない。
  if (route.multiHop !== (route.stageCount >= 2) && !(route.multiHop === true && route.stageCount === 1)) return "多段の要求と段数が合わない";
  if (route.reached !== undefined && (route.intent !== "connected" || route.reached >= route.stageCount)) return "つながっている段の数が段数と合わない";
  if (route.plan === undefined) return undefined;
  if (route.plan.hops.length !== route.spec.hops.length) return "計画の段数が指定と合わない";
  const hopsMatch = route.plan.hops.every((hop, index) => hop.position === index + 1 && hop.hopId === route.spec?.hops[index].hopId);
  if (!hopsMatch) return "計画の段の並びが指定と合わない";
  if (route.plan.exit.position !== route.stageCount) return "出口の位置が段数と合わない";
  return undefined;
}

/** 経路を読む。保存が無ければ切断を返す。読めない・整合しないときは切断を返し、理由を警告として返す。 */
export function loadRoute(): LoadedRoute {
  const file = routeFile();
  if (!existsSync(file)) return { route: disconnected() };
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!Value.Check(RouteSchema, value)) {
      return { route: disconnected(), warning: "経路の保存の形が合わないため、切断として扱います" };
    }
    const problem = inconsistency(value);
    if (problem === undefined) return { route: value };
    return { route: disconnected(), warning: `経路の保存の内容が合わないため、切断として扱います（${problem}）` };
  } catch {
    return { route: disconnected(), warning: "経路の保存を読めなかったため、切断として扱います" };
  }
}

export interface ExitRouteInput {
  provider: string;
  deviceId: string;
  locationId?: string;
  // 接続先の名前（CLI が報告した都市名）。
  name?: string;
  country?: string;
}

/** 出口 1 段だけの経路の記録を作る（接続中・遮断の意図）。接続先の指定が無ければ自動接続（selection は random）。 */
export function singleExitRoute(intent: "connected" | "blocked", input: ExitRouteInput): RouteRecord {
  const { provider, deviceId, locationId, name, country } = input;
  const spec: NonNullable<RouteRecord["spec"]> = {
    exit: { provider, ...(locationId === undefined ? {} : { locationId }) },
    hops: [],
  };
  const exit: NonNullable<RouteRecord["plan"]>["exit"] = {
    position: 1,
    provider,
    hopId: "exit",
    deviceId,
    selection: locationId === undefined ? "random" : "manual",
    ...(locationId === undefined ? {} : { locationId }),
    ...(name === undefined ? {} : { name }),
    ...(country === undefined ? {} : { country }),
  };
  return { version: 1, intent, multiHop: false, stageCount: 1, spec, plan: { hops: [], exit } };
}

/** 経路を保存する。一時ファイルへ書いてから置き換えるため、途中で止まっても前の内容が残る。接続中でなければ、つながっている段の数は残さない。 */
export function saveRoute(route: RouteRecord): void {
  const file = routeFile();
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  writeFileSync(temp, JSON.stringify(route.intent === "connected" ? route : { ...route, reached: undefined }));
  renameSync(temp, file);
}
