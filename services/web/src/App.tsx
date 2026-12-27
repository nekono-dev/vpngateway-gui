// 責務: 接続状態ダッシュボード画面の組み立てのみを行う。業務ロジック（コマンド解決等）は持たない
// API呼び出しは生成クライアント以外を使わない。

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useDashboardPolling, type ChainState, type ConnectionState } from "./hooks/useDashboardPolling";
import { ConnectionStatusCard, connectionCardClassName } from "./components/dashboard/ConnectionStatusCard";
import { GatewayStatusCard } from "./components/dashboard/GatewayStatusCard";
import { LocationList } from "./components/dashboard/LocationList";
import { LocationBrowser } from "./components/dashboard/LocationBrowser";
import { ConnectionActions, type SubmittingAction } from "./components/dashboard/ConnectionActions";
import { SessionCard } from "./components/dashboard/SessionCard";
import { DisconnectButton } from "./components/dashboard/DisconnectButton";
import { ConnectButton } from "./components/dashboard/ConnectButton";
import { ProviderSelector } from "./components/dashboard/ProviderSelector";
import { GithubLink } from "./components/GithubLink";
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
  postV1ConnectionChainHops,
  postV1ConnectionChainRetry,
  putV1Connection,
  putV1ConnectionChainHops,
  putV1ConnectionLocationsLocationIdFavorite,
  putV1ProvidersActive,
} from "./generated/api/default/default";
import type { GetV1ConnectionFavorites200Item, PutV1ConnectionLocationsLocationIdFavoriteBody } from "./generated/api/endpoints.schemas";
import { useLiveChain } from "./hooks/useLiveChain";
import { useSwipeBack } from "./hooks/useSwipeBack";
import { useWideLayout } from "./hooks/useWideLayout";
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
import { RouteEditor } from "./multihop/RouteEditor";
import { RouteMap, stopElementId, type RouteStop } from "./multihop/RouteMap";
import { SavedRoutesDialog, type SavedRoute } from "./multihop/SavedRoutesDialog";
import { describeHopDestination, describeRunningDestination, formatLocationId, hopLocationId, hopProvider, hopsFromChain, matchesRunning, newHop, relayHops, resolveHopProviders, type HopDraft } from "./multihop/route-draft";
import { describeProgress, describeTraffic, withProgress } from "./multihop/route-progress";
import { useHopDevices } from "./multihop/useHopDevices";
import { useRouteDraft } from "./multihop/useRouteDraft";
import { isAvailable, reasonOf, supportsLocationPing, usesAutoConnect } from "./capabilities/capability-state";

interface Props {
  // ログアウト操作。認証状態はApp自身が持たず（責務外）、呼び出し元（Root.tsx）から
  // ハンドラを受け取るだけにする。未指定（既存のApp単体テスト等）ではログアウトボタンを出さない。
  onLogout?: () => void;
}

