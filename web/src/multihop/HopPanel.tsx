// 責務: 選んだ 1 つの段の設定（ベンダー・切れたときの動作・ログイン・並べ替え・削除）と、その段の接続先の一覧の組み立て。

import type { ProviderItem } from "../hooks/useDashboardPolling";
import { HopLocationList } from "./HopLocationList";
import { HopLogin } from "./HopLogin";
import { withDestination, type FailurePolicy, type HopDraft } from "./route-draft";
import type { HopDevices } from "./useHopDevices";

interface Props {
  hop: HopDraft;
  // 入口から数えた番号（1 から）。
  number: number;
  // 段の実際のベンダー。
  provider: ProviderItem;
  providers: ProviderItem[];
  devices: HopDevices;
  taken: ReadonlyMap<string, string>;
  currentId?: string;
  // 経路が接続中か（段の削除・並べ替えを止める）。
  active: boolean;
  // 経路が段を使っている間は、ログイン・ログアウトできない。
  loginLocked: boolean;
  disabled: boolean;
  // 接続中の経路へ反映する操作。反映するものが無ければ省略する。
  apply?: { busy: boolean; run: () => void };
  onChange: (hop: HopDraft) => void;
  onMove: () => void;
  onRemove: () => void;
}

export function HopPanel({ hop, number, provider, providers, devices, taken, currentId, active, loginLocked, disabled, apply, onChange, onMove, onRemove }: Props) {
  const target = { hopId: hop.hopId, provider: provider.id };
  const key = `${provider.id}:${hop.hopId}`;
  const state = devices.stateOf(target);
  const loggedIn = state.kind === "ready" && state.session.loggedIn === true;

  // 並べ替えと削除。専用の行を取らないよう、絞り込み欄の右（未ログインの間はログインの下）に置く。
  const actions = active ? null : (
    <>
      {number > 1 ? <button type="button" aria-label={`${number}段目を入口側へ移す`} disabled={disabled} onClick={onMove}>←</button> : null}
      <button type="button" className="danger" disabled={disabled} onClick={onRemove}>{number}段目を削除</button>
    </>
  );
  const login = <HopLogin key={key} target={target} providerName={provider.displayName} devices={devices} locked={disabled || loginLocked} />;

  return (
    <>
      <div className="route-hop-settings">
        <label>
          <span>{number}段目のベンダー</span>
          <span className="provider-select-wrap">
            <select className="provider-select" value={hop.provider} disabled={disabled} onChange={(event) => onChange({ ...withDestination(hop, { selection: "provider" }), provider: event.target.value })}>
              <option value="exit">出口と同じ</option>
              {providers.map((item) => <option key={item.id} value={item.id} disabled={!item.available}>{item.displayName}</option>)}
            </select>
          </span>
        </label>
        <label>
          <span>この段が切れたら</span>
          <span className="provider-select-wrap">
            <select className="provider-select" value={hop.onFailure} disabled={disabled} onChange={(event) => onChange({ ...hop, onFailure: event.target.value as FailurePolicy })}>
              <option value="blockAll">通信を止める</option>
              <option value="dropHop">外して続ける</option>
            </select>
          </span>
        </label>
      </div>
      {apply ? (
        <div className="connect-row">
          <button type="button" className="primary" disabled={disabled || !loggedIn} onClick={apply.run}>{apply.busy ? "つなぎ直しています..." : "この段に反映"}</button>
          <span className="hint">出口までつなぎ直します</span>
        </div>
      ) : null}
      {loggedIn ? (
        <HopLocationList
          key={`${key}:${state.deviceId}`} deviceId={state.deviceId} devices={devices} hop={hop} taken={taken} currentId={currentId} disabled={disabled}
          onSelect={(choice) => onChange(withDestination(hop, choice))} actions={actions} footer={login}
        />
      ) : (
        <>
          {login}
          {actions ? <div className="connect-row">{actions}</div> : null}
        </>
      )}
    </>
  );
}
