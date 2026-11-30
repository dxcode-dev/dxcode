/**
 * Whether the reader is scrolling the transcript on iOS WebKit.
 *
 * There, writing `scrollTop` during a touch or momentum scroll stops the
 * scroll, so TanStack Virtual holds every scroll correction until the scroll
 * settles (its `isIOSWebKit` check, repeated here). Meanwhile anything that
 * changes height above the viewport moves what the reader sees: older turns
 * arriving, or a turn measured for the first time as it scrolls into range.
 * The transcript uses this activity to make those changes only while the
 * scroll is still, where the virtualizer corrects them in the same frame.
 * Elsewhere corrections apply at once, and the activity stays idle.
 */
export interface TranscriptScrollActivity {
  /** False where corrections apply at once; the activity is then always idle. */
  readonly enabled: boolean;
  /**
   * Follows the transcript's scroll and touches, and calls `onStill` each
   * time they settle; returns its release.
   */
  readonly attach: (element: HTMLElement, onStill: () => void) => () => void;
  readonly subscribe: (listener: () => void) => () => void;
  /** True from a touch or scroll until it has been still for a moment. */
  readonly getSnapshot: () => boolean;
}

/**
 * Longer than the virtualizer's own settle window (150 ms after the last
 * scroll event or touch end), so a correction made after it is never held.
 */
const SETTLE_MS = 250;

/** TanStack Virtual's `isIOSWebKit`: iPhone, iPod, and iPad, iPadOS included. */
export const holdsScrollCorrections = (): boolean => {
  if (typeof navigator === "undefined") return false;
  if (/iP(hone|od|ad)/.test(navigator.userAgent)) return true;
  // iPadOS reports a Mac; touch points tell it apart.
  return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 0;
};

export const createTranscriptScrollActivity = (
  enabled = holdsScrollCorrections(),
): TranscriptScrollActivity => {
  const listeners = new Set<() => void>();
  let onStill: (() => void) | undefined;
  let active = false;
  let touching = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const set = (next: boolean) => {
    if (active === next) return;
    active = next;
    for (const listener of listeners) listener();
    if (!next) onStill?.();
  };
  const settle = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!touching) set(false);
    }, SETTLE_MS);
  };
  return {
    enabled,
    attach: (element, still) => {
      if (!enabled) return () => undefined;
      onStill = still;
      const onScroll = () => {
        set(true);
        settle();
      };
      const onTouchStart = () => {
        touching = true;
        clearTimeout(timer);
        set(true);
      };
      const onTouchEnd = () => {
        touching = false;
        settle();
      };
      const options = { passive: true } as const;
      element.addEventListener("scroll", onScroll, options);
      element.addEventListener("touchstart", onTouchStart, options);
      element.addEventListener("touchend", onTouchEnd, options);
      element.addEventListener("touchcancel", onTouchEnd, options);
      return () => {
        element.removeEventListener("scroll", onScroll);
        element.removeEventListener("touchstart", onTouchStart);
        element.removeEventListener("touchend", onTouchEnd);
        element.removeEventListener("touchcancel", onTouchEnd);
        clearTimeout(timer);
        touching = false;
        onStill = undefined;
        set(false);
      };
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => active,
  };
};
