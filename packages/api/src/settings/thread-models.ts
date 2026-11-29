import {
  CLAUDE_CODE_DEFAULT_EFFORT,
  CLAUDE_CODE_EFFORTS,
  isClaudeCodeModel,
  type ThinkingLevel,
} from "@dx/domain";
import type { ChoicesData, ServedModelChoiceData } from "./model-routing.js";

/**
 * The models a Thread can run on, and the pin that runs one, from the
 * owner's Choices. Every surface that starts or changes a Thread's model
 * reads it here: the composer's picker, list_agent_modes, and
 * create_thread, so a model one of them offers the others accept.
 */

/** The efforts a model that reasons offers, lowest first. */
export const THREAD_MODEL_EFFORTS: ReadonlyArray<ThinkingLevel> =
  CLAUDE_CODE_EFFORTS;

/** A pin without an effort runs at this one on the server (RAW_MODEL_THINKING). */
export const RAW_MODEL_DEFAULT_EFFORT: ThinkingLevel = "high";

/** A model a Thread can run on, as every surface offers it. */
export interface ThreadModelOption {
  readonly model: string;
  readonly name: string;
  /** The connection that serves it, as people see it. */
  readonly connection: string;
  /** Runs through Claude Code on the owner's Claude plan. */
  readonly claudeCode: boolean;
  /** Efforts it takes, lowest first; empty for a model without reasoning. */
  readonly efforts: ReadonlyArray<ThinkingLevel>;
  /** The effort it runs at when none is picked. */
  readonly defaultEffort: ThinkingLevel | undefined;
  readonly served: ServedModelChoiceData;
}

const option = (served: ServedModelChoiceData): ThreadModelOption => {
  const claudeCode = isClaudeCodeModel(served.canonical);
  const reasoning = claudeCode || served.reasoning;
  return {
    model: served.canonical,
    name: served.name,
    connection: served.connectionName,
    claudeCode,
    efforts: reasoning ? THREAD_MODEL_EFFORTS : [],
    defaultEffort: !reasoning
      ? undefined
      : claudeCode
        ? CLAUDE_CODE_DEFAULT_EFFORT
        : RAW_MODEL_DEFAULT_EFFORT,
    served,
  };
};

/**
 * Every model the owner can run a Thread on, Claude Code first, then each
 * connection's models in routing order.
 */
export const threadModelOptions = (
  choices: Pick<ChoicesData, "models"> | undefined,
): ReadonlyArray<ThreadModelOption> =>
  (choices?.models ?? [])
    .toSorted(
      (a, b) =>
        Number(isClaudeCodeModel(b.canonical)) -
        Number(isClaudeCodeModel(a.canonical)),
    )
    .map(option);

/** One offered model, or undefined when nothing serves it now. */
export const threadModelOption = (
  choices: Pick<ChoicesData, "models"> | undefined,
  model: string,
): ThreadModelOption | undefined => {
  const served = choices?.models.find(({ canonical }) => canonical === model);
  return served === undefined ? undefined : option(served);
};

/**
 * The effort a pin on `model` runs at: the one asked for, else its
 * default; none for a model the Choices list without reasoning. A model
 * they do not list, such as one nothing serves now, keeps an effort.
 */
export const threadModelEffort = (
  choices: Pick<ChoicesData, "models"> | undefined,
  model: string,
  effort: ThinkingLevel | undefined,
): ThinkingLevel | undefined => {
  const offered = threadModelOption(choices, model);
  if (offered !== undefined && offered.efforts.length === 0) return undefined;
  return (
    effort ??
    offered?.defaultEffort ??
    (isClaudeCodeModel(model)
      ? CLAUDE_CODE_DEFAULT_EFFORT
      : RAW_MODEL_DEFAULT_EFFORT)
  );
};

/**
 * Why a Thread cannot be pinned to `model` at `effort`, or undefined when
 * it can. A Claude Code model is checked against the plan's live catalog
 * when the Thread submits, so only its effort is checked here.
 */
export const threadModelRefusal = (
  choices: Pick<ChoicesData, "models"> | undefined,
  model: string,
  effort: ThinkingLevel | undefined,
): string | undefined => {
  const offered = threadModelOption(choices, model);
  if (offered === undefined && !isClaudeCodeModel(model))
    return `No connection of the owner serves ${model} now. Pick one of: ${threadModelOptions(
      choices,
    )
      .map(({ model }) => model)
      .join(", ")}.`;
  if (effort === undefined) return undefined;
  const efforts = offered?.efforts ?? THREAD_MODEL_EFFORTS;
  if (efforts.length === 0)
    return `${model} does not reason, so it takes no effort.`;
  if (!efforts.includes(effort))
    return `${model} takes effort ${efforts.join(", ")}, not ${effort}.`;
  return undefined;
};
