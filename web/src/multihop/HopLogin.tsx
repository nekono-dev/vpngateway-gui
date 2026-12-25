// 責務: 1 つの段のログイン状態の表示と、ログイン（認証ページを開く方式・ユーザー名とパスワードを入力する方式）・ログアウトの操作。

import { useEffect, useRef, useState } from "react";
import { LoginForm } from "../components/dashboard/LoginForm";
import { useToast } from "../notifications/ToastProvider";
import type { HopCredentials, HopDevices, HopTarget } from "./useHopDevices";

interface Props {
  target: HopTarget;
  providerName: string;
  devices: HopDevices;
  // 接続中・遮断中の段はログイン・ログアウトできない。
  locked: boolean;
}

const CHECK_INTERVAL_MS = 5000;
// 認証ページでの許可を待つ上限（10分）。
const CHECK_LIMIT = 120;

export function HopLogin({ target, providerName, devices, locked }: Props) {
  const { notifyError, notifySuccess } = useToast();
  const [busy, setBusy] = useState<"login" | "logout">();
  const [formDeviceId, setFormDeviceId] = useState<string>();
  const [link, setLink] = useState<{ deviceId: string; loginUrl?: string; message: string }>();
  const state = devices.stateOf(target);
  const loggedIn = state.kind === "ready" && state.session.loggedIn === true;
  const waiting = link !== undefined && !loggedIn;

  // 認証ページで許可されたかを、一定の間隔で確かめる。
  const latest = useRef({ devices, target });
  latest.current = { devices, target };
  const waitingId = waiting ? link.deviceId : undefined;
  useEffect(() => {
    if (waitingId === undefined) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const check = (left: number) => {
      timer = setTimeout(() => {
        void latest.current.devices.recheck(latest.current.target, waitingId).then((result) => {
          if (stopped) return;
          if (result.ok && result.value.loggedIn === true) notifySuccess("段にログインしました");
          else if (left > 1) check(left - 1);
          else setLink(undefined);
        });
      }, CHECK_INTERVAL_MS);
    };
    check(CHECK_LIMIT);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [waitingId, notifySuccess]);

  // 前に確かめたときに未ログインなら、開き直したときに確かめ直す（別の画面で許可が済んでいることがあるため）。
  const knownId = state.kind === "ready" && !loggedIn ? state.deviceId : undefined;
  const recheckOnOpen = useRef(knownId);
  useEffect(() => {
    if (recheckOnOpen.current !== undefined) void latest.current.devices.recheck(latest.current.target, recheckOnOpen.current);
  }, []);

  /** 段を用意し、ログイン方式に応じて入力欄を出すか、認証ページのURLを求める。 */
  async function start(): Promise<void> {
    setBusy("login");
    setLink(undefined);
    const prepared = await devices.prepare(target);
    if (!prepared.ok) notifyError(prepared.error);
    else if (prepared.value.session.loggedIn !== true) {
      if (prepared.value.session.loginMethod === "credentials") setFormDeviceId(prepared.value.deviceId);
      else {
        const result = await devices.login(prepared.value.deviceId);
        if (result.ok) setLink({ deviceId: prepared.value.deviceId, ...result.value });
        else notifyError(result.error);
      }
    }
    setBusy(undefined);
  }

  async function submit(deviceId: string, credentials: HopCredentials): Promise<void> {
    setBusy("login");
    const result = await devices.login(deviceId, credentials);
    if (result.ok) {
      notifySuccess(result.value.message);
      setFormDeviceId(undefined);
      await devices.recheck(target, deviceId);
    } else notifyError(result.error);
    setBusy(undefined);
  }

  async function logout(deviceId: string): Promise<void> {
    if (!window.confirm("この段からログアウトしますか？")) return;
    setBusy("logout");
    const result = await devices.logout(target, deviceId);
    if (!result.ok) notifyError(result.error);
    setBusy(undefined);
  }

  if (loggedIn) {
    if (locked) return null;
    return (
      <div className="route-logout">
        <button type="button" disabled={busy !== undefined} onClick={() => void logout(state.deviceId)}>
          {busy === "logout" ? "処理中..." : "この段からログアウト"}
        </button>
      </div>
    );
  }
  if (state.kind === "loading" && busy === undefined) return <p className="hint route-login">ログイン状態を確認中...</p>;
  if (formDeviceId !== undefined) {
    return <div className="route-login"><LoginForm isSubmitting={busy !== undefined} onSubmit={(credentials) => submit(formDeviceId, credentials)} /></div>;
  }
  return (
    <div className="route-login">
      <p className="hint">
        {waiting ? link.message : state.kind === "unknown" ? "ログイン状態を確認できませんでした。" : `この段専用に${providerName}へログインします。出口とは別に必要です。`}
      </p>
      <div className="connect-row">
        {waiting && link.loginUrl ? <a className="button-link" href={link.loginUrl} target="_blank" rel="noreferrer">認証ページを開く</a> : null}
        <button type="button" className={waiting ? undefined : "primary"} disabled={busy !== undefined || locked} onClick={() => void start()}>
          {busy === "login" ? "準備中..." : waiting ? "やり直す" : "段にログイン"}
        </button>
        {waiting ? <span className="hint">許可されるのを待っています...</span> : null}
      </div>
    </div>
  );
}
