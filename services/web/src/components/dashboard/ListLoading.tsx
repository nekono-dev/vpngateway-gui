// 責務: 接続先の一覧（国・都市・サーバ）を取得・計測している間の表示。一覧の枠（.location-scroll）の中に置く。

interface Props {
  label: string;
}

/** 回転する印と文言を表示する。読み上げソフトにも取得中であることを伝える（role="status"）。 */
export function ListLoading({ label }: Props) {
  return (
    <p role="status" className="list-loading">
      <span className="list-loading-spinner" aria-hidden="true" />
      {label}
    </p>
  );
}
