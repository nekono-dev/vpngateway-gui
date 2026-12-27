// 責務: 経路と設定を左右に並べられる画面幅かを返す。

import { useEffect, useState } from "react";

// styles.css の「経路と設定を左右に並べる」の幅と合わせる。
const QUERY = "(min-width: 860px)";

export function useWideLayout(): boolean {
  const [wide, setWide] = useState(() => window.matchMedia?.(QUERY).matches ?? false);
  useEffect(() => {
    const media = window.matchMedia?.(QUERY);
    if (!media) return;
    const update = () => setWide(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return wide;
}
