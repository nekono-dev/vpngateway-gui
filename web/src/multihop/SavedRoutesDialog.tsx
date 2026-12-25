// 責務: 名前を付けて保存した経路の一覧・保存・読み込み・削除のダイアログ。
// 結果とエラーはダイアログの中に出す（開いている間は、外の通知を操作できないため）。

import { useEffect, useState, type FormEvent } from "react";
import { deleteV1SavedRoutes, getV1SavedRoutes, putV1SavedRoutes } from "../generated/api/default/default";
import type { GetV1SavedRoutes200Item } from "../generated/api/endpoints.schemas";
import { useDialogOpen } from "../hooks/useDialogOpen";
import { describeApiError, describeThrownError } from "../notifications/describe-api-error";
import { describeHopDestination, formatLocationId } from "./route-draft";

export type SavedRoute = GetV1SavedRoutes200Item;

interface Props {
  open: boolean;
  onClose: () => void;
  // 今の経路。保存できない状態なら、その理由。
  current: { route: SavedRoute["route"] } | { reason: string };
  // 読み込めない理由（接続中など）。読み込めるときは省略する。
  loadBlockedReason?: string;
  // 読み込む。失敗したら、表示する文を返す。
  onLoad: (route: SavedRoute["route"]) => Promise<string | undefined>;
  providerName: (id: string | undefined) => string;
}

/** 経路の中身の 1 行の説明。例: 「おまかせ → Seoul → 出口 Tokyo（AdGuard VPN）」 */
function summarize(route: SavedRoute["route"], providerName: Props["providerName"]): string {
  const exit = route.exit.locationId === undefined ? "自動" : formatLocationId(route.exit.locationId);
  return [...route.hops.map(describeHopDestination), `出口 ${exit}（${providerName(route.exit.provider)}）`].join(" → ");
}

export function SavedRoutesDialog({ open, onClose, current, loadBlockedReason, onLoad, providerName }: Props) {
  const dialogRef = useDialogOpen(open);
  const [routes, setRoutes] = useState<SavedRoute[]>();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string }>();

  /** 一覧を返す API を呼び、一覧と結果の文を更新する。成功なら true。 */
  async function run(call: () => Promise<{ status: number; data: unknown }>, fallback: string, done?: string): Promise<boolean> {
    setBusy(true);
    setMessage(undefined);
    try {
      const response = await call();
      if (response.status !== 200) {
        setMessage({ error: true, text: describeApiError(response.status, response.data, fallback).summary });
        return false;
      }
      setRoutes(response.data as SavedRoute[]);
      if (done) setMessage({ error: false, text: done });
      return true;
    } catch (error) {
      setMessage({ error: true, text: describeThrownError(error, fallback).summary });
      return false;
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (open) void run(() => getV1SavedRoutes(), "保存した経路の取得に失敗しました");
  }, [open]);

  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || !("route" in current)) return;
    if (routes?.some((item) => item.name === trimmed) && !window.confirm(`「${trimmed}」は既にあります。上書きしますか？`)) return;
    if (await run(() => putV1SavedRoutes({ name: trimmed, route: current.route }), "経路の保存に失敗しました", `「${trimmed}」を保存しました`)) setName("");
  }

  async function load(route: SavedRoute["route"]): Promise<void> {
    setBusy(true);
    setMessage(undefined);
    const problem = await onLoad(route);
    setBusy(false);
    if (problem === undefined) onClose();
    else setMessage({ error: true, text: problem });
  }

  async function remove(target: string): Promise<void> {
    if (!window.confirm(`「${target}」を削除しますか？`)) return;
    await run(() => deleteV1SavedRoutes({ name: target }), "経路の削除に失敗しました", `「${target}」を削除しました`);
  }

  return (
    <dialog ref={dialogRef} onClose={onClose} aria-label="保存した経路">
      <h2>保存した経路</h2>
      <form className="saved-route-form" onSubmit={(event) => void save(event)}>
        <label>
          今の経路に名前を付けて保存
          <span className="location-filter-row">
            <input type="text" maxLength={30} placeholder="例: 普段の経路" value={name} disabled={busy || !("route" in current)} onChange={(event) => setName(event.target.value)} />
            <button type="submit" disabled={busy || name.trim() === "" || !("route" in current)}>保存</button>
          </span>
        </label>
        <p className="hint">{"route" in current ? summarize(current.route, providerName) : current.reason}</p>
      </form>
      {message ? <p role={message.error ? "alert" : "status"} className={message.error ? undefined : "saved-route-done"}>{message.text}</p> : null}
      {loadBlockedReason ? <p className="hint">{loadBlockedReason}</p> : null}
      {routes === undefined ? (busy ? <p className="hint">読み込み中...</p> : null) : routes.length === 0 ? <p className="hint">保存した経路はまだありません。</p> : (
        <ul className="saved-route-items">
          {routes.map((item) => (
            <li key={item.name}>
              <div className="saved-route-text">
                <strong>{item.name}</strong>
                <span className="hint">{summarize(item.route, providerName)}</span>
              </div>
              <button type="button" aria-label={`${item.name}を読み込む`} disabled={busy || loadBlockedReason !== undefined} onClick={() => void load(item.route)}>読み込む</button>
              <button type="button" className="danger" aria-label={`${item.name}を削除`} disabled={busy} onClick={() => void remove(item.name)}>削除</button>
            </li>
          ))}
        </ul>
      )}
      <div className="dialog-actions">
        <button type="button" onClick={onClose}>閉じる</button>
      </div>
    </dialog>
  );
}
