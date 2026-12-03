import { parseCustomModelLines } from "@dx/domain";
import type { ModelSpecValue } from "../../../shared/model-spec.js";

/**
 * The Custom URL models textarea, parsed with line-numbered errors. Any
 * model the endpoint serves is accepted, listed in a catalog or not.
 */
export const parseCustomModelsText = parseCustomModelLines;

/** Each saved model's details, by the id its textarea line names. */
export const customModelSpecs = (
  models: ReadonlyArray<{ canonical: string; spec?: ModelSpecValue }> = [],
): ReadonlyMap<string, ModelSpecValue> =>
  new Map(
    models.flatMap(({ canonical, spec }) =>
      spec === undefined ? [] : [[canonical, spec] as const],
    ),
  );

/** The parsed models with the details entered for them. */
export const withModelSpecs = <Model extends { readonly canonical: string }>(
  models: ReadonlyArray<Model>,
  specs: ReadonlyMap<string, ModelSpecValue>,
): ReadonlyArray<Model & { spec?: ModelSpecValue }> =>
  models.map((model) => {
    const spec = specs.get(model.canonical);
    return spec === undefined ? model : { ...model, spec };
  });

/** A model an endpoint listed, with the limits and prices its list reports. */
export interface DiscoveredModel {
  readonly id: string;
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly price?: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead?: number;
    readonly cacheWrite?: number;
  };
}

/** The most models a Custom URL serves (MAX_CONNECTION_MODELS). */
const MAX_MODELS = 100;

/**
 * The textarea and details after an endpoint's list: its models the
 * textarea lacks are appended, up to 100 lines, and a model of the textarea
 * without details gets the context window and price the list reports (an output limit it
 * does not report is the smaller of 16K and the window). Typed lines and
 * details stay as they are.
 */
export const withDiscoveredModels = (
  modelsText: string,
  specs: ReadonlyMap<string, ModelSpecValue>,
  discovered: ReadonlyArray<DiscoveredModel>,
) => {
  const typed = parseCustomModelsText(modelsText).models;
  const known = new Set(typed.map(({ canonical }) => canonical));
  const room = Math.max(0, MAX_MODELS - typed.length);
  const fresh = discovered.filter(
    ({ id }) =>
      !known.has(parseCustomModelsText(id).models[0]?.canonical ?? id),
  );
  const added = fresh.slice(0, room);
  const lines = [modelsText.trimEnd(), ...added.map(({ id }) => id)].filter(
    (line) => line !== "",
  );
  const listed = new Set(
    parseCustomModelsText(lines.join("\n")).models.map(
      ({ canonical }) => canonical,
    ),
  );
  const next = new Map(specs);
  let detailed = 0;
  for (const model of discovered) {
    const canonical =
      parseCustomModelsText(model.id).models[0]?.canonical ?? model.id;
    if (!listed.has(canonical) || next.has(canonical)) continue;
    if (model.contextWindow === undefined || model.price === undefined)
      continue;
    next.set(canonical, {
      contextWindow: model.contextWindow,
      maxTokens: Math.min(model.maxTokens ?? 16_384, model.contextWindow),
      reasoning: false,
      vision: false,
      price: model.price,
    });
    detailed += 1;
  }
  return {
    modelsText: lines.join("\n"),
    specs: next,
    added: added.length,
    skipped: fresh.length - added.length,
    detailed,
  };
};

/**
 * What "Fill from endpoint" lists from: the endpoint and key being typed,
 * or a saved connection's stored key while its URL is unchanged.
 */
export const discoverRequest = (dialog: {
  readonly baseUrl: string;
  readonly format:
    | "openai-completions"
    | "openai-responses"
    | "anthropic-messages";
  readonly apiKey: string;
  readonly existing?: { readonly id: string; readonly baseUrl?: string };
}) =>
  dialog.apiKey !== "" && dialog.baseUrl.trim() !== ""
    ? {
        baseUrl: dialog.baseUrl.trim(),
        format: dialog.format,
        apiKey: dialog.apiKey,
      }
    : dialog.existing !== undefined &&
        dialog.existing.baseUrl === dialog.baseUrl
      ? { connectionId: dialog.existing.id }
      : undefined;

/** A saved connection's models as the textarea shows them. */
export const customModelsText = (
  models: ReadonlyArray<{ canonical: string; upstream?: string }> = [],
) =>
  models
    .map(
      ({ canonical, upstream }) =>
        `${canonical}${upstream === undefined ? "" : ` -> ${upstream}`}`,
    )
    .join("\n");
