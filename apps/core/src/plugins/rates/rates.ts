/**
 * plugins/rates/'s one way in: what code outside plugins/rates/ imports
 * statically today, and nothing more (entry-bypass). A lazy import() may
 * keep reaching an inner file.
 */

export type { AdmittedRate, CallCounts } from "./admission.js";
export {
  admitInCall,
  admitRates,
  countedRates,
  pruneRateAdmissions,
  releaseInCall,
  releaseRates,
} from "./admission.js";
