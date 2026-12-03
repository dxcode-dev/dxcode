import type * as React from "react";
import type { ModelSpecDraft } from "../model-spec.js";
import { formatTokens, parseAmount, parseTokens } from "../token-amounts.js";
import { Checkbox } from "./checkbox.js";
import { Field } from "./field.js";
import { Input } from "./input.js";
import "./model-spec-fields.css";

/** "1,048,576" reads back as "1M"; a value typed as "1M" needs no echo. */
const tokensHint = (typed: string, tokens: number | undefined) =>
  tokens === undefined ||
  formatTokens(tokens).toLowerCase() === typed.trim().toLowerCase()
    ? undefined
    : formatTokens(tokens);

const tokensError = (value: string, parsed: number | undefined) =>
  value.trim() !== "" && parsed === undefined
    ? "Tokens, such as 200K or 1M."
    : undefined;

const priceError = (value: string) =>
  value.trim() !== "" && parseAmount(value) === undefined
    ? "0 or more."
    : undefined;

function PriceField({
  id,
  label,
  placeholder,
  value,
  onValueChange,
}: {
  readonly id: string;
  readonly label: string;
  readonly placeholder: string;
  readonly value: string;
  readonly onValueChange: (value: string) => void;
}) {
  const error = priceError(value);
  return (
    <Field id={id} label={label} {...(error === undefined ? {} : { error })}>
      <Input
        id={id}
        size="md"
        type="number"
        inputMode="decimal"
        min={0}
        step="any"
        placeholder={placeholder}
        value={value}
        onChange={(event) => onValueChange(event.target.value)}
      />
    </Field>
  );
}

/**
 * The limits, abilities and list price of a model dx's catalog doesn't
 * describe (or describes wrongly): Admin → dx models and a Custom URL
 * model's details. `children` go first, such as a model to copy from.
 */
export function ModelSpecFields({
  idPrefix,
  legend = "About this model",
  draft,
  onChange,
  currency = "USD",
  children,
}: {
  /** Prefix of every field id, such as `dx-model`. */
  readonly idPrefix: string;
  readonly legend?: string;
  readonly draft: ModelSpecDraft;
  readonly onChange: (change: Partial<ModelSpecDraft>) => void;
  /** The price's currency; dollars show as `$`. */
  readonly currency?: string;
  readonly children?: React.ReactNode;
}) {
  const context = parseTokens(draft.contextWindow);
  const output = parseTokens(draft.maxTokens);
  const symbol = currency === "USD" ? "$" : currency;
  const contextHint = tokensHint(draft.contextWindow, context);
  const contextError = tokensError(draft.contextWindow, context);
  const outputHint = tokensHint(draft.maxTokens, output);
  const outputError =
    tokensError(draft.maxTokens, output) ??
    (output !== undefined && context !== undefined && output > context
      ? "More than the context window."
      : undefined);
  return (
    <fieldset className="model-spec-fields">
      <legend>{legend}</legend>
      {children}
      <div className="model-spec-pair">
        <Field
          id={`${idPrefix}-context`}
          label="Context window"
          {...(contextHint === undefined ? {} : { hint: contextHint })}
          {...(contextError === undefined ? {} : { error: contextError })}
        >
          <Input
            id={`${idPrefix}-context`}
            size="md"
            inputMode="numeric"
            placeholder="200K"
            value={draft.contextWindow}
            onChange={(event) =>
              onChange({ contextWindow: event.target.value })
            }
          />
        </Field>
        <Field
          id={`${idPrefix}-max-tokens`}
          label="Output limit"
          {...(outputHint === undefined ? {} : { hint: outputHint })}
          {...(outputError === undefined ? {} : { error: outputError })}
        >
          <Input
            id={`${idPrefix}-max-tokens`}
            size="md"
            inputMode="numeric"
            placeholder="32K"
            value={draft.maxTokens}
            onChange={(event) => onChange({ maxTokens: event.target.value })}
          />
        </Field>
      </div>
      <div className="model-spec-checks">
        <label htmlFor={`${idPrefix}-reasoning`}>
          <Checkbox
            id={`${idPrefix}-reasoning`}
            checked={draft.reasoning}
            onChange={(event) => onChange({ reasoning: event.target.checked })}
          />
          Reasons (thinking levels)
        </label>
        <label htmlFor={`${idPrefix}-vision`}>
          <Checkbox
            id={`${idPrefix}-vision`}
            checked={draft.vision}
            onChange={(event) => onChange({ vision: event.target.checked })}
          />
          Reads images
        </label>
      </div>
      <div className="model-spec-pair">
        <PriceField
          id={`${idPrefix}-list-in`}
          label={`Input ${symbol} per 1M`}
          placeholder="0"
          value={draft.input}
          onValueChange={(input) => onChange({ input })}
        />
        <PriceField
          id={`${idPrefix}-list-out`}
          label={`Output ${symbol} per 1M`}
          placeholder="0"
          value={draft.output}
          onValueChange={(value) => onChange({ output: value })}
        />
        <PriceField
          id={`${idPrefix}-list-cache-read`}
          label={`Cached input ${symbol} per 1M`}
          placeholder="Same as input"
          value={draft.cacheRead}
          onValueChange={(cacheRead) => onChange({ cacheRead })}
        />
        <PriceField
          id={`${idPrefix}-list-cache-write`}
          label={`Cache write ${symbol} per 1M`}
          placeholder="Same as input"
          value={draft.cacheWrite}
          onValueChange={(cacheWrite) => onChange({ cacheWrite })}
        />
      </div>
    </fieldset>
  );
}
