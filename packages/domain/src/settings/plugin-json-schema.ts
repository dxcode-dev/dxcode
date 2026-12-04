import { Cause, Exit, JsonSchema, Schema, SchemaRepresentation } from "effect";

/**
 * The JSON Schema subset a plugin declares for an event's data and an
 * export's input and output (wiki/plugin-events-design.md, "Typed
 * exports"). It has no `$ref` and no `pattern`, so a manifest carries no
 * reference to resolve and no slow regular expression. Effect builds the
 * check (`SchemaRepresentation.fromJsonSchemaDocument`), which runs in a
 * Worker without `eval`; dx adds no dependency for it.
 */

export const PLUGIN_SCHEMA_KEYWORDS = [
  "type",
  "properties",
  "required",
  "items",
  "enum",
  "const",
  "minimum",
  "maximum",
  "maxLength",
  "maxItems",
  "additionalProperties",
  "description",
] as const;

const KEYWORDS = new Set<string>(PLUGIN_SCHEMA_KEYWORDS);
const TYPES = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "array",
  "null",
]);
/** How deep one schema nests objects and arrays. */
const MAX_DEPTH = 8;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isScalar = (value: unknown) =>
  value === null ||
  typeof value === "string" ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value));
const isCount = (value: unknown) =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

/**
 * Why `schema` is outside the subset, naming where, or undefined when it is
 * inside. Example: "schema.properties.id uses pattern, which dx does not
 * check: use type, properties, ...".
 */
export const pluginSchemaProblem = (
  schema: unknown,
  at = "schema",
  depth = 0,
): string | undefined => {
  if (!isRecord(schema)) return `${at} must be an object.`;
  if (depth > MAX_DEPTH) return `${at} nests deeper than ${MAX_DEPTH} levels.`;
  for (const key of Object.keys(schema))
    if (!KEYWORDS.has(key))
      return `${at} uses ${key}, which dx does not check: use ${PLUGIN_SCHEMA_KEYWORDS.join(", ")}.`;
  const { type } = schema;
  if (
    type !== undefined &&
    !(typeof type === "string" && TYPES.has(type)) &&
    !(
      Array.isArray(type) &&
      type.length > 0 &&
      type.every((item) => typeof item === "string" && TYPES.has(item))
    )
  )
    return `${at}.type must be one of ${[...TYPES].join(", ")}, or a list of them.`;
  if (schema.properties !== undefined) {
    if (!isRecord(schema.properties))
      return `${at}.properties must be an object of schemas.`;
    for (const [name, property] of Object.entries(schema.properties)) {
      const problem = pluginSchemaProblem(
        property,
        `${at}.properties.${name}`,
        depth + 1,
      );
      if (problem !== undefined) return problem;
    }
  }
  if (
    schema.required !== undefined &&
    !(
      Array.isArray(schema.required) &&
      schema.required.every((name) => typeof name === "string")
    )
  )
    return `${at}.required must be a list of property names.`;
  if (schema.items !== undefined) {
    const problem = pluginSchemaProblem(schema.items, `${at}.items`, depth + 1);
    if (problem !== undefined) return problem;
  }
  if (
    schema.enum !== undefined &&
    !(
      Array.isArray(schema.enum) &&
      schema.enum.length > 0 &&
      schema.enum.every(isScalar)
    )
  )
    return `${at}.enum must list strings, numbers, booleans, or null.`;
  if (schema.const !== undefined && !isScalar(schema.const))
    return `${at}.const must be a string, number, boolean, or null.`;
  for (const key of ["minimum", "maximum"] as const)
    if (
      schema[key] !== undefined &&
      !(typeof schema[key] === "number" && Number.isFinite(schema[key]))
    )
      return `${at}.${key} must be a number.`;
  for (const key of ["maxLength", "maxItems"] as const)
    if (schema[key] !== undefined && !isCount(schema[key]))
      return `${at}.${key} must be a whole number.`;
  if (
    schema.additionalProperties !== undefined &&
    typeof schema.additionalProperties !== "boolean"
  )
    return `${at}.additionalProperties must be true or false.`;
  if (
    schema.description !== undefined &&
    typeof schema.description !== "string"
  )
    return `${at}.description must be text.`;
  return undefined;
};

/**
 * JSON Schema lets an object carry properties it does not name unless it
 * says `additionalProperties: false`; Effect strips them instead. Making
 * that default explicit lets the check refuse only what the schema refuses.
 */
const withOpenObjects = (schema: unknown): unknown => {
  if (!isRecord(schema)) return schema;
  const next: Record<string, unknown> = { ...schema };
  if (isRecord(schema.properties))
    next.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([name, property]) => [
        name,
        withOpenObjects(property),
      ]),
    );
  if (schema.items !== undefined) next.items = withOpenObjects(schema.items);
  const object =
    schema.type === "object" ||
    (Array.isArray(schema.type) && schema.type.includes("object")) ||
    schema.properties !== undefined;
  if (object && schema.additionalProperties === undefined)
    next.additionalProperties = true;
  return next;
};

/** Built checks by the schema's JSON, so each is built once per isolate. */
const built = new Map<string, Schema.Top>();
const MAX_BUILT = 256;

const checkOf = (schema: unknown): Schema.Top => {
  const key = JSON.stringify(schema);
  const known = built.get(key);
  if (known !== undefined) return known;
  const check = SchemaRepresentation.fromJsonSchemaDocument(
    JsonSchema.fromSchemaDraft2020_12(withOpenObjects(schema) as never),
  );
  if (built.size >= MAX_BUILT) built.clear();
  built.set(key, check);
  return check;
};

/**
 * Why `value` does not fit `schema`, naming the path, or undefined when it
 * fits. The schema must be inside the subset (`pluginSchemaProblem`).
 * Example: `Expected an integer at ["count"]`.
 */
export const pluginValueProblem = (
  schema: unknown,
  value: unknown,
): string | undefined => {
  const decoded = Schema.decodeUnknownExit(checkOf(schema) as never, {
    onExcessProperty: "error",
  })(value as never);
  if (Exit.isSuccess(decoded)) return undefined;
  const failure = Cause.squash(decoded.cause);
  return (failure instanceof Error ? failure.message : String(failure))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
};
