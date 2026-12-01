import type {
  AssistantMessageEventStream,
  Model,
  SimpleStreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createFauxCore,
  fauxAssistantMessage,
} from "@earendil-works/pi-ai/providers/faux";

/** What the test model stub answers to every prompt. */
export const MODEL_STUB_REPLY =
  "Test model stub: Workers AI is off on this deployment, so this fixed reply stands in for a model's answer. No model was called." as const;

/**
 * The test model stub that answers for the built-in deployment connection
 * on branch previews and staging, where Workers AI is off
 * (`deploymentModelStubEnabled`). It answers every prompt with
 * `MODEL_STUB_REPLY` and calls no tools, so a turn completes and the
 * staging journey keeps working, and no model is called. A journey that
 * needs a real model's work deploys its stage with Workers AI on.
 */
export const streamModelStub = (
  model: Model<string>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream => {
  const core = createFauxCore({
    api: model.api,
    provider: model.provider,
    models: [{ id: model.id, reasoning: false }],
    tokenSize: { min: 4, max: 4 },
  });
  core.setResponses([fauxAssistantMessage(MODEL_STUB_REPLY)]);
  return core.streamSimple(model, context, options);
};
