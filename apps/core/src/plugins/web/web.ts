/**
 * plugins/web/'s one way in: what code outside plugins/web/ imports
 * statically today, and nothing more (entry-bypass). A lazy import() may
 * keep reaching an inner file.
 */
export { createWebTools, webCapabilityInvoker } from "./tools.js";
