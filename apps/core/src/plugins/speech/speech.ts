/**
 * plugins/speech/'s one way in: what code outside plugins/speech/ imports
 * statically today, and nothing more (entry-bypass). A lazy import() may
 * keep reaching an inner file.
 */

export type {
  DeploymentSpeechPreset,
  DeploymentSpeechSource,
  DeploymentSpeechUpstream,
} from "../deployment-speech.js";
export {
  admitSpeech,
  audioSeconds,
  dictationFrom,
  effectiveSpeechProviderId,
  recordTranscription,
  speechProviderFor,
} from "./transcription.js";
