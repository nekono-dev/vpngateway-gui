// 責務: 選んだ 1 つの段の設定（ベンダー・切れたときの動作・ログイン・並べ替え・削除）と、その段の接続先の一覧の組み立て。

import { useEffect } from "react";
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
  // 経路が段を使っている間は、ログイン・ログアウトできない。
  loginLocked: boolean;
  disabled: boolean;
  // 接続中の経路へ反映する操作。反映するものが無ければ省略する。
  apply?: { label: string; hint: string; busy: boolean; run: () => void };
  onChange: (hop: HopDraft) => void;
  // 入口側への移動と削除。できないときは省略する。
  onMove?: () => void;
  onRemove?: () => void;
}

export function HopPanel({ hop, number, provider, providers, devices, taken, currentId, loginLocked, disabled, apply, onChange, onMove, onRemove }: Props) {
  const target = { hopId: hop.hopId, provider: provider.id };
  const key = `${provider.id}:${hop.hopId}`;
  const state = devices.stateOf(target);
  const loggedIn = state.kind === "ready" && state.session.loggedIn === true;

  const restriction = loggedIn ? state.session.plan?.locationRestriction : undefined;

  // 接続先を選べないプランの段に以前の指定が残っていれば、おまかせに直す（指定したままでは接続を断られるため）。
  const mustReset = restriction !== undefined && hop.selection === "manual" && !disabled;
  useEffect(() => {
    if (mustReset) onChange(withDestination(hop, { selection: "provider" }));
  }, [mustReset, hop, onChange]);

  const login = <HopLogin key={key} target={target} providerName={provider.displayName} devices={devices} locked={disabled || loginLocked} />;

  return (
    <>
      <div className="route-heading">
        <h2>{number}段目の設定</h2>
        {onMove ? <button type="button" aria-label={`${number}段目を入口側へ移す`} disabled={disabled} onClick={onMove}>入口側へ</button> : null}
        {onRemove ? <button type="button" className="danger" disabled={disabled} onClick={onRemove}>{number}段目を削除</button> : null}
      </div>
      <div className="route-hop-settings">
        <label>
          <span>ベンダー</span>
          <span className="provider-select-wrap">
            <select className="provider-select" value={provider.id} disabled={disabled} onChange={(event) => onChange({ ...withDestination(hop, { selection: "provider" }), provider: event.target.value })}>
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
      {restriction !== undefined ? (
        <>
          <p role="note" className="restriction">{restriction}</p>
          {login}
        </>
      ) : loggedIn ? (
        <HopLocationList
          key={`${key}:${state.deviceId}`} deviceId={state.deviceId} devices={devices} hop={hop} taken={taken} currentId={currentId} disabled={disabled}
          onSelect={(choice) => onChange(withDestination(hop, choice))} footer={login}
        />
      ) : login}
      {apply ? (
        <div className="route-apply">
          <button type="button" className="primary" disabled={disabled || !loggedIn} onClick={apply.run}>{apply.busy ? "つなぎ直しています" : apply.label}</button>
          <span className="hint">{apply.hint}</span>
        </div>
      ) : null}
    </>
  );
}
