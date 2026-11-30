import { useVirtualizer, type Virtualizer } from "@tanstack/react-virtual";

type TranscriptVirtualizer = Virtualizer<HTMLDivElement, Element>;

/**
 * TanStack Virtual's instance keeps its identity while its items and size
 * change, so the React Compiler skips any function that calls
 * `useVirtualizer`. This adapter is that one uncompiled function: it reads the
 * render values on every render and returns them as plain values, so the
 * compiled transcript caches its rows on them rather than on the instance.
 * Use the instance only in handlers and callbacks, never during render.
 *
 * `shouldAdjustScrollPositionOnItemSizeChange` is a field of the instance,
 * not an option, so the adapter sets it here.
 */
export function useTranscriptVirtualizer({
  shouldAdjustScrollPositionOnItemSizeChange,
  ...options
}: Parameters<typeof useVirtualizer<HTMLDivElement, Element>>[0] & {
  readonly shouldAdjustScrollPositionOnItemSizeChange?: TranscriptVirtualizer["shouldAdjustScrollPositionOnItemSizeChange"];
}) {
  const virtualizer = useVirtualizer(options);
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange =
    shouldAdjustScrollPositionOnItemSizeChange;
  return {
    virtualizer,
    virtualItems: virtualizer.getVirtualItems(),
    totalSize: virtualizer.getTotalSize(),
  };
}
