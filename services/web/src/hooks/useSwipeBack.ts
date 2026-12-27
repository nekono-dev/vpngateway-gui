// 責務: 指で右へ払う操作（右スワイプ）で、1 つ前の画面へ戻す。今の画面を指に合わせて動かし、離した位置で戻るか元に戻すかを決める。

import { useRef, useState, type PointerEvent } from "react";

// 横の動きと見なすまでの距離（px）。
const SLOP_PX = 10;
// 画面の幅のこの割合まで動かして離したら戻る。短い時間（ミリ秒）で素早く払ったときは、短い距離（px）でも戻る。
const BACK_RATIO = 0.35;
const FLICK_MS = 300;
const FLICK_PX = 40;
// 離した後に、画面が端まで動く時間（ミリ秒）。
const SETTLE_MS = 200;
// 横の動きを別の用途で使う部品と、画面の上に重ねて開くダイアログでは、戻る操作にしない。
const IGNORED = "input:not([type=radio]), textarea, dialog, .hscroll";

interface Drag {
  id: number;
  // 触れた位置と、画面を動かす起点（動き始めた位置）。
  startX: number;
  x: number;
  y: number;
  // 横の動きと分かり、画面を動かし始めたか。
  moving: boolean;
  offset: number;
  // 触れた時刻。
  startedAt: number;
}

/**
 * 目的: 囲んだ範囲のどこでも、右スワイプで戻れるようにする。
 * 入力: onBack(戻る処理。戻る先が無ければ undefined)。
 * 出力: peeking(動かしている間は真。真の間、呼び出し側は前の画面を下に描き、今の画面を .screen-over で重ねる)、
 *       screenRef(動かす画面の要素)、handlers(範囲の要素に渡す属性)。
 * 縦のスクロールは妨げない（styles.css の .swipe-back で、横の動きだけを受け取る）。
 * 範囲が入れ子のときは、戻る先のある内側だけが動く（1 回の操作で 2 画面戻らない）。
 */
export function useSwipeBack<T extends HTMLElement>(onBack: (() => void) | undefined) {
  const [peeking, setPeeking] = useState(false);
  const screenRef = useRef<T>(null);
  const drag = useRef<Drag>();
  const settling = useRef(false);

  /** 指を離した位置から、画面を右の端（戻る）か元の位置まで動かして終える。 */
  function settle(offset: number, back: boolean): void {
    const screen = screenRef.current;
    const finish = () => {
      settling.current = false;
      if (back) onBack?.();
      else if (screen) screen.style.transform = "";
      setPeeking(false);
    };
    if (!screen) return finish();
    settling.current = true;
    const end = back ? "translateX(100%)" : "translateX(0)";
    const duration = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : SETTLE_MS;
    const animation = screen.animate([{ transform: `translateX(${offset}px)` }, { transform: end }], { duration, easing: "ease-out" });
    screen.style.transform = end;
    animation.onfinish = finish;
    animation.oncancel = finish;
  }

  function end(event: PointerEvent<HTMLElement>, cancelled: boolean): void {
    const current = drag.current;
    if (current?.id !== event.pointerId) return;
    drag.current = undefined;
    if (!current.moving) return;
    event.stopPropagation();
    const flicked = event.timeStamp - current.startedAt < FLICK_MS && event.clientX - current.startX >= FLICK_PX;
    const width = screenRef.current?.clientWidth ?? 0;
    settle(current.offset, !cancelled && (flicked || current.offset > width * BACK_RATIO));
  }

  const handlers = {
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (!onBack || settling.current || !event.isPrimary) return;
      const usable = event.pointerType !== "mouse" && !(event.target as Element).closest(IGNORED);
      drag.current = usable ? { id: event.pointerId, startX: event.clientX, x: event.clientX, y: event.clientY, moving: false, offset: 0, startedAt: event.timeStamp } : undefined;
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      // 戻る先のある内側が受け持つ間は、外側の範囲を動かさない。
      if (onBack) event.stopPropagation();
      const current = drag.current;
      if (current?.id !== event.pointerId) return;
      const x = event.clientX - current.x;
      const y = Math.abs(event.clientY - current.y);
      if (!current.moving) {
        if (Math.max(Math.abs(x), y) < SLOP_PX) return;
        // 縦・斜め・左への動きで始まったら、この操作では動かさない。
        if (x < y * 2) {
          drag.current = undefined;
          return;
        }
        current.moving = true;
        // 動き始めで画面が跳ばないよう、ここを起点にする。
        current.x = event.clientX;
        setPeeking(true);
      }
      current.offset = Math.max(0, event.clientX - current.x);
      if (screenRef.current) screenRef.current.style.transform = `translateX(${current.offset}px)`;
    },
    onPointerUp: (event: PointerEvent<HTMLElement>) => end(event, false),
    onPointerCancel: (event: PointerEvent<HTMLElement>) => end(event, true),
  };
  return { peeking, screenRef, handlers };
}
