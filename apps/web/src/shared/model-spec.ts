import { formatTokens, parseAmount, parseTokens } from "./token-amounts.js";

/**
 * A model's limits, abilities and list price as typed and saved: the
 * values behind ModelSpecFields (shared/ui/model-spec-fields.tsx).
 */

/** A model's limits, abilities and list price per 1M tokens. */
export interface ModelSpecValue {
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly reasoning: boolean;
  readonly vision: boolean;
  readonly price: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead?: number;
    readonly cacheWrite?: number;
  };
}

/** A model's details as typed. */
export interface ModelSpecDraft {
  readonly contextWindow: string;
  readonly maxTokens: string;
  readonly reasoning: boolean;
  readonly vision: boolean;
  readonly input: string;
  readonly output: string;
  readonly cacheRead: string;
  readonly cacheWrite: string;
}

export const EMPTY_MODEL_SPEC: ModelSpecDraft = {
  contextWindow: "",
  maxTokens: "",
  reasoning: false,
  vision: false,
  input: "",
  output: "",
  cacheRead: "",
  cacheWrite: "",
};

const amountText = (value: number | undefined) =>
  value === undefined ? "" : String(value);

/** The draft that shows `spec`. */
export const modelSpecDraft = (spec: ModelSpecValue): ModelSpecDraft => ({
  contextWindow: String(spec.contextWindow),
  maxTokens: String(spec.maxTokens),
  reasoning: spec.reasoning,
  vision: spec.vision,
  input: String(spec.price.input),
  output: String(spec.price.output),
  cacheRead: amountText(spec.price.cacheRead),
  cacheWrite: amountText(spec.price.cacheWrite),
});

/** The details a draft saves, or undefined while a field isn't valid. */
export const modelSpecOf = (
  draft: ModelSpecDraft,
): ModelSpecValue | undefined => {
  const contextWindow = parseTokens(draft.contextWindow);
  const maxTokens = parseTokens(draft.maxTokens);
  const input = parseAmount(draft.input);
  const output = parseAmount(draft.output);
  const cacheRead =
    draft.cacheRead.trim() === "" ? null : parseAmount(draft.cacheRead);
  const cacheWrite =
    draft.cacheWrite.trim() === "" ? null : parseAmount(draft.cacheWrite);
  if (
    contextWindow === undefined ||
    maxTokens === undefined ||
    maxTokens > contextWindow ||
    input === undefined ||
    output === undefined ||
    cacheRead === undefined ||
    cacheWrite === undefined
  )
    return undefined;
  return {
    contextWindow,
    maxTokens,
    reasoning: draft.reasoning,
    vision: draft.vision,
    price: {
      input,
      output,
      ...(cacheRead === null ? {} : { cacheRead }),
      ...(cacheWrite === null ? {} : { cacheWrite }),
    },
  };
};

/** "200K context · 32K output · reasons · images · $2 / $8 per 1M". */
export const modelSpecSummary = (spec: ModelSpecValue, currency = "USD") => {
  const symbol = currency === "USD" ? "$" : `${currency} `;
  return [
    `${formatTokens(spec.contextWindow)} context`,
    `${formatTokens(spec.maxTokens)} output`,
    ...(spec.reasoning ? ["reasons"] : []),
    ...(spec.vision ? ["images"] : []),
    `${symbol}${spec.price.input} / ${symbol}${spec.price.output} per 1M`,
  ].join(" · ");
};
