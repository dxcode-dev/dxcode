/**
 * Prints the input fields of every plugin operation and the payload fields of
 * every hook, as JSON: what `scripts/check-skill-reference.mjs` holds the
 * building-plugins skill's prose to.
 *
 *   tsx scripts/operation-fields.ts
 */
import { PLUGIN_HOOKS, PLUGIN_OPERATIONS } from "../src/index.js";

const fieldsOf = (schema: unknown): ReadonlyArray<string> =>
  schema !== null &&
  (typeof schema === "object" || typeof schema === "function") &&
  "fields" in schema &&
  typeof schema.fields === "object" &&
  schema.fields !== null
    ? Object.keys(schema.fields)
    : [];

const operations = Object.fromEntries(
  Object.entries(PLUGIN_OPERATIONS).map(([name, operation]) => [
    name,
    fieldsOf((operation as { readonly input?: unknown }).input),
  ]),
);
const hooks = Object.fromEntries(
  Object.entries(PLUGIN_HOOKS).map(([name, hook]) => [
    name,
    fieldsOf((hook as { readonly payload?: unknown }).payload),
  ]),
);
console.log(JSON.stringify({ operations, hooks }));
