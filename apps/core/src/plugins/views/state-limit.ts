import {
  type LimitRefusal,
  limitRefusal,
  PLUGIN_LIMITS,
} from "@dxcode/plugin-api";

/** A view state write refused for the state's size. */
export interface ViewStateTooLarge {
  readonly ok: false;
  readonly code: "too-large";
  readonly message: string;
  /** The state's limit, which the plugin is refused with. */
  readonly limit: LimitRefusal;
}

/**
 * A view's state over its limit, for an installed plugin's views and a
 * draft's alike: refused with the limit's refusal, its sentence built from
 * the table with `limitRefusal`. Example: a state of 600,000 bytes reads
 * "…would be 600,000 bytes; a view's state is at most 524,288…".
 */
export const stateTooLarge = (
  viewId: string,
  bytes: number,
): ViewStateTooLarge => {
  const limit = limitRefusal(
    "too_large",
    PLUGIN_LIMITS["views.set"].stateBytes,
    (most) =>
      `The view ${viewId}'s state would be ${bytes.toLocaleString("en-US")} bytes; a view's state is at most ${most}. Keep fewer rows or shorter values.`,
  );
  return { ok: false, code: "too-large", message: limit.message, limit };
};
