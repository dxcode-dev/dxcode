import { useQuery } from "@tanstack/react-query";
import * as React from "react";
import { useEventSubscription } from "../../../shared/hooks/use-event-subscription.js";
import { useMountEffect } from "../../../shared/hooks/use-mount-effect.js";
import { ViewLiveContext } from "../../../shared/realtime/live.js";
import { Button } from "../../../shared/ui/button.js";
import { Notice } from "../../../shared/ui/notice.js";
import { dataViewStateQueryOptions } from "../data-view/data-view-queries.js";
import { watchView } from "../data-view/view-watches.js";
import {
  screenFrameAllow,
  screenFrameAllowAttribute,
} from "./screen-frame-allow.js";
import {
  closeScreen,
  hostScreenFrame,
  installScreenHost,
  subscribeScreenHostEvents,
  tellViewChanged,
} from "./screen-host.js";
import {
  dismissUpdated,
  reloadScreen,
  type ScreenEntry,
  type ScreenWatch,
  screenDocumentUrl,
  screenPlace,
  screenStore,
  setScreenLink,
} from "./screen-store.js";
import "./screens.css";

/**
 * Every live plugin screen, mounted beside the router as Huddles' layer is,
 * so a screen survives every route change (wiki/plugin-screens-design.md,
 * "Where a screen is shown"). Each frame is drawn over its tab's slot, in a
 * corner when docked, or out of sight, and is never moved in the DOM:
 * moving an iframe reloads it, which would drop a call.
 *
 * Example: Priya's Huddle room fills its tab; she opens Settings, and the
 * same frame shrinks into the corner at the size the screen declared,
 * still running.
 */

export interface ScreenLayerProps {
  /** The screen moved to a sub-path: change the shell's address to match. */
  readonly onNavigate: (key: string, path: string) => void;
  /** An uncaught error after a screen started, for the log. */
  readonly onScreenError?: (key: string, message: string) => void;
}

const noSnapshot = () => undefined;

/** The slot's box in the viewport, as `left,top,width,height`. */
const useSlotBox = (slot: HTMLElement | undefined) => {
  const read = () => {
    if (slot === undefined || !slot.isConnected) return "";
    const box = slot.getBoundingClientRect();
    return [box.left, box.top, box.width, box.height]
      .map((value) => Math.round(value))
      .join(",");
  };
  const subscribe = (notify: () => void) => {
    if (slot === undefined) return () => undefined;
    const observer = new ResizeObserver(notify);
    observer.observe(slot);
    window.addEventListener("resize", notify);
    window.addEventListener("scroll", notify, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", notify);
      window.removeEventListener("scroll", notify, true);
    };
  };
  return React.useSyncExternalStore(subscribe, read, read);
};

/** One view a screen watches: its state's watch token, then each change. */
function ScreenViewWatch({
  entry,
  watch,
}: {
  readonly entry: ScreenEntry;
  readonly watch: ScreenWatch;
}) {
  const hub = React.use(ViewLiveContext);
  const address = {
    source: { kind: "page" as const },
    plugin: entry.descriptor.plugin,
    view: watch.view,
    installId: entry.descriptor.installId,
    integrity: "",
  };
  const state = useQuery(dataViewStateQueryOptions(address));
  const token = state.data?.watch;
  const stateKey = state.data?.key;
  const subscribe = () => {
    if (hub === undefined || token === undefined || stateKey === undefined)
      return () => undefined;
    return watchView(hub, token, stateKey, () =>
      tellViewChanged(watch.key, watch.id),
    );
  };
  React.useSyncExternalStore(subscribe, noSnapshot, noSnapshot);
  return null;
}

