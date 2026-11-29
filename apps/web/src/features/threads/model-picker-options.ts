import {
  type ChoicesData,
  type GraphData,
  RAW_MODEL_DEFAULT_EFFORT,
  THREAD_MODEL_EFFORTS,
  threadModelEffort,
} from "@dx/api";
import { isClaudeCodeModel, type ModeId, type ThinkingLevel } from "@dx/domain";
import {
  choicesModelName,
  modelDisplayName,
} from "../../shared/model-display-name.js";

/**
 * The New Thread model picker. A Thread starts on one model at one effort;
 * the picker lists every model the person can run, under the route that
 * serves it, below the Recommended model new Threads start on. There are no modes:
 * an older Thread started on a mode keeps resolving it on the server.
 */

/** The picker's value for the Recommended model. */
export const RECOMMENDED = "recommended";

/** The mode slot whose model is Recommended; Settings → Models edits it. */
export const RECOMMENDED_MODE: ModeId = "medium";

/** The efforts the picker offers, lowest first. */
export const EFFORTS: ReadonlyArray<ThinkingLevel> = THREAD_MODEL_EFFORTS;

export { RAW_MODEL_DEFAULT_EFFORT };

/** The mode slot a model stands in for, as Choices reports it. */
export const modeSlot = (choices: ChoicesData | undefined, mode: ModeId) =>
  choices?.modes.find((entry) => entry.mode === mode);

/** Who pays for a model served by a connection, in a few words. */
export const payerLabel = (
  connectionName: string | null | undefined,
  connection?: GraphData["connections"][number],
) => {
  if (!connectionName) return "Not served";
  if (connection?.kind === "deployment") return "Included with dx";
  return connection?.scope === "workspace"
    ? `${connectionName} · workspace`
    : connectionName;
};

/** The picker's value for what the composer holds. */
export const pickerValue = (
  model: string | undefined,
  pluginAgentMode: string | undefined,
) =>
  pluginAgentMode !== undefined
    ? pluginAgentMode
    : model === undefined
      ? RECOMMENDED
      : `model:${model}`;

/**
 * The model and effort a new Thread runs on, as the composer shows and sends
 * it. Recommended (no model picked) runs the Recommended slot's model at its
 * effort unless another effort was picked. A model without reasoning takes
 * no effort.
 */
export const resolvedPick = ({
  choices,
  model,
  effort,
}: {
  readonly choices: ChoicesData | undefined;
  readonly model: string | undefined;
  readonly effort: ThinkingLevel | undefined;
}):
  | {
      readonly recommended: boolean;
      readonly model: string;
      readonly name: string;
      readonly effort: ThinkingLevel | undefined;
      readonly claudeCode: boolean;
    }
  | undefined => {
  if (model === undefined) {
    const slot = modeSlot(choices, RECOMMENDED_MODE);
    if (slot === undefined) return undefined;
    const served = choices?.models.find(
      ({ canonical }) => canonical === slot.config.model,
    );
    return {
      recommended: true,
      model: slot.config.model,
      name: modelDisplayName(slot.modelName),
      effort:
        served?.reasoning === false
          ? undefined
          : (effort ?? slot.config.thinking),
      claudeCode: false,
    };
  }
  return {
    recommended: false,
    model,
    name: modelDisplayName(choicesModelName(choices, model) ?? model),
    effort: threadModelEffort(choices, model, effort),
    claudeCode: isClaudeCodeModel(model),
  };
};
