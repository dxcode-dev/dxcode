/**
 * Where the reader is inside the turn that crosses the top of the
 * transcript.
 *
 * The virtualizer sees only a turn's height. When the turn that crosses the
 * top edge changes height, it cannot tell growth above the reader's line (a
 * screenshot loading higher up in a long answer), which moves what they read,
 * from growth below it (a streaming reply), which moves nothing. This keeps
 * an element at that line and its offset in the turn, so a resize can tell
 * how far the reader's content moved.
 */
export interface TranscriptReadingLine {
  /**
   * Follows the viewport's scroll; returns its release. `measured` tells
   * whether the virtualizer has measured `turn` at `height`.
   */
  readonly attach: (
    viewport: HTMLElement,
    measured: (turn: HTMLElement, height: number) => boolean,
  ) => () => void;
  /** Finds the element at the line again on the next frame. */
  readonly refresh: () => void;
  /**
   * How far the content at the reader's line moved inside `turn` since it
   * was last found, or `undefined` when `turn` does not cross the top edge.
   * Counts the move as seen.
   */
  readonly shift: (turn: Element) => number | undefined;
}

// A code block can hold thousands of line elements; stop descending there.
const MAX_CHILDREN = 200;
const MAX_DEPTH = 16;

/**
 * The first element in `turn`, in reading order, whose top is at or below
 * `line` (a viewport y). Descends only into the child that crosses the line,
 * and settles for that child when it cannot descend further.
 */
const elementAtLine = (turn: Element, line: number) => {
  let parent = turn;
  for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
    if (parent.children.length > MAX_CHILDREN) return parent;
    let crossing: Element | undefined;
    for (const child of parent.children) {
      const box = child.getBoundingClientRect();
      if (box.height === 0) continue;
      if (box.top >= line) return child;
      if (box.bottom > line) {
        crossing = child;
        break;
      }
    }
    if (crossing === undefined) return parent === turn ? undefined : parent;
    parent = crossing;
  }
  return parent;
};

/** `turnSelector` matches each rendered turn's measured element. */
export const createTranscriptReadingLine = (
  turnSelector: string,
): TranscriptReadingLine => {
  let viewport: HTMLElement | undefined;
  let measured: (turn: HTMLElement, height: number) => boolean = () => true;
  let frame: number | undefined;
  let found: { turn: Element; element: Element; offset: number } | undefined;
  const find = () => {
    frame = undefined;
    if (viewport === undefined || !viewport.isConnected) {
      found = undefined;
      return;
    }
    const line = viewport.getBoundingClientRect().top;
    for (const turn of viewport.querySelectorAll<HTMLElement>(turnSelector)) {
      const box = turn.getBoundingClientRect();
      if (box.top >= line || box.bottom <= line) continue;
      // Animation frames run before resize observers: a turn that grew in
      // this frame is laid out at its new height before the virtualizer
      // hears of it. Keep the element found before, so that resize still
      // shows how far the reader's content moved.
      if (found?.turn === turn && !measured(turn, box.height)) return;
      found = undefined;
      const element = elementAtLine(turn, line);
      if (element !== undefined)
        found = {
          turn,
          element,
          offset: element.getBoundingClientRect().top - box.top,
        };
      return;
    }
    found = undefined;
  };
  const refresh = () => {
    if (frame === undefined && viewport !== undefined)
      frame = requestAnimationFrame(find);
  };
  return {
    attach: (element, isMeasured) => {
      viewport = element;
      measured = isMeasured;
      element.addEventListener("scroll", refresh, { passive: true });
      refresh();
      return () => {
        element.removeEventListener("scroll", refresh);
        if (frame !== undefined) cancelAnimationFrame(frame);
        frame = undefined;
        found = undefined;
        if (viewport === element) viewport = undefined;
      };
    },
    refresh,
    shift: (turn) => {
      if (found?.turn !== turn || !found.element.isConnected) return undefined;
      const offset =
        found.element.getBoundingClientRect().top -
        turn.getBoundingClientRect().top;
      const moved = offset - found.offset;
      found.offset = offset;
      return moved;
    },
  };
};
