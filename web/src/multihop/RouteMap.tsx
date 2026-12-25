// 責務: 経路の見出し（段の追加・保存した経路）と、入口から出口までの縦の経路図の表示。押した段か出口を親へ伝える。
// 段が無いとき（compact）は出口の1行だけにして、すぐ下に置く接続先の一覧へ場所を譲る。

export type StopTone = "ok" | "warn" | "danger" | "muted";
export interface RouteStop {
  // 段の名前。出口は "exit"。
  id: string;
  title: string;
  providerName?: string;
  destination: string;
  // 接続・ログインの状態。特に示すことが無ければ省略する。
  status?: { label: string; tone: StopTone; busy?: boolean };
}

interface Props {
  stops: RouteStop[];
  // 設定を隣に表示している段か出口（狭い画面では無い）。
  selectedId?: string;
  compact: boolean;
  connected: boolean;
  // 接続・つなぎ直し・切断の途中か（線と丸を、段ごとの状況で塗る）。
  working: boolean;
  // 段を追加できるか（処理中や、足した段をまだ経路に加えていない間は追加できない）。
  canAdd: boolean;
  onOpen: (id: string) => void;
  // 段の編集（並べ替えと削除）を始める。段が無い・処理中などで編集できないときは省略する。
  onEdit?: () => void;
  onAdd: () => void;
  onOpenSaved: () => void;
}

/** 設定を閉じたときに、開く前の行へフォーカスを戻すための要素の ID。 */
export function stopElementId(id: string): string {
  return `route-stop-${id}`;
}

function StopText({ stop }: { stop: RouteStop }) {
  return (
    <>
      <span className="route-stop-text">
        <strong>{stop.destination}</strong>
        <span className="route-stop-title">{[stop.title, stop.providerName].filter(Boolean).join("・")}</span>
      </span>
      {stop.status ? (
        <span className={`badge badge-${stop.status.tone}`}>
          {stop.status.busy ? <span className="list-loading-spinner" aria-hidden="true" /> : null}
          {stop.status.label}
        </span>
      ) : null}
    </>
  );
}

export function RouteMap({ stops, selectedId, compact, connected, working, canAdd, onOpen, onEdit, onAdd, onOpenSaved }: Props) {
  const exit = stops[stops.length - 1];
  return (
    <>
      <div className="route-heading">
        <h2>経路</h2>
        {canAdd ? <button type="button" onClick={onAdd}>＋ 段を追加</button> : null}
        {onEdit ? <button type="button" aria-label="段の並べ替えと削除" onClick={onEdit}>編集</button> : null}
        <button type="button" onClick={onOpenSaved}>保存した経路</button>
      </div>
      {compact ? (
        <div className="route-exit-row">
          <div className="route-stop"><StopText stop={exit} /></div>
          <button type="button" id={stopElementId(exit.id)} aria-label="出口の設定" onClick={() => onOpen(exit.id)}>設定</button>
        </div>
      ) : (
        <ol className={connected && !working ? "route-map route-map-connected" : "route-map"} aria-label="経路図">
          <li className="route-end">家の機器</li>
          {stops.map((stop) => (
            <li key={stop.id} className={stop.status?.tone === "danger" ? "route-broken" : connected && !working ? undefined : stop.status?.busy ? "route-active" : stop.status?.tone === "ok" ? "route-done" : undefined}>
              <button type="button" id={stopElementId(stop.id)} className="route-stop" aria-pressed={selectedId === undefined ? undefined : selectedId === stop.id} onClick={() => onOpen(stop.id)}>
                <StopText stop={stop} />
                <span className="location-chevron" aria-hidden="true" />
              </button>
            </li>
          ))}
          <li className="route-end">インターネット</li>
        </ol>
      )}
    </>
  );
}
