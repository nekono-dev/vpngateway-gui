// 責務: 段ごとの準備（段コンテナの用意）・ログイン状態・ログイン／ログアウト・接続先一覧の取得を管理する。
// ログインは「段の名前とベンダーの組」に結び付くため、その組ごとに状態を持つ。

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  deleteV1ConnectionChainDevicesDeviceIdSession,
  getV1ConnectionChainDevices,
  getV1ConnectionChainDevicesDeviceIdLocations,
  getV1ConnectionChainDevicesDeviceIdSession,
  postV1ConnectionChainDevices,
  postV1ConnectionChainDevicesDeviceIdSession,
} from "../generated/api/default/default";
import type { GetV1ConnectionChainDevicesDeviceIdLocations200Item, GetV1ConnectionChainDevicesDeviceIdSession200 } from "../generated/api/endpoints.schemas";
import { describeApiError, describeThrownError, type ErrorContent } from "../notifications/describe-api-error";

export type HopLocation = GetV1ConnectionChainDevicesDeviceIdLocations200Item;
export type HopSession = GetV1ConnectionChainDevicesDeviceIdSession200;
export interface HopCredentials {
  username: string;
  password: string;
  twoFactorCode?: string;
}
export interface HopTarget {
  hopId: string;
  provider: string;
}
// 段の状態。loading は確認中、absent は未準備（一度もログインしていない）、unknown は確認できなかった。
export type HopDeviceState =
  | { kind: "loading" | "absent" | "unknown" }
  | { kind: "ready"; deviceId: string; session: HopSession };

type Outcome<T> = { ok: true; value: T } | { ok: false; error: ErrorContent };

const keyOf = (target: HopTarget) => `${target.provider}:${target.hopId}`;

/** API の呼び出しの結果を、値か表示用のエラーにそろえる（例外は投げない）。 */
async function request<T>(call: () => Promise<{ status: number; data: unknown }>, fallback: string): Promise<Outcome<T>> {
  try {
    const response = await call();
    return response.status === 200 ? { ok: true, value: response.data as T } : { ok: false, error: describeApiError(response.status, response.data, fallback) };
  } catch (error) {
    return { ok: false, error: describeThrownError(error, fallback) };
  }
}

/**
 * 目的: 経路の段の準備とログインの状態を提供する。
 * 入力: targets(経路の段。多段の画面を出していない間は空にし、何も取得しない)。
 * 出力: 段ごとの状態の取得と、状態の確認し直し・準備・ログイン・ログアウト・接続先一覧の取得。失敗は表示用のエラーで返す。
 */
export function useHopDevices(targets: readonly HopTarget[]) {
  const [states, setStates] = useState<Record<string, HopDeviceState>>({});
  const locationCache = useRef(new Map<string, HopLocation[]>());
  const setState = useCallback((key: string, state: HopDeviceState) => setStates((current) => ({ ...current, [key]: state })), []);

  const readSession = useCallback(async (key: string, deviceId: string): Promise<Outcome<HopSession>> => {
    const session = await request<HopSession>(() => getV1ConnectionChainDevicesDeviceIdSession(deviceId), "段のログイン状態を確認できませんでした");
    setState(key, session.ok ? { kind: "ready", deviceId, session: session.value } : { kind: "unknown" });
    return session;
  }, [setState]);

  // まだ状態を確かめていない段だけを確かめる。
  const signature = targets.map(keyOf).join(",");
  const checked = useRef(new Set<string>());
  useEffect(() => {
    const pending = signature.split(",").filter((key) => key !== "" && !checked.current.has(key));
    if (pending.length === 0) return;
    pending.forEach((key) => {
      checked.current.add(key);
      setState(key, { kind: "loading" });
    });
    void (async () => {
      const devices = await request<(HopTarget & { deviceId: string })[]>(() => getV1ConnectionChainDevices(), "段の一覧を取得できませんでした");
      await Promise.all(pending.map(async (key) => {
        if (!devices.ok) return setState(key, { kind: "unknown" });
        const device = devices.value.find((item) => keyOf(item) === key);
        if (!device) return setState(key, { kind: "absent" });
        await readSession(key, device.deviceId);
      }));
    })();
  }, [signature, setState, readSession]);

  return useMemo(() => {
    /** 段を用意し、ログイン状態（ログイン方式を含む）を返す。用意済みなら同じものを使う。 */
    const prepare = async (target: HopTarget): Promise<Outcome<{ deviceId: string; session: HopSession }>> => {
      const device = await request<{ deviceId: string }>(() => postV1ConnectionChainDevices(target), "段を準備できませんでした");
      if (!device.ok) return device;
      const session = await readSession(keyOf(target), device.value.deviceId);
      return session.ok ? { ok: true, value: { deviceId: device.value.deviceId, session: session.value } } : session;
    };
    return {
      stateOf: (target: HopTarget): HopDeviceState => states[keyOf(target)] ?? { kind: "loading" },
      prepare,
      recheck: (target: HopTarget, deviceId: string) => readSession(keyOf(target), deviceId),
      login: (deviceId: string, credentials?: HopCredentials) =>
        request<{ loginUrl?: string; message: string }>(() => postV1ConnectionChainDevicesDeviceIdSession(deviceId, credentials ?? null), "ログインに失敗しました"),
      logout: async (target: HopTarget, deviceId: string) => {
        const result = await request<unknown>(() => deleteV1ConnectionChainDevicesDeviceIdSession(deviceId), "ログアウトに失敗しました");
        if (result.ok) {
          locationCache.current.delete(deviceId);
          await readSession(keyOf(target), deviceId);
        }
        return result;
      },
      cachedLocations: (deviceId: string) => locationCache.current.get(deviceId),
      loadLocations: async (deviceId: string): Promise<Outcome<HopLocation[]>> => {
        const result = await request<HopLocation[]>(() => getV1ConnectionChainDevicesDeviceIdLocations(deviceId), "段の接続先の取得に失敗しました");
        if (result.ok) locationCache.current.set(deviceId, result.value);
        return result;
      },
    };
  }, [states, readSession]);
}

export type HopDevices = ReturnType<typeof useHopDevices>;
