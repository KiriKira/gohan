import { useCallback, useRef } from "react";

/**
 * Lets a plain mouse wheel scroll a horizontal strip (no Shift needed). The strip snaps to its
 * items, so each wheel notch moves one item, smoothly. Trackpad sideways swipes stay native, and
 * at either end the wheel goes back to scrolling the page.
 */
export function useWheelX<T extends HTMLElement>() {
  const cleanup = useRef<(() => void) | null>(null);
  // A callback ref: the strip may appear after the first render (when the place has loaded)
  return useCallback((el: T | null) => {
    cleanup.current?.();
    cleanup.current = null;
    if (!el) return;
    let acc = 0;
    let busyUntil = 0;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
      const dir = Math.sign(e.deltaY);
      const max = el.scrollWidth - el.clientWidth;
      if (max <= 1 || (dir < 0 && el.scrollLeft <= 1) || (dir > 0 && el.scrollLeft >= max - 1)) return;
      e.preventDefault();
      const now = performance.now();
      if (now < busyUntil) return;
      // Trackpads send many small deltas, a wheel notch ~100: move once enough has built up
      acc = Math.sign(acc) === dir ? acc + e.deltaY * (e.deltaMode === 1 ? 40 : 1) : e.deltaY;
      if (Math.abs(acc) < 40) return;
      acc = 0;
      busyUntil = now + 250;
      const item = [...el.children].find((c) => (c as HTMLElement).offsetWidth > 0) as HTMLElement | undefined;
      el.scrollBy({ left: dir * ((item?.offsetWidth ?? 160) + 6), behavior: "smooth" });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    cleanup.current = () => el.removeEventListener("wheel", onWheel);
  }, []);
}
