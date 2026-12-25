// 責務: 接続状態ダッシュボード画面の組み立てのみを行う。業務ロジック（コマンド解決等）は持たない
// API呼び出しは生成クライアント以外を使わない。

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useDashboardPolling, type ConnectionState } from "./hooks/useDashboardPolling";
import { ConnectionStatusCard, connectionCardClassName } from "./components/dashboard/ConnectionStatusCard";
import { GatewayStatusCard } from "./components/dashboard/GatewayStatusCard";
import { LocationList } from "./components/dashboard/LocationList";
import { LocationBrowser } from "./components/dashboard/LocationBrowser";
import { ConnectionActions, type SubmittingAction } from "./components/dashboard/ConnectionActions";
import { SessionCard } from "./components/dashboard/SessionCard";
import { DisconnectButton } from "./components/dashboard/DisconnectButton";
import { ConnectButton } from "./components/dashboard/ConnectButton";
import { ProviderSelector } from "./components/dashboard/ProviderSelector";
import { SettingsDialog } from "./components/dashboard/SettingsDialog";
import { ConnectionLogDialog } from "./components/dashboard/ConnectionLogDialog";
import { ThemeToggleButton } from "./components/theme/ThemeToggleButton";
import { HorizontalScroll } from "./components/HorizontalScroll";
import { describeApiError, describeThrownError } from "./notifications/describe-api-error";
import { useToast } from "./notifications/ToastProvider";
import {
  deleteV1ConnectionLocationsLocationIdFavorite,
  getV1ConnectionFavorites,
  deleteV1ConnectionChain,
  patchV1ConnectionChainHopsPosition,
  postV1ConnectionChain,
  putV1Connection,
  putV1ConnectionLocationsLocationIdFavorite,
  putV1ProvidersActive,
} from "./generated/api/default/default";
import type { GetV1ConnectionFavorites200Item, PutV1ConnectionLocationsLocationIdFavoriteBody } from "./generated/api/endpoints.schemas";
import { useCityList } from "./hooks/useCityList";
import { useServerList } from "./hooks/useServerList";
import { useCityTab } from "./hooks/useCityTab";
import { toServerLocationId } from "./locations/server-location-id";
import { useChainDropNotice } from "./hooks/useChainDropNotice";
import { useAvailableLocations } from "./hooks/useAvailableLocations";
import { useLocations } from "./hooks/useLocations";
import { findCurrentLocationId } from "./locations/current-location";
import { findCurrentAvailableLocation } from "./locations/current-available-location";
import { HopPanel } from "./multihop/HopPanel";
import { RouteStrip, type RouteStop } from "./multihop/RouteStrip";
import { SavedRoutesDialog, type SavedRoute } from "./multihop/SavedRoutesDialog";
import { describeHopDestination, formatLocationId, hopLocationId, hopProvider, hopsFromChain, matchesRunning, newHop, relayHops, type HopDraft } from "./multihop/route-draft";
import { useHopDevices } from "./multihop/useHopDevices";
import { useRouteDraft } from "./multihop/useRouteDraft";
import { isAvailable, reasonOf, supportsLocationPing, usesAutoConnect } from "./capabilities/capability-state";

interface Props {
  // ログアウト操作。認証状態はApp自身が持たず（責務外）、呼び出し元（Root.tsx）から
  // ハンドラを受け取るだけにする。未指定（既存のApp単体テスト等）ではログアウトボタンを出さない。
  onLogout?: () => void;
}

