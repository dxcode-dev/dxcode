/**
 * Core's refusals take a limit only from the table (Core's typecheck
 * compiles this; nothing imports it): `refused`, `PluginRefused`, and its
 * subclasses take `limit_reached` and `too_large` only as a `limitRefusal`,
 * `passOn` takes only a code that is not a limit's (a limit's arrives as
 * its `LimitRefusal`), and plugin storage's refusal takes a limit's code
 * only through `PluginStoreRefused.limit`. Each `@ts-expect-error` fails the typecheck if the line starts to
 * compile.
 */

import { PluginOperationRefusal } from "@dx/domain";
import {
  limitRefusal,
  PLUGIN_LIMITS,
  type PluginRefusal,
} from "@dxcode/plugin-api";
import { PluginStoreRefused } from "../store/store.js";
import {
  PluginRefused,
  passOn,
  plainRefusalOfCode,
  refusalOfCode,
  refused,
} from "./refusal.js";
import { PluginShellRefused } from "./shell.js";

const fromTable = limitRefusal(
  "limit_reached",
  PLUGIN_LIMITS["tools.call"].perCall,
  (most) => `A plugin tool call may call at most ${most} tools.`,
);

/** A dx module's refusal for anything but a limit: its code. */
export class Missing extends PluginOperationRefusal {
  readonly refusal = "not_found";
}

/** A dx module's refusal for a limit: the LimitRefusal itself. */
export class Full extends PluginOperationRefusal {
  readonly refusal = fromTable;
}

/** A dx module's limit code with a sentence of its own does not compile. */
export class HandWritten extends PluginOperationRefusal {
  // @ts-expect-error A limit's bare code: the class takes its LimitRefusal.
  readonly refusal = "too_large";
}

export const proofs = [
  refused(fromTable),
  refused("not_found", "No such ask."),
  new PluginShellRefused(fromTable),
  // A dx function's answer, passed on: never as a limit's.
  passOn(plainRefusalOfCode("not-found"), "No such view."),
  // @ts-expect-error A dx function's limit code with a sentence written
  // elsewhere: a limit's arrives as its LimitRefusal.
  passOn(refusalOfCode("too-long"), "A key is at most 256 characters."),
  // @ts-expect-error A limit's refusal with a hand-written sentence.
  refused("limit_reached", "A plugin call may call at most 32 tools."),
  // @ts-expect-error Nor too_large.
  refused("too_large", "At most 30,000 characters."),
  // @ts-expect-error Nor through the class.
  new PluginRefused("too_large", "At most 30,000 characters."),
  // @ts-expect-error Nor through a subclass.
  new PluginShellRefused("limit_reached", "At most 32 commands."),
  // @ts-expect-error Nor passed on, written out.
  passOn("limit_reached", "At most 32 tools."),
  // @ts-expect-error Nor cast to a union that holds a limit's code.
  passOn("limit_reached" as PluginRefusal, "At most 32 tools."),
  // A storage refusal built from the table.
  refused(PluginStoreRefused.limit(fromTable).refused as typeof fromTable),
  new PluginStoreRefused({ refusal: "bad_input", message: "A key is text." }),
  // @ts-expect-error A storage refusal for a limit, built by hand.
  new PluginStoreRefused({ refusal: "too_large", message: "At most 9." }),
];