function ScreenFrame({
  entry,
  link,
}: {
  readonly entry: ScreenEntry;
  readonly link: string | undefined;
}) {
  const { descriptor } = entry;
  const place = screenPlace(entry);
  const box = useSlotBox(entry.slot);
  const [left, top, width, height] = box.split(",").map(Number);
  const style: React.CSSProperties =
    place === "tab" && box !== ""
      ? { left, top, width, height }
      : // A screen declares its dock's size exactly when it may dock.
        place === "dock" && descriptor.dock !== undefined
        ? { width: descriptor.dock.width, height: descriptor.dock.height }
        : {};
  const allow = screenFrameAllowAttribute(screenFrameAllow(descriptor.allow));
  const { key } = descriptor;
  const { generation } = entry;
  // One host per frame document: the frame's key and generation name it, so
  // a render that changes neither keeps the same host.
  const frameRef = (frame: HTMLIFrameElement | null) => {
    const target = frame?.contentWindow;
    if (frame === null || target === null || target === undefined) return;
    return hostScreenFrame(key, generation, target);
  };
  const narrow =
    descriptor.minWidth !== undefined &&
    place === "tab" &&
    width !== undefined &&
    width < descriptor.minWidth;
  return (
    <section
      className="screen-layer-item"
      data-place={place}
      data-status={entry.status}
      style={style}
      aria-label={descriptor.title}
    >
      <div className="screen-layer-notices">
        {entry.status === "failed" ? (
          <Notice
            tone="danger"
            title={`${descriptor.pluginTitle}'s screen failed`}
            description={entry.failure}
            actions={
              <Button
                size="xs"
                variant="outline"
                onClick={() => reloadScreen(descriptor.key)}
              >
                Reload
              </Button>
            }
          />
        ) : null}
        {entry.waiting !== undefined && entry.status !== "failed" ? (
          <Notice
            title="Update ready"
            description={`${descriptor.pluginTitle} ${entry.waiting.version} waits until this screen is done.`}
            actions={
              <Button
                size="xs"
                variant="outline"
                onClick={() => reloadScreen(descriptor.key)}
              >
                Reload
              </Button>
            }
          />
        ) : null}
        {entry.updatedTo !== undefined ? (
          <Notice
            title={`Updated to ${entry.updatedTo}`}
            onDismiss={() => dismissUpdated(descriptor.key)}
          />
        ) : null}
        {narrow ? (
          <Notice
            tone="warning"
            title="Made for a wider screen"
            description={`${descriptor.title} is made for ${descriptor.minWidth} pixels or more.`}
          />
        ) : null}
        {link === undefined ? null : (
          <Notice
            title="Open this link?"
            description={link}
            actions={
              <>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    window.open(link, "_blank", "noopener,noreferrer");
                    setScreenLink(key, undefined);
                  }}
                >
                  Open
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => setScreenLink(key, undefined)}
                >
                  Cancel
                </Button>
              </>
            }
          />
        )}
      </div>
      {place === "dock" ? (
        <div className="screen-layer-dock-bar">
          <span className="screen-layer-dock-title">{descriptor.title}</span>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => closeScreen(descriptor.key)}
          >
            Close
          </Button>
        </div>
      ) : null}
      {/* react-doctor-disable-next-line react-doctor/iframe-missing-sandbox -- An admin's screen runs with dx's origin on purpose (wiki/plugin-screens-design.md, "How the code reaches the browser", option C): unsandboxed, so it keeps RTC and can draw into its pop-out; the frame's allow and Core's document policy bound it. */}
      <iframe
        key={entry.generation}
        ref={frameRef}
        className="screen-layer-frame"
        title={descriptor.title}
        src={screenDocumentUrl(entry)}
        allow={allow}
        data-screen={descriptor.key}
      />
    </section>
  );
}

export function ScreenLayer({ onNavigate, onScreenError }: ScreenLayerProps) {
  const { screens, watches, links } = React.useSyncExternalStore(
    screenStore.subscribe,
    screenStore.snapshot,
    screenStore.snapshot,
  );
  // The pop-out opener on this window, the screens' places, and dx's theme
  // from the shell's document root, for as long as the layer lives.
  useMountEffect(installScreenHost);
  useEventSubscription(subscribeScreenHostEvents, (event) => {
    if (event.type === "navigate") onNavigate(event.key, event.path);
    else onScreenError?.(event.key, event.message);
  });
  return (
    <div className="screen-layer">
      {screens.map((entry) => (
        <React.Fragment key={entry.descriptor.key}>
          <ScreenFrame entry={entry} link={links[entry.descriptor.key]} />
          {watches.flatMap((watch) =>
            watch.key === entry.descriptor.key &&
            watch.generation === entry.generation
              ? [<ScreenViewWatch key={watch.id} entry={entry} watch={watch} />]
              : [],
          )}
        </React.Fragment>
      ))}
    </div>
  );
}

export default ScreenLayer;