export function App({ onLogout }: Props) {
  // 利用者が接続先リストで明示的に選んだ接続先ID。未選択の間は、接続中なら現在の接続先、
  // 切断中なら最後に接続した接続先が対象になる（locations/current-location.ts）。
  const [selectedId, setSelectedId] = useState<string>();
  // 階層の画面で開いている国と都市（未選択は空）。都市とサーバの一覧の取得対象になる。
  const [selectedCountry, setSelectedCountry] = useState("");
  const [selectedCityId, setSelectedCityId] = useState("");
  const [favorites, setFavorites] = useState<GetV1ConnectionFavorites200Item[]>([]);
  const [submitting, setSubmitting] = useState<SubmittingAction>();
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isLogOpen, setIsLogOpen] = useState(false);
  // ベンダーの切替中（切断を伴う。その間、接続操作を止める）。
  const [isSwitchingProvider, setIsSwitchingProvider] = useState(false);
  // 多段の画面で選んでいる段（"exit" は出口）と、段の変更・遮断の解除の実行中の印。
  const [selectedStop, setSelectedStop] = useState("exit");
  const [isSavedOpen, setIsSavedOpen] = useState(false);
  const [routeBusy, setRouteBusy] = useState<"apply" | "unblock">();
  const { notifyError, notifySuccess } = useToast();
  const { data, isLoading, error: pollingError, refresh } = useDashboardPolling();
  useChainDropNotice(data?.chain);
  // 操作の実行可否。最初の取得が終わるまで（data未取得）は接続先一覧を取得しない。取得に失敗しても
  // `capabilities`はundefinedのまま「制限しない」として扱う（判定できないことを理由に操作を塞がない）。
  const capabilities = data?.capabilities;
  // 選択中のベンダー。有効なベンダーが複数あるときだけ、画面へ選択部品とベンダー名を出す。
  const providers = data?.providers;
  const activeProvider = providers?.find((provider) => provider.active);
  const activeProviderId = activeProvider?.id;
  const activeProviderName = providers && providers.length > 1 ? activeProvider?.displayName : undefined;
  const { draft, update: updateDraft } = useRouteDraft(data?.chain, activeProviderId);
  const locations = useLocations(data !== undefined && isAvailable(capabilities, "locationList"), activeProviderId);
  // 接続先リストがプラン制限で使えないときだけ、そのプランで接続できる国の参考一覧を取得する（プラン変更でも取得し直す）。
  const availableLocations = useAvailableLocations(
    data !== undefined && reasonOf(capabilities, "locationList") !== undefined,
    activeProviderId,
    data?.session?.plan?.id,
  );
  // ベンダーが替わったら、明示的に選んでいた接続先は前のベンダーのものなので消す。
  useEffect(() => {
    setSelectedId(undefined);
    setSelectedCountry("");
    setSelectedCityId("");
  }, [activeProviderId]);
  const cityList = useCityList(selectedCountry);
  const serverList = useServerList(selectedCityId, data?.connection?.status, data?.connection?.location);
  const cityTab = useCityTab();
  // お気に入りの一覧（都市とサーバ）。登録・解除のたびに取り直す。
  const loadFavorites = useCallback(async () => {
    try {
      const response = await getV1ConnectionFavorites();
      if (response.status === 200) setFavorites(response.data);
    } catch {
      // 取得に失敗しても、お気に入りのタブが空になるだけで、他の操作は続けられる。
    }
  }, []);
  useEffect(() => {
    if (!isAvailable(capabilities, "locationList")) return;
    void loadFavorites();
  }, [activeProviderId, capabilities, loadFavorites]);
  // 接続先を指定できず自動接続が使えるプロバイダ・プラン（接続先を選べないプラン等）では、［接続］は接続先を指定しない接続になる。
  const autoConnect = usesAutoConnect(capabilities);
  // 接続状態の取得が一時的に失敗しても操作ボタン（接続/切断）を使えるよう、最後に取得できた値を保持する
  // （失敗した事実は`error`として別途カードに表示する）。
  const lastConnection = useRef<ConnectionState>();
  if (data?.connection) {
    lastConnection.current = data.connection;
  }
  const connection = data?.connection ?? lastConnection.current;
  const error = pollingError ?? data?.connectionError;

  // 接続操作カードは、接続先リストまたは参考一覧に実際に表示する項目があるときだけ画面の残り高さいっぱいに
  // 広げる。取得中・0件・制限理由のみ（参考一覧も空）のときは、内容に必要な高さのみを占める。
  const hasVisibleList = locations.locations.length > 0 || availableLocations.length > 0;

  // 国の一覧から直接選べる都市（都市が1つだけの国）。
  const singleCities = locations.locations.flatMap(({ country, countryName, singleCity }) => (singleCity ? [{ ...singleCity, country, countryName }] : []));
  // 現在の接続先（接続中のみ）。都市名の突き合わせには、開いている国の都市の一覧と、都市が1つだけの国の都市を使う。
  const currentId = findCurrentLocationId(connection, [...cityList.cities, ...singleCities]);
  // 多段の経路の状態。段が切れて外れた後は、残りの段が出口だけでも多段として扱う。
  const chain = data?.chain;
  const chainConnected = chain?.state === "connected" && (relayHops(chain).length > 0 || chain.lastDrop?.action === "continued");
  // 多段の経路が切れた・つなげなかったために、通信を止めている状態。
  const chainBlocked = chain?.state === "disconnected" && chain.traffic === "blocked" && (relayHops(chain).length > 0 || chain.lastDrop !== undefined);
  const multihop = chainConnected || chainBlocked || (connection?.status !== "connected" && draft.enabled);
  // 接続ボタンの対象は、利用者が選んだ接続先。選んでいなければ現在の接続先、多段なら下書きの出口。
  const targetId = selectedId ?? currentId ?? (multihop && draft.exit.provider === activeProviderId ? draft.exit.locationId : undefined);
  const target = targetId === undefined ? undefined : { id: targetId };
  // 接続中で、対象が現在の接続先と異なるときだけ［接続先を変更］を出す。
  const canChange = connection?.status === "connected" && target !== undefined && target.id !== currentId;

  const isBusy = submitting !== undefined || isSwitchingProvider || routeBusy !== undefined;
  // 名前を付けて保存できる経路。つながることを確かめた経路だけを残すため、接続中の経路の内容を使う（まだ反映していない下書きの変更は含めない）。
  const runningExitId = currentId ?? chain?.hops.find((hop) => hop.hopId === "exit")?.locationId;
  const currentRoute: { route: SavedRoute["route"] } | { reason: string } =
    connection?.status !== "connected" ? { reason: "経路は、接続中に保存できます。" }
    : !chainConnected || !chain ? { reason: "保存できるのは、段を通した経路だけです。" }
    : chain.lastDrop?.action === "continued" ? { reason: "切れた段を外して続けているため、保存できません。切断して、接続し直してください。" }
    : !autoConnect && runningExitId === undefined ? { reason: "出口の接続先を確認できないため、保存できません。" }
    : { route: { exit: { provider: activeProviderId, ...(autoConnect ? {} : { locationId: runningExitId }) }, hops: hopsFromChain(chain, draft.hops, activeProviderId) } };
  const hopTargets = useMemo(
    () => (multihop ? draft.hops : []).flatMap((hop) => {
      const provider = hopProvider(hop, activeProviderId);
      return provider === undefined ? [] : [{ hopId: hop.hopId, provider }];
    }),
    [multihop, draft.hops, activeProviderId],
  );
  const hopDevices = useHopDevices(hopTargets);
  const selectedIndex = draft.hops.findIndex((hop) => hop.hopId === selectedStop);
  const selectedHop = multihop && selectedIndex >= 0 ? draft.hops[selectedIndex] : undefined;
  const selectedHopProvider = selectedHop && providers?.find((provider) => provider.id === hopProvider(selectedHop, activeProviderId));

  /** 出口の接続先を選ぶ。接続していない間は、多段の経路の下書きにも残す（画面を開き直しても使えるように）。 */
  function selectExit(locationId: string): void {
    setSelectedId(locationId);
    if (connection?.status !== "connected") updateDraft({ exit: { provider: activeProviderId, locationId } });
  }

  /** 多段の画面と単段の画面を切り替える。段が無ければ、最初の段を足して選ぶ。 */
  function toggleMultihop(): void {
    if (connection?.status === "connected" || chainBlocked) {
      notifyError({ summary: chainBlocked ? "通信の遮断を解除してから切り替えてください" : "切断してから切り替えてください" });
      return;
    }
    if (multihop) {
      updateDraft({ enabled: false });
      return;
    }
    const hops = draft.hops.length > 0 ? draft.hops : [newHop([])];
    updateDraft({ enabled: true, hops, ...(targetId === undefined ? {} : { exit: { provider: activeProviderId, locationId: targetId } }) });
    setSelectedStop(hops[0].hopId);
  }

  function addHop(): void {
    // 出口のすぐ手前に足す。
    const hop = newHop(draft.hops);
    updateDraft({ hops: [...draft.hops, hop] });
    setSelectedStop(hop.hopId);
  }

  function removeHop(index: number): void {
    const hops = draft.hops.filter((_, position) => position !== index);
    updateDraft({ hops });
    setSelectedStop(hops[Math.min(index, hops.length - 1)]?.hopId ?? "exit");
  }

  function moveTowardEntry(index: number): void {
    const hops = [...draft.hops];
    [hops[index - 1], hops[index]] = [hops[index], hops[index - 1]];
    updateDraft({ hops });
  }

  /** 段の表示（接続中なら接続の状態、そうでなければログインの状態）。 */
  function describeStop(hop: HopDraft, index: number): RouteStop {
    const title = `${index + 1}段目`;
    const destination = describeHopDestination(hop);
    const running = chain?.hops.find((item) => item.hopId === hop.hopId);
    if (chainConnected) {
      if (!running) return { id: hop.hopId, title, destination, status: { label: "外れています", tone: "danger" } };
      if (!matchesRunning(hop, running, activeProviderId)) return { id: hop.hopId, title, destination, status: { label: "未反映", tone: "warn" } };
      const status = running.state === "connected" ? { label: "接続中", tone: "ok" as const } : running.state === "disconnected" ? { label: "切断", tone: "danger" as const } : { label: "確認中", tone: "muted" as const };
      return { id: hop.hopId, title, destination: running.locationId ? formatLocationId(running.locationId) : destination, status };
    }
    if (chainBlocked && chain?.lastDrop?.hopId === hop.hopId) return { id: hop.hopId, title, destination, status: { label: "切断", tone: "danger" } };
    const provider = hopProvider(hop, activeProviderId);
    const state = provider === undefined ? undefined : hopDevices.stateOf({ hopId: hop.hopId, provider });
    if (state?.kind === "absent" || (state?.kind === "ready" && state.session.loggedIn === false)) return { id: hop.hopId, title, destination, status: { label: "要ログイン", tone: "warn" } };
    return { id: hop.hopId, title, destination };
  }

  const exitCity = [...cityList.cities, ...singleCities, ...favorites].find((item) => item.id === targetId);
  const exitDropped = chainBlocked && chain?.lastDrop?.hopId === "exit";
  const stops: RouteStop[] = [
    ...draft.hops.map(describeStop),
    {
      id: "exit",
      title: "出口",
      destination: autoConnect ? "自動" : targetId === undefined ? "未選択" : exitCity && !targetId.startsWith("srv-") ? exitCity.city ?? formatLocationId(targetId) : formatLocationId(targetId),
      ...(exitDropped ? { status: { label: "切断", tone: "danger" as const } } : canChange ? { status: { label: "未反映", tone: "warn" as const } } : connection?.status === "connected" ? { status: { label: "接続中", tone: "ok" as const } } : {}),
    },
  ];

  /** 選んでいる段の隣（手前の段・次の段または出口）が、同じベンダーで使っている接続先と、その理由。 */
  function takenLocations(index: number): Map<string, string> {
    const taken = new Map<string, string>();
    const provider = hopProvider(draft.hops[index], activeProviderId);
    const mark = (hop: HopDraft | undefined, label: string) => {
      const locationId = hop && hopLocationId(hop);
      if (hop && locationId !== undefined && hopProvider(hop, activeProviderId) === provider) taken.set(locationId, label);
    };
    mark(draft.hops[index - 1], `${index}段目で使用中`);
    mark(draft.hops[index + 1], `${index + 2}段目で使用中`);
    if (index === draft.hops.length - 1 && !autoConnect && targetId !== undefined && provider === activeProviderId) taken.set(targetId, "出口で使用中");
    return taken;
  }

  /** 接続中の経路の 1 つの段へ、下書きの指定を反映する（その段から出口までつなぎ直す）。 */
  async function applyHop(hop: HopDraft, position: number): Promise<void> {
    setRouteBusy("apply");
    try {
      const locationId = hopLocationId(hop);
      const response = await patchV1ConnectionChainHopsPosition(position, { selection: hop.selection, provider: hop.provider, onFailure: hop.onFailure, ...(locationId === undefined ? {} : { manualLocationId: locationId }) });
      if (response.status === 200) notifySuccess("段の変更を反映しました");
      else notifyError(describeApiError(response.status, response.data, "段の変更に失敗しました"));
    } catch (caughtError) {
      notifyError(describeThrownError(caughtError, "段の変更に失敗しました"));
    } finally {
      setRouteBusy(undefined);
      refresh();
    }
  }

  /** 多段の経路が切れて止めている通信の、遮断を解除する（経路は切断になる）。 */
  async function unblock(): Promise<void> {
    setRouteBusy("unblock");
    try {
      const response = await deleteV1ConnectionChain();
      if (response.status === 200) notifySuccess("遮断を解除しました");
      else notifyError(describeApiError(response.status, response.data, "遮断の解除に失敗しました"));
    } catch (caughtError) {
      notifyError(describeThrownError(caughtError, "遮断の解除に失敗しました"));
    } finally {
      setRouteBusy(undefined);
      refresh();
    }
  }

  /** 保存した経路を下書きに読み込む。出口のベンダーが違えば先に切り替える。できなければ、その理由を返す。 */
  async function loadSavedRoute(route: SavedRoute["route"]): Promise<string | undefined> {
    const provider = providers?.find((item) => item.id === route.exit.provider);
    if (!provider?.available) return "出口のベンダーが使えないため、読み込めません";
    if (!provider.active) {
      setIsSwitchingProvider(true);
      try {
        const response = await putV1ProvidersActive({ providerId: provider.id });
        if (response.status !== 200) return describeApiError(response.status, response.data, "ベンダーの切替に失敗しました").summary;
        refresh();
      } catch (caughtError) {
        return describeThrownError(caughtError, "ベンダーの切替に失敗しました").summary;
      } finally {
        setIsSwitchingProvider(false);
      }
    }
    setSelectedId(undefined);
    updateDraft({ enabled: true, hops: route.hops, exit: route.exit });
    setSelectedStop("exit");
    notifySuccess("経路を読み込みました");
    return undefined;
  }

  /**
   * 目的: 接続・接続先変更・切断のPUTを実行し、失敗はトースト、成功は状態を即時再取得する。
   * 入力: action("connect"=接続, "change"=接続中の接続先変更, "disconnect"=切断)。接続・変更は対象の接続先が必要。
   * 出力: なし。失敗時は`notifyError`で通知して終える（例外は投げない）。
   */
  async function handleSubmit(action: SubmittingAction): Promise<void> {
    const { operation, done } = {
      connect: { operation: "接続", done: "接続しました" },
      change: { operation: "接続先の変更", done: "接続先を変更しました" },
      disconnect: { operation: "切断", done: "切断しました" },
    }[action];
    const connecting = action !== "disconnect";
    if (connecting && !autoConnect && !target) {
      notifyError({ summary: "接続先を選択してください" });
      return;
    }
    // 多段で段があるときは、段の指定も合わせて経路として接続する。
    const viaHops = action === "connect" && multihop && draft.hops.length > 0;
    const needsLogin = viaHops ? stops.findIndex((stop) => stop.status?.label === "要ログイン") : -1;
    if (needsLogin >= 0) {
      setSelectedStop(stops[needsLogin].id);
      notifyError({ summary: `${needsLogin + 1}段目にログインしてください` });
      return;
    }
    setSubmitting(action);
    try {
      // 自動接続は接続先を指定せず（locationIdなし）に接続する。
      const body = !connecting ? { connect: false } : autoConnect || !target ? { connect: true } : { connect: true, locationId: target.id };
      const response = viaHops
        ? await postV1ConnectionChain({ exit: { provider: activeProviderId, ...(autoConnect || !target ? {} : { locationId: target.id }) }, hops: draft.hops })
        : await putV1Connection(body);
      if (response.status !== 200) {
        notifyError(describeApiError(response.status, response.data, `${operation}に失敗しました`));
        // プラン制限（403）を学習した可能性があるため、実行可否を再取得して画面へ反映する。
        // 多段の接続に失敗すると通信を止めた状態になるため、その表示もすぐ反映する。
        if (response.status === 403 || viaHops) refresh();
        return;
      }
      // サーバお気に入りが接続時に削除された場合は、無通知のフォールバックとして扱う。
      let silent = connecting && !autoConnect && favorites.some((item) => item.id === target?.id && item.kind === "server");
      if (silent) {
        try {
          const updated = await getV1ConnectionFavorites();
          if (updated.status === 200) {
            setFavorites(updated.data);
            silent = !updated.data.some((item) => item.id === target?.id);
          }
        } catch {
          // 接続は成功済み。判定用の再取得失敗を接続失敗として通知しない。
        }
      }
      if (!silent) notifySuccess(done);
      if (connecting && target && !autoConnect) {
        // 以降の既定選択（次回の「前回」）を一覧へ即時反映し、明示的な選択は消して現在の接続先へ戻す。
        const connectedCountry = selectedCountry || singleCities.find((item) => item.id === target.id)?.country;
        if (connectedCountry) locations.markLastConnected(connectedCountry);
        setSelectedId(undefined);
      }
      refresh();
    } catch (caughtError) {
      notifyError(describeThrownError(caughtError, `${operation}に失敗しました`));
    } finally {
      setSubmitting(undefined);
    }
  }

  /**
   * 目的: 都市のお気に入りを登録（PUT）または解除（DELETE）し、成功したら☆の表示とお気に入りの一覧を直す。
   * 入力: cityId(対象の都市ID), favorite(真なら登録、偽なら解除)。都市の一覧に無い都市は何もしない。
   * 出力: なし。失敗時は通知する（例外は投げない）。
   */
  async function toggleCityFavorite(cityId: string, favorite: boolean): Promise<void> {
    const city = [...cityList.cities, ...singleCities].find((item) => item.id === cityId);
    if (!city) return;
    await setFavoriteItem(cityId, favorite, { id: city.id, kind: "city", country: city.country, countryName: city.countryName, city: city.city }, () => {
      cityList.patchFavorite(cityId, favorite);
      locations.patchFavorite(cityId, favorite);
    });
  }

  /**
   * 目的: 選んだ都市のサーバのお気に入りを登録または解除する（サーバの接続先IDはサーバ名から作る）。
   * 入力: serverName(サーバ名), favorite(真なら登録、偽なら解除)。都市が未選択なら何もしない。
   * 出力: なし。失敗時は通知する（例外は投げない）。
   */
  async function toggleServerFavorite(serverName: string, favorite: boolean): Promise<void> {
    const city = cityList.cities.find((item) => item.id === selectedCityId);
    if (!city) return;
    const locationId = toServerLocationId(serverName);
    await setFavoriteItem(locationId, favorite, { id: locationId, kind: "server", country: city.country, countryName: city.countryName, city: city.city, serverName }, () => serverList.patchFavorite(serverName, favorite));
  }

  /**
   * 目的: お気に入りの登録（PUT）・解除（DELETE）の共通処理。成功したら画面の☆とお気に入りの一覧を直す。
   * 入力: locationId(接続先ID), favorite(真なら登録), body(登録時の本文), patch(成功後に一覧の☆を直す処理)。
   * 出力: なし。失敗時は要約をトーストに出し、表示は変えない。
   */
  async function setFavoriteItem(
    locationId: string,
    favorite: boolean,
    body: PutV1ConnectionLocationsLocationIdFavoriteBody,
    patch: () => void,
  ): Promise<void> {
    const operation = favorite ? "お気に入りへの追加" : "お気に入りの解除";
    try {
      const response = favorite
        ? await putV1ConnectionLocationsLocationIdFavorite(locationId, body)
        : await deleteV1ConnectionLocationsLocationIdFavorite(locationId);
      if (response.status !== 200) {
        notifyError(describeApiError(response.status, response.data, `${operation}に失敗しました`));
        return;
      }
      patch();
      await loadFavorites();
    } catch (caughtError) {
      notifyError(describeThrownError(caughtError, `${operation}に失敗しました`));
    }
  }

  return (
    <main>
      <header className="app-header">
        <h1>VPNGateway-GUI</h1>
        <HorizontalScroll className="header-actions">
          <ThemeToggleButton />
          <button type="button" onClick={() => setIsLogOpen(true)}>
            接続ログ
          </button>
          <button type="button" onClick={() => setIsSettingsOpen(true)}>
            設定
          </button>
          {onLogout ? (
            <button type="button" onClick={onLogout}>
              ログアウト
            </button>
          ) : null}
        </HorizontalScroll>
      </header>
      {/* ベンダーが替わったら、ログイン導線のローカルな状態（入力中のフォーム・URL提示の結果）を捨てるため、IDをkeyにして再マウントする。 */}
      <section key={`provider-${activeProviderId}`} className="card provider-card" aria-label="VPNベンダー">
        {providers ? (
          <ProviderSelector
            providers={providers}
            connected={connection?.status === "connected"}
            onSwitched={refresh}
            onSwitchingChange={setIsSwitchingProvider}
            disabled={isBusy}
          />
        ) : null}
        <SessionCard session={data?.session} capabilities={capabilities} onChanged={refresh} />
      </section>
      <section className={connectionCardClassName(connection, isLoading, error)} aria-label="接続状態">
        <div className="status-top-row">
          {connection?.status === "connected" ? (
            <DisconnectButton
              submitting={submitting === "disconnect"}
              capabilities={capabilities}
              disabled={isSwitchingProvider || routeBusy !== undefined || (submitting !== undefined && submitting !== "disconnect")}
              onDisconnect={() => void handleSubmit("disconnect")}
            />
          ) : null}
          {connection && connection.status !== "connected" ? (
            <ConnectButton
              submitting={submitting === "connect"}
              hasTarget={autoConnect || target !== undefined}
              capabilities={capabilities}
              disabled={isSwitchingProvider || routeBusy !== undefined || (submitting !== undefined && submitting !== "connect")}
              onConnect={() => void handleSubmit("connect")}
            />
          ) : null}
          {providers && connection ? (
            <button type="button" className="multihop-toggle" aria-pressed={multihop} disabled={isBusy} onClick={toggleMultihop}>多段</button>
          ) : null}
          <ConnectionStatusCard connection={connection} isLoading={isLoading} error={error} providerName={activeProviderName} />
        </div>
        {submitting === "connect" && multihop ? <p role="status" className="hint route-notice">入口から順に接続中（最大2分ほど）</p> : null}
        {chainBlocked && submitting === undefined ? (
          <div role="alert" className="restriction route-notice">
            <span>{chain?.lastDrop ? `${exitDropped ? "出口" : `${chain.lastDrop.position}段目`}が切れたため、通信を止めています。` : "多段の経路がつながっていないため、通信を止めています。"}［接続］でつなぎ直せます。</span>
            <button type="button" disabled={isBusy} onClick={() => void unblock()}>{routeBusy === "unblock" ? "処理中..." : "遮断を解除"}</button>
          </div>
        ) : null}
        {chainConnected && chain?.lastDrop?.action === "continued" ? <p role="alert" className="restriction route-notice">切れた段を外して続けています。元に戻すには、切断してから接続してください。</p> : null}
        <GatewayStatusCard gateway={data?.gateway} gatewayError={data?.gatewayError} isLoading={isLoading} />
      </section>
      {/* ベンダーが替わったら、接続操作カード内のローカルな状態（絞り込み・タブ）を捨てるため、IDをkeyにして再マウントする。 */}
      <section key={activeProviderId} className={`card controls${hasVisibleList || selectedHop ? " controls-expanded" : ""}`} aria-label="接続操作">
        {multihop ? (
          <RouteStrip stops={stops} selectedId={selectedHop ? selectedHop.hopId : "exit"} onSelect={setSelectedStop} canAdd={!isBusy && connection?.status !== "connected"} onAdd={addHop} onOpenSaved={() => setIsSavedOpen(true)} />
        ) : null}
        {selectedHop && selectedHopProvider && providers ? (() => {
          const running = chainConnected ? chain?.hops.find((hop) => hop.hopId === selectedHop.hopId) : undefined;
          return (
            <HopPanel
              hop={selectedHop}
              number={selectedIndex + 1}
              provider={selectedHopProvider}
              providers={providers}
              devices={hopDevices}
              taken={takenLocations(selectedIndex)}
              currentId={running?.provider === selectedHopProvider.id ? running.locationId : undefined}
              active={chainConnected}
              loginLocked={chainBlocked || running?.provider === selectedHopProvider.id}
              disabled={isBusy || (chainConnected && !running)}
              apply={running && !matchesRunning(selectedHop, running, activeProviderId) ? { busy: routeBusy === "apply", run: () => void applyHop(selectedHop, running.position) } : undefined}
              onChange={(next) => updateDraft({ hops: draft.hops.map((hop, index) => (index === selectedIndex ? next : hop)) })}
              onMove={() => moveTowardEntry(selectedIndex)}
              onRemove={() => removeHop(selectedIndex)}
            />
          );
        })() : reasonOf(capabilities, "locationList") || locations.error ? (
          <LocationList
            locations={[]}
            isLoading={locations.isLoading}
            isRefreshing={locations.isRefreshing}
            error={locations.error}
            selectedId={undefined}
            currentId={undefined}
            disabled={submitting !== undefined}
            onSelect={() => undefined}
            onRefresh={locations.refresh}
            onToggleFavorite={() => undefined}
            unavailableReason={reasonOf(capabilities, "locationList")}
            availableLocations={availableLocations}
            currentAvailableLocation={findCurrentAvailableLocation(connection, availableLocations)}
            availableLocationsShowPing={supportsLocationPing(capabilities)}
            favoritesDisabledReason={reasonOf(capabilities, "locationFavorites")}
            refreshDisabledReason={reasonOf(capabilities, "pingMeasurement")}
            changeAction={
              <ConnectionActions
              connection={connection}
              submitting={submitting}
              canChange={canChange}
              capabilities={capabilities}
              disabled={isSwitchingProvider || routeBusy !== undefined}
              onChange={() => void handleSubmit("change")}
            />
            }
          />
        ) : (
          <>
            <LocationBrowser
              countries={locations.locations}
              favorites={favorites}
              cities={cityList.cities}
              servers={serverList.servers}
              isCountriesLoading={locations.isLoading}
              isCountriesRefreshing={locations.isRefreshing}
              onRefreshCountries={locations.refresh}
              isLoading={cityList.isLoading}
              isServersLoading={serverList.isLoading}
              serverError={serverList.error}
              isRefreshing={cityList.isRefreshing}
              cityError={cityList.error}
              cityTab={cityTab.tab}
              hasServerSelection={locations.locations.find((item) => item.country === selectedCountry)?.hasServerStage ?? false}
              disabled={submitting !== undefined}
              selectedId={targetId}
              currentId={currentId}
              onSelect={selectExit}
              onToggleCityFavorite={(cityId, favorite) => void toggleCityFavorite(cityId, favorite)}
              onToggleServerFavorite={(serverName, favorite) => void toggleServerFavorite(serverName, favorite)}
              onRefresh={() => void (cityList.error ? cityList.refresh() : cityList.remeasure().then((success) => { if (success) locations.refresh(); }))}
              onCityTabChange={(tab) => void cityTab.save(tab)}
              onCountryChange={(country) => { setSelectedCountry(country ?? ""); setSelectedCityId(""); setSelectedId(undefined); }}
              onCityChange={(cityId) => { setSelectedCityId(cityId ?? ""); }}
            />
            <ConnectionActions
              connection={connection}
              submitting={submitting}
              canChange={canChange}
              capabilities={capabilities}
              disabled={isSwitchingProvider || routeBusy !== undefined}
              onChange={() => void handleSubmit("change")}
            />
          </>
        )}
      </section>
      <SettingsDialog open={isSettingsOpen} onClose={() => setIsSettingsOpen(false)} defaultExplicitProxyAllowedCidr={data?.gateway?.lanCidr} />
      <SavedRoutesDialog
        open={isSavedOpen}
        onClose={() => setIsSavedOpen(false)}
        current={currentRoute}
        loadBlockedReason={connection?.status === "connected" || chainBlocked ? "読み込むには、切断（遮断中は解除）してください。" : undefined}
        onLoad={loadSavedRoute}
        providerName={(id) => providers?.find((provider) => provider.id === id)?.displayName ?? id ?? ""}
      />
      <ConnectionLogDialog open={isLogOpen} onClose={() => setIsLogOpen(false)} />
    </main>
  );
}