// 段が無いときの段の一覧（描画のたびに作り直さないため、ここに 1 つだけ置く）。
const NO_HOPS: HopDraft[] = [];
// 接続中に段を変えるときの注意（通信の扱い）。
const TRAFFIC_NOTE = "Kill Switch がオンなら、終わるまで通信を止め、失敗すると止めたままになります。「出口だけは保つ」なら、失敗すると出口だけでつなぎます。オフなら、つながっている段から通信を続けます。";
const REROUTE_NOTE = `変わる段から出口までをつなぎ直します。${TRAFFIC_NOTE}`;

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
  // 設定を開いている段（"exit" は出口）。広い画面では、開いていなければ出口の設定を出す。
  const [openedStop, setOpenedStop] = useState<string>();
  const isWide = useWideLayout();
  // 直前に削除した段を元に戻すための、削除する前の段の並び。
  const [removed, setRemoved] = useState<{ number: number; hops: HopDraft[] }>();
  // 経路の画面で、段の並べ替えと削除をしている間は真。
  const [isArranging, setIsArranging] = useState(false);
  // 接続中に足した、まだ経路に加えていない段。
  const [addedHop, setAddedHop] = useState<HopDraft>();
  const [isSavedOpen, setIsSavedOpen] = useState(false);
  // 段の変更・遮断の解除の実行中の印。
  const [routeBusy, setRouteBusy] = useState<"apply" | "retry" | "unblock">();
  const { notifyError, notifySuccess } = useToast();
  const { data, isLoading, error: pollingError, refresh } = useDashboardPolling();
  useChainDropNotice(data?.chain);
  const operating = submitting !== undefined || routeBusy !== undefined;
  const live = useLiveChain(operating, refresh);
  const progress = live?.progress;
  // 途中の処理が終わってから、新しい接続状態が届くまでの間は真（古い状態へ一度戻って見えるのを防ぐ）。
  const [staleChain, setStaleChain] = useState<ChainState>();
  const inProgress = operating || progress !== undefined;
  const [wasInProgress, setWasInProgress] = useState(false);
  if (wasInProgress !== inProgress) {
    setWasInProgress(inProgress);
    setStaleChain(inProgress ? undefined : data?.chain);
  }
  const isWorking = inProgress || (staleChain !== undefined && staleChain === data?.chain && pollingError === undefined);
  // 完了の通知は、結果が画面に出てから出す。途中の段までしかつながらなかったときは、その旨に替える。
  const doneNotice = useRef<string>();
  useEffect(() => {
    if (isWorking || doneNotice.current === undefined) return;
    const reached = data?.chain?.reached;
    if (data?.chain?.exitOnly !== undefined) notifyError({ summary: "多段でつながらなかったため、出口だけで接続しました" });
    else if (reached === undefined) notifySuccess(doneNotice.current);
    else notifyError({ summary: `全部の段はつながりませんでした。${reached}段目から通信しています` });
    doneNotice.current = undefined;
  }, [isWorking, data, notifyError, notifySuccess]);
  // 操作の実行可否。最初の取得が終わるまで（data未取得）は接続先一覧を取得しない。取得に失敗しても
  // `capabilities`はundefinedのまま「制限しない」として扱う（判定できないことを理由に操作を塞がない）。
  const capabilities = data?.capabilities;
  const providers = data?.providers;
  const activeProvider = providers?.find((provider) => provider.active);
  const activeProviderId = activeProvider?.id;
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

  // 国の一覧から直接選べる都市（都市が1つだけの国）。
  const singleCities = locations.locations.flatMap(({ country, countryName, singleCity }) => (singleCity ? [{ ...singleCity, country, countryName }] : []));
  // 現在の接続先（接続中のみ）。都市名の突き合わせには、開いている国の都市の一覧と、都市が1つだけの国の都市を使う。
  // 多段の経路の状態。段が切れて外れた後は、残りの段が出口だけでも多段として扱う。
  const chain = data?.chain;
  // 途中の段までで動いているときの、つながっている段の数。出口はつながっていないため、出口の現在の接続先は無い。
  const reached = chain?.state === "connected" ? chain.reached : undefined;
  const currentId = reached === undefined ? findCurrentLocationId(connection, [...cityList.cities, ...singleCities]) : undefined;
  const chainConnected = chain?.state === "connected" && (relayHops(chain).length > 0 || chain.lastDrop?.action === "continued");
  // 多段の経路が切れた・つなげなかったために、通信を止めている状態。
  const chainBlocked = chain?.state === "disconnected" && chain.traffic === "blocked" && (relayHops(chain).length > 0 || chain.lastDrop !== undefined);
  // 画面に出す段。段の無い接続の間は、下書きに段が残っていても実際の経路に合わせて出さない。
  const isConnected = connection?.status === "connected";
  const routeHops = isConnected && !chainConnected ? NO_HOPS : draft.hops;
  const pendingHop = isConnected && !chain?.hops.some((hop) => hop.hopId === addedHop?.hopId) ? addedHop : undefined;
  const hops = useMemo(() => (pendingHop ? [...routeHops, pendingHop] : routeHops), [routeHops, pendingHop]);
  // 足した段が経路に入ったら、下書きの側で扱う。加える前に切れた・加えるのに失敗したときは、次の接続で使えるよう下書きに残す。
  useEffect(() => {
    if (!addedHop || !connection) return;
    if (!isConnected) updateDraft((current) => ({ hops: [...current.hops.filter((hop) => hop.hopId !== addedHop.hopId), addedHop] }));
    else if (chain?.state !== "connected" || pendingHop) return;
    setAddedHop(undefined);
  }, [addedHop, connection, isConnected, chain, pendingHop, updateDraft]);
  const multihop = hops.length > 0 || chainConnected || chainBlocked;
  // 接続ボタンの対象は、利用者が選んだ接続先。選んでいなければ現在の接続先、それも無ければ下書きの出口。
  const targetId = selectedId ?? currentId ?? (draft.exit.provider === activeProviderId ? draft.exit.locationId : undefined);
  const target = targetId === undefined ? undefined : { id: targetId };
  // 接続中で、対象が現在の接続先と異なるときだけ、切り替えるボタンを出す。
  const plannedExitId = reached === undefined ? currentId : chain?.hops.find((hop) => hop.hopId === "exit")?.locationId;
  const canChange = connection?.status === "connected" && target !== undefined && target.id !== plannedExitId;

  const isBusy = isWorking || isSwitchingProvider;
  // 名前を付けて保存できる経路。つながることを確かめた経路だけを残すため、接続中の経路の内容を使う（まだ反映していない下書きの変更は含めない）。
  const runningExitId = currentId ?? chain?.hops.find((hop) => hop.hopId === "exit")?.locationId;
  const currentRoute: { route: SavedRoute["route"] } | { reason: string } =
    connection?.status !== "connected" ? { reason: "経路は、接続中に保存できます。" }
    : chainConnected && chain?.lastDrop?.action === "continued" ? { reason: "切れた段を外して続けているため、保存できません。切断して、接続し直してください。" }
    : reached !== undefined ? { reason: "途中の段までしかつながっていないため、保存できません。残りの段をつないでから保存してください。" }
    : !autoConnect && runningExitId === undefined ? { reason: "出口の接続先を確認できないため、保存できません。" }
    : { route: { exit: { provider: activeProviderId, ...(autoConnect ? {} : { locationId: runningExitId }) }, hops: chainConnected && chain ? hopsFromChain(chain) : [] } };
  const hopTargets = useMemo(
    () => hops.flatMap((hop) => {
      const provider = hopProvider(hop, activeProviderId);
      return provider === undefined ? [] : [{ hopId: hop.hopId, provider }];
    }),
    [hops, activeProviderId],
  );
  const hopDevices = useHopDevices(hopTargets);
  const selectedIndex = hops.findIndex((hop) => hop.hopId === openedStop);
  const selectedHop = hops[selectedIndex];
  // 狭い画面では、設定を開いている間は経路の画面と入れ替える。
  const isEditing = selectedHop !== undefined || openedStop === "exit";
  const selectedHopProvider = selectedHop && providers?.find((provider) => provider.id === hopProvider(selectedHop, activeProviderId));

  /** 出口の接続先を選ぶ。接続していない間は、多段の経路の下書きにも残す（画面を開き直しても使えるように）。 */
  function selectExit(locationId: string): void {
    setSelectedId(locationId);
    if (connection?.status !== "connected") updateDraft({ exit: { provider: activeProviderId, locationId } });
  }

  /** 段か出口の設定を開く。 */
  function openStop(id: string): void {
    setOpenedStop(id);
    setRemoved(undefined);
  }

  /** 設定を閉じて経路の画面へ戻る。 */
  function closeStop(): void {
    const id = openedStop;
    setOpenedStop(undefined);
    if (id) requestAnimationFrame(() => document.getElementById(stopElementId(id))?.focus());
  }

  // 狭い画面では、設定の画面から右スワイプでも戻れる。動かしている間は、下に経路の画面を出す。
  const swipe = useSwipeBack<HTMLElement>(!isWide && isEditing ? closeStop : undefined);
  const showsRoute = isWide || !isEditing || swipe.peeking;

  function addHop(): void {
    if (activeProviderId === undefined) return;
    // 出口のすぐ手前に、出口と同じベンダーで足す。
    const hop = newHop(hops, activeProviderId);
    if (isConnected) {
      // 出口だけの接続では、前に使った段が下書きに残っていても、今の経路（段なし）に合わせる。
      if (!chainConnected) updateDraft({ hops: [] });
      setAddedHop(hop);
    } else updateDraft({ hops: [...draft.hops, hop], ...(targetId === undefined ? {} : { exit: { provider: activeProviderId, locationId: targetId } }) });
    openStop(hop.hopId);
  }

  function removeHop(index: number): void {
    const hop = hops[index];
    if (hop === pendingHop) {
      setAddedHop(undefined);
      setOpenedStop(undefined);
      return;
    }
    if (isConnected) {
      const name = `${index + 1}段目（${stops[index].destination}）`;
      if (window.confirm(`${name}を経路から外しますか？\n${REROUTE_NOTE}`)) void arrangeHops(hops.filter((item) => item !== hop).map((item) => item.hopId));
      return;
    }
    setRemoved({ number: index + 1, hops: draft.hops });
    updateDraft({ hops: draft.hops.filter((_, position) => position !== index) });
    setOpenedStop(undefined);
  }

  function moveTowardEntry(index: number): void {
    const next = [...draft.hops];
    [next[index - 1], next[index]] = [next[index], next[index - 1]];
    updateDraft({ hops: next });
  }

  function nameOfProvider(id: string | undefined): string | undefined {
    return providers?.find((provider) => provider.id === id)?.displayName ?? id;
  }

  /** 段の表示（接続中なら接続の状態、そうでなければログインの状態）。 */
  function describeStop(hop: HopDraft, index: number): RouteStop {
    const provider = hopProvider(hop, activeProviderId);
    const base = { id: hop.hopId, title: `${index + 1}段目`, providerName: nameOfProvider(provider) };
    const destination = describeHopDestination(hop);
    const running = chain?.hops.find((item) => item.hopId === hop.hopId);
    const state = provider === undefined ? undefined : hopDevices.stateOf({ hopId: hop.hopId, provider });
    const needsLogin = state?.kind === "absent" || (state?.kind === "ready" && state.session.loggedIn === false);
    if (chainConnected && hop !== pendingHop) {
      if (!running) return { ...base, destination, status: { label: "外れています", tone: "danger" } };
      if (!matchesRunning(hop, running, activeProviderId)) return { ...base, destination, status: { label: "未反映の変更", tone: "warn" } };
      if (running.position > (reached ?? running.position)) return { ...base, destination: describeRunningDestination(running, destination), status: needsLogin ? { label: "ログインが必要", tone: "warn" } : { label: "未接続", tone: "danger" } };
      const status = running.state === "connected" ? { label: "接続済み", tone: "ok" as const } : running.state === "disconnected" ? { label: "切断", tone: "danger" as const } : { label: "確認中", tone: "muted" as const };
      return { ...base, destination: describeRunningDestination(running, destination), status };
    }
    if (chainBlocked && chain?.lastDrop?.hopId === hop.hopId) return { ...base, destination, status: { label: "切断", tone: "danger" } };
    if (needsLogin) return { ...base, destination, status: { label: "ログインが必要", tone: "warn" } };
    return hop === pendingHop ? { ...base, destination, status: { label: "未反映", tone: "warn" } } : { ...base, destination };
  }

  const exitCity = [...cityList.cities, ...singleCities, ...favorites].find((item) => item.id === targetId);
  const exitDropped = chainBlocked && chain?.lastDrop?.hopId === "exit";
  const targetName = autoConnect ? "自動" : targetId === undefined ? "未選択" : exitCity && !targetId.startsWith("srv-") ? exitCity.city ?? formatLocationId(targetId) : formatLocationId(targetId);
  const exitNeedsLogin = data?.session?.loggedIn === false;
  const exitStatus: RouteStop["status"] = exitDropped ? { label: "切断", tone: "danger" }
    : canChange ? { label: "未反映の変更", tone: "warn" }
    : reached !== undefined ? { label: "未接続", tone: "danger" }
    : connection?.status === "connected" ? { label: "接続済み", tone: "ok" }
    : exitNeedsLogin ? { label: "ログインが必要", tone: "warn" } : undefined;
  const baseStops: RouteStop[] = [...hops.map(describeStop), { id: "exit", title: "出口", providerName: activeProvider?.displayName, destination: targetName, status: exitStatus }];

  const stops = withProgress(baseStops, progress);

  /** 接続・つなぎ直し・切断の途中の、題名と今していること。途中でなければ undefined。 */
  function describeWork(): { title: string; detail: string } | undefined {
    if (!isWorking) return undefined;
    const closing = submitting === "disconnect" || routeBusy === "unblock";
    // ほかの画面からの操作では操作の種類が分からないため、段の状況から切断かを見分ける。
    const closingElsewhere = !operating && progress !== undefined && progress.some((hop) => hop.state === "disconnecting" || hop.state === "disconnected") && progress.every((hop) => ["connected", "disconnecting", "disconnected"].includes(hop.state));
    const title = closing || closingElsewhere ? "切断しています" : isConnected ? "つなぎ直しています" : "接続中";
    if (live) return { title, detail: [describeProgress(baseStops, live.progress), ...(live.progress.length > 1 ? [describeTraffic(live)] : [])].join("。") };
    return { title, detail: !operating ? "接続の状態を確認しています" : closing ? "経路を閉じています" : "準備しています" };
  }
  const work = describeWork();

  /** 隣り合う段か出口が同じ接続先を使っていれば、その最初の組。同じ所へは続けてつなげない。 */
  function findDuplicate(): { id: string; text: string } | undefined {
    const places = [
      ...hops.map((hop) => ({ provider: hopProvider(hop, activeProviderId), locationId: hopLocationId(hop) })),
      { provider: activeProviderId, locationId: autoConnect ? undefined : targetId },
    ];
    const index = places.findIndex(({ provider, locationId }, position) => locationId !== undefined && places[position + 1]?.locationId === locationId && places[position + 1]?.provider === provider);
    return index < 0 ? undefined : { id: stops[index].id, text: `${stops[index].title}と${stops[index + 1].title}が同じ接続先です` };
  }

  /** 接続できない理由と、直すために開く段（未接続のときだけ使う）。 */
  function findConnectProblem(): { id: string; text: string } | undefined {
    const login = stops.find((stop) => stop.status?.label === "ログインが必要");
    if (login) return { id: login.id, text: `${login.title}のログインが必要です` };
    if (!autoConnect && targetId === undefined) return { id: "exit", text: "出口の接続先を選んでください" };
    return findDuplicate();
  }
  const problem = connection?.status === "connected" ? undefined : findConnectProblem();

  /** 選んでいる段の隣（手前の段・次の段または出口）が、同じベンダーで使っている接続先と、その理由。 */
  function takenLocations(index: number): Map<string, string> {
    const taken = new Map<string, string>();
    const provider = hopProvider(hops[index], activeProviderId);
    const mark = (hop: HopDraft | undefined, label: string) => {
      const locationId = hop && hopLocationId(hop);
      if (hop && locationId !== undefined && hopProvider(hop, activeProviderId) === provider) taken.set(locationId, label);
    };
    mark(hops[index - 1], `${index}段目で使用中`);
    mark(hops[index + 1], `${index + 2}段目で使用中`);
    if (index === hops.length - 1 && !autoConnect && targetId !== undefined && provider === activeProviderId) taken.set(targetId, "出口で使用中");
    return taken;
  }

  /** 接続中の経路の 1 つの段へ、下書きの指定を反映する（その段から出口までつなぎ直す）。position が無ければ、出口のすぐ手前に新しく加える。 */
  async function applyHop(hop: HopDraft, position?: number): Promise<void> {
    const operation = position === undefined ? "段の追加" : "段の変更";
    // 途中の状況が見えるよう、狭い画面では経路の画面へ戻る。
    if (!isWide) setOpenedStop(undefined);
    setRouteBusy("apply");
    try {
      const locationId = hopLocationId(hop);
      const response = position === undefined ? await postV1ConnectionChainHops(hop) : await patchV1ConnectionChainHopsPosition(position, { selection: hop.selection, provider: hop.provider, onFailure: hop.onFailure, ...(locationId === undefined ? {} : { manualLocationId: locationId }) });
      if (response.status === 200) doneNotice.current = position === undefined ? "段を経路に加えました" : "段の変更を反映しました";
      else notifyError(describeApiError(response.status, response.data, `${operation}に失敗しました`));
    } catch (caughtError) {
      notifyError(describeThrownError(caughtError, `${operation}に失敗しました`));
    } finally {
      setRouteBusy(undefined);
      refresh();
    }
  }

  /** 段を ids の並び（入口から出口の順。無い段は外す）にする。接続中は、最初に変わる段から出口までつなぎ直す。 */
  async function arrangeHops(ids: string[]): Promise<void> {
    setIsArranging(false);
    setRemoved(undefined);
    if (!isWide) setOpenedStop(undefined);
    const arranged = ids.flatMap((id) => draft.hops.filter((hop) => hop.hopId === id));
    if (!isConnected) {
      updateDraft({ hops: arranged });
      return;
    }
    if (pendingHop && !ids.includes(pendingHop.hopId)) setAddedHop(undefined);
    // 経路に入っている段だけを送る（切れて外れた段や、まだ加えていない段は含めない）。
    const from = relayHops(chain).map((hop) => hop.hopId);
    const to = ids.filter((id) => from.includes(id));
    if (from.join() === to.join()) {
      if (chainConnected) updateDraft({ hops: arranged });
      return;
    }
    setRouteBusy("apply");
    try {
      const response = await putV1ConnectionChainHops({ from, to });
      if (response.status === 200) {
        updateDraft({ hops: hopsFromChain(response.data) });
        doneNotice.current = "段の変更を反映しました";
      } else notifyError(describeApiError(response.status, response.data, "段の変更に失敗しました"));
    } catch (caughtError) {
      notifyError(describeThrownError(caughtError, "段の変更に失敗しました"));
    } finally {
      setRouteBusy(undefined);
      refresh();
    }
  }

  /** 途中の段までで動いている経路の、残りの段をつなぐ。 */
  async function retryRoute(): Promise<void> {
    setRouteBusy("retry");
    try {
      const response = await postV1ConnectionChainRetry();
      if (response.status === 200) doneNotice.current = "残りの段をつなぎました";
      else notifyError(describeApiError(response.status, response.data, "残りの段の接続に失敗しました"));
    } catch (caughtError) {
      notifyError(describeThrownError(caughtError, "残りの段の接続に失敗しました"));
    } finally {
      setRouteBusy(undefined);
      refresh();
    }
  }

  /** 多段の経路が切れて止めている通信の遮断を解除する、または自動のつなぎ直しをやめる（経路は切断になる）。 */
  async function unblock(operation = "遮断の解除", done = "遮断を解除しました"): Promise<void> {
    setRouteBusy("unblock");
    try {
      const response = await deleteV1ConnectionChain();
      if (response.status === 200) doneNotice.current = done;
      else notifyError(describeApiError(response.status, response.data, `${operation}に失敗しました`));
    } catch (caughtError) {
      notifyError(describeThrownError(caughtError, `${operation}に失敗しました`));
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
    updateDraft({ hops: resolveHopProviders(route.hops, route.exit.provider), exit: route.exit });
    setOpenedStop(undefined);
    setRemoved(undefined);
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
    // 段があるときは、段の指定も合わせて経路として接続する。
    const viaHops = action === "connect" && hops.length > 0;
    // 途中の状況が見えるよう、狭い画面では接続先の切り替えでも経路の画面へ戻る。
    if (action === "connect" || (action === "change" && !isWide)) setOpenedStop(undefined);
    setRemoved(undefined);
    setSubmitting(action);
    try {
      // 自動接続は接続先を指定せず（locationIdなし）に接続する。
      const body = !connecting ? { connect: false } : autoConnect || !target ? { connect: true } : { connect: true, locationId: target.id };
      const response = viaHops
        ? await postV1ConnectionChain({ exit: { provider: activeProviderId, ...(autoConnect || !target ? {} : { locationId: target.id }) }, hops })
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
      if (!silent) doneNotice.current = done;
      if (connecting && target && !autoConnect) {
        // 以降の既定選択（次回の「前回」）を一覧へ即時反映し、明示的な選択は消して現在の接続先へ戻す。
        const connectedCountry = selectedCountry || singleCities.find((item) => item.id === target.id)?.country;
        if (connectedCountry) locations.markLastConnected(connectedCountry);
        setSelectedId(undefined);
        updateDraft({ exit: { provider: activeProviderId, locationId: target.id } });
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

  // 段の無い、出口だけの経路か。狭い画面では、最初の画面に出口の接続先の一覧を出す。
  const isExitOnly = !multihop;

  /** 接続状態の下に添える文。接続できないときは、その理由（押すと直す所を開く）。 */
  function statusNote() {
    if (!connection || chainBlocked) return undefined;
    // 切れた段を外して続けている間は、残っている段だけを数える。
    const count = (isConnected ? relayHops(chain).length : hops.length) + 1;
    if (reached !== undefined) return `${count}つのうち、${reached}つの VPN を通しています`;
    if (connection.status === "connected") return count > 1 ? `VPN を${count}つ通しています` : "出口だけで接続しています";
    if (problem) return problem.id === "exit" && isExitOnly ? problem.text : <button type="button" className="route-problem" onClick={() => openStop(problem.id)}>{problem.text}</button>;
    return count > 1 ? `VPN を${count}つ通して接続します` : "出口だけで接続します";
  }

  // 出口のベンダーとログイン。ベンダーが替わったら、ログイン導線のローカルな状態（入力中のフォーム・URL提示の結果）を捨てるため、IDをkeyにして再マウントする。
  const exitSettings = (
    <div key={`provider-${activeProviderId}`} className="provider-card">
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
    </div>
  );
  // 出口の接続先の一覧。ベンダーが替わったら、一覧のローカルな状態（絞り込み・タブ）を捨てるため、IDをkeyにして再マウントする。
  const exitList = (
    <div key={`list-${activeProviderId}`} className="route-exit-list">
      {reasonOf(capabilities, "locationList") || locations.error ? (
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
        disabled={isBusy}
        targetName={targetName}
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
        disabled={isBusy}
        targetName={targetName}
              onChange={() => void handleSubmit("change")}
      />
    </>
  )}
    </div>
  );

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
      <div className={swipe.peeking ? "screen-stack screen-peeking" : "screen-stack"}>
        {/* 狭い画面で設定を開いている間は、一覧に高さを譲るため出さない。 */}
        {showsRoute ? (
          <section className={isWorking ? "card" : reached !== undefined ? "card card-warn" : connectionCardClassName(connection, isLoading, error)} aria-label="接続状態">
            <div className="status-top-row">
              <ConnectionStatusCard connection={connection} isLoading={isLoading} error={error} note={statusNote()} work={work} />
              {connection?.status === "connected" ? (
                <DisconnectButton
                  submitting={submitting === "disconnect"}
                  capabilities={capabilities}
                  disabled={isBusy}
                  onDisconnect={() => void handleSubmit("disconnect")}
                />
              ) : null}
              {connection && connection.status !== "connected" ? (
                <ConnectButton
                  submitting={submitting === "connect"}
                  hasTarget={problem === undefined}
                  capabilities={capabilities}
                  disabled={isBusy}
                  onConnect={() => void handleSubmit("connect")}
                />
              ) : null}
            </div>
            {chainBlocked && (!isWorking || routeBusy === "unblock") ? (
              <div role="alert" className="restriction route-notice">
                <span>{chain?.lastDrop ? `${exitDropped ? "出口" : `${chain.lastDrop.position}段目`}が切れたため、通信を止めています。` : "多段の経路がつながっていないため、通信を止めています。"}［接続］でつなぎ直せます。</span>
                <button type="button" disabled={isBusy} onClick={() => void unblock()}>{routeBusy === "unblock" ? "処理中" : "遮断を解除"}</button>
              </div>
            ) : null}
            {chain?.reconnect !== undefined && !isWorking ? (
              <div role="alert" className="restriction route-notice">
                <span>
                  {chain.reconnect.nextAt === undefined
                    ? "VPN が切れ、自動ではつなぎ直せませんでした。"
                    : `VPN が切れました。${new Date(chain.reconnect.nextAt).toLocaleTimeString("ja-JP")} に自動でつなぎ直します。`}
                  {describeTraffic(chain)}。
                </span>
                <button type="button" disabled={isBusy} onClick={() => void unblock("つなぎ直しの中止", "自動のつなぎ直しをやめました")}>{chain.reconnect.nextAt === undefined ? "閉じる" : "つなぎ直さない"}</button>
              </div>
            ) : null}
            {chainConnected && chain?.lastDrop?.action === "continued" ? <p role="alert" className="restriction route-notice">切れた段を外して続けています。元に戻すには、切断してから接続してください。</p> : null}
            {chain?.exitOnly !== undefined && !isWorking ? <p role="alert" className="restriction route-notice">{chain.exitOnly.position}段目に問題があり、出口だけでつないでいます。多段に戻すには、切断してから接続してください。</p> : null}
            {reached !== undefined && !isWorking ? (
              <div role="alert" className="restriction route-notice">
                <span>{reached + 1 === chain?.hops.length ? "出口が" : `${reached + 1}段目から先が`}つながっていません。{chain?.traffic === "blocked" ? "Kill Switch がオンのため、通信を止めています。" : `${reached}段目から通信しています。`}</span>
                <button type="button" disabled={isBusy} onClick={() => void retryRoute()}>残りをつなぐ</button>
              </div>
            ) : null}
            <GatewayStatusCard gateway={data?.gateway} gatewayError={data?.gatewayError} isLoading={isLoading} />
          </section>
        ) : null}
        <div className="route-panes">
          {showsRoute ? (
            <section className={isExitOnly && !isWide ? "route-pane route-pane-list" : "route-pane"} aria-label="経路">
              {removed ? (
                <div role="status" className="route-removed">
                  <span>{removed.number}段目を削除しました。</span>
                  <button type="button" disabled={isBusy} onClick={() => { updateDraft({ hops: removed.hops }); setRemoved(undefined); }}>元に戻す</button>
                </div>
              ) : null}
              {isArranging && !isBusy && hops.length > 0 ? (
                <RouteEditor
                  key={hops.map((hop) => hop.hopId).join()}
                  stops={stops}
                  fixedId={pendingHop?.hopId}
                  submitLabel={chainConnected ? "変更を反映" : "決定"}
                  hint={chainConnected ? REROUTE_NOTE : undefined}
                  onSubmit={(ids) => void arrangeHops(ids)}
                  onCancel={() => setIsArranging(false)}
                />
              ) : (
                <RouteMap
                  stops={stops}
                  selectedId={isWide ? selectedHop?.hopId ?? "exit" : undefined}
                  compact={isExitOnly && !isWide}
                  connected={connection?.status === "connected" && reached === undefined}
                  working={isWorking}
                  canAdd={!isBusy && activeProviderId !== undefined && connection !== undefined && (!isConnected || (chain !== undefined && reached === undefined && !pendingHop && chain.lastDrop?.action !== "continued"))}
                  onOpen={openStop}
                  onEdit={isBusy || hops.length === 0 ? undefined : () => { setRemoved(undefined); setIsArranging(true); }}
                  onAdd={addHop}
                  onOpenSaved={() => setIsSavedOpen(true)}
                />
              )}
              {isExitOnly && !isWide ? (exitNeedsLogin ? exitSettings : exitList) : null}
            </section>
          ) : null}
          {isWide || isEditing ? (
            <section ref={swipe.screenRef} className={`route-pane route-pane-list swipe-back${swipe.peeking ? " screen-over" : ""}`} aria-label="設定" {...swipe.handlers}>
              {isWide ? null : <button type="button" autoFocus className="route-back" onClick={closeStop}>← 経路に戻る</button>}
              {selectedHop && selectedHopProvider && providers ? (() => {
                const isPending = selectedHop === pendingHop;
                const running = chainConnected ? chain?.hops.find((hop) => hop.hopId === selectedHop.hopId) : undefined;
                return (
                  <HopPanel
                    hop={selectedHop}
                    number={selectedIndex + 1}
                    provider={selectedHopProvider}
                    providers={providers}
                    devices={hopDevices}
                    taken={takenLocations(selectedIndex)}
                    currentId={running?.provider === selectedHopProvider.id && running.position <= (reached ?? running.position) ? running.locationId : undefined}
                    loginLocked={chainBlocked || (running?.provider === selectedHopProvider.id && running.position <= (reached ?? running.position))}
                    disabled={isBusy || (chainConnected && !running && !isPending)}
                    apply={isPending
                      ? { label: `${selectedIndex + 1}段目を経路に加える`, hint: `この段と出口をつなぎ直します。${TRAFFIC_NOTE}`, busy: routeBusy === "apply", run: () => void applyHop(selectedHop) }
                      : running && !matchesRunning(selectedHop, running, activeProviderId)
                        ? { label: `${selectedIndex + 1}段目の変更を反映`, hint: "この段から出口までつなぎ直します。", busy: routeBusy === "apply", run: () => void applyHop(selectedHop, running.position) }
                        : undefined}
                    onChange={(next) => isPending ? setAddedHop(next) : updateDraft({ hops: draft.hops.map((hop, index) => (index === selectedIndex ? next : hop)) })}
                    onMove={isConnected || selectedIndex === 0 ? undefined : () => moveTowardEntry(selectedIndex)}
                    onRemove={() => removeHop(selectedIndex)}
                  />
                );
              })() : (
                <>
                  <div className="route-heading"><h2>出口の設定</h2></div>
                  {exitSettings}
                  {exitNeedsLogin ? null : isWide || !isExitOnly ? exitList : <p className="hint">接続先は、経路の画面の一覧で選びます。</p>}
                </>
              )}
            </section>
          ) : null}
        </div>
        {isEditing && !swipe.peeking ? null : <GithubLink />}
      </div>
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
