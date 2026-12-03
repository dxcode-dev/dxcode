/**
 * The limit brands reject what no table wrote (`pnpm check` compiles this):
 * a number is no `PluginLimit`, and an object with a refusal's fields is no
 * `LimitRefusal`; only `PLUGIN_LIMITS` and `limitRefusal` make them, and
 * `textOfAtMost` takes only a limit. Each
 * `@ts-expect-error` fails the check if the line starts to compile.
 */
import {
  type LimitRefusal,
  limitRefusal,
  PLUGIN_LIMITS,
  type PluginLimit,
} from "../src/limits.js";
import { textOfAtMost } from "../src/schemas.js";

const fromTable: PluginLimit = PLUGIN_LIMITS["conversations.receive"].keyDays;

// @ts-expect-error A plain number is not a limit.
const local: PluginLimit = 64;

const built: LimitRefusal = limitRefusal(
  "limit_reached",
  fromTable,
  (most) => `At most ${most}.`,
);

// @ts-expect-error A hand-built refusal, even from a table limit, is not one.
const handBuilt: LimitRefusal = {
  refusal: "limit_reached",
  limit: fromTable,
  message: "At most 7.",
};

// @ts-expect-error Nor is one built from a plain number.
limitRefusal("too_large", 64, (most) => `At most ${most}.`);

// A schema's text limit is the table's too.
const fromTableText = textOfAtMost(PLUGIN_LIMITS["asks.get"].idChars);

// @ts-expect-error A plain number is no text limit.
const localText = textOfAtMost(128);

export { built, fromTableText, handBuilt, local, localText };
