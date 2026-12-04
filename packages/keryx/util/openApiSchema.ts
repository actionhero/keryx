import { z } from "zod";

/** A JSON Schema object as embedded in an OpenAPI document. */
export type OpenApiSchemaObject = Record<string, unknown>;

/** The result of {@link zodToOpenApiSchema}. */
export type OpenApiSchemaConversion = {
  /** The root schema, with every local `$ref` rewritten to point into `#/components/schemas`. */
  schema: OpenApiSchemaObject;
  /**
   * Schemas to merge into `components.schemas`, keyed by component name. Holds each hoisted
   * `$defs` entry (named `<componentName>__<defName>`), plus the root schema itself under
   * `componentName` when something refers back to it (a `$ref` of `#`). Empty for
   * non-recursive schemas.
   */
  components: Record<string, OpenApiSchemaObject>;
};

const REF_PREFIX = "#/components/schemas/";

/**
 * Convert a Zod schema into JSON Schema that resolves when embedded in an OpenAPI document.
 *
 * `z.toJSONSchema()` writes recursive (`z.lazy`, self-referencing getters) and reused
 * (`.meta({ id })`) schemas as a root-level `$defs` block plus `$ref`s like `#/$defs/__schema0`,
 * or `#` for a schema that refers to itself. Those refs are relative to the root of the JSON
 * Schema; once the schema is nested in an OpenAPI document they resolve against the document
 * root and point at nothing. This lifts every `$defs` entry into `components` and rewrites
 * each local `$ref` to the matching `#/components/schemas/...` path.
 *
 * @param zodSchema - The Zod schema to convert. Converted with `io: "input"` (the shape callers
 *   send, before transforms) and `unrepresentable: "any"` (refinements, custom types and other
 *   things JSON Schema can't express become `{}` rather than throwing).
 * @param componentName - The name the root schema has, or would have, in `components.schemas`
 *   (e.g. `user_create_Request`). Hoisted definitions are named after it, so it must be unique
 *   per schema in the document. Characters OpenAPI does not allow in component names are
 *   replaced with `_` in the hoisted names.
 * @returns The rewritten root schema (without `$schema` or `$defs`) and the components to add
 *   alongside it. Callers that store the root under `componentName` themselves can simply merge
 *   `components` into `components.schemas` too; the root entry, if present, is the same schema.
 */
export function zodToOpenApiSchema(
  zodSchema: z.ZodType,
  componentName: string,
): OpenApiSchemaConversion {
  const jsonSchema = z.toJSONSchema(zodSchema, {
    io: "input",
    unrepresentable: "any",
  }) as OpenApiSchemaObject;
  const {
    $schema: _schema,
    $defs,
    ...root
  } = jsonSchema as OpenApiSchemaObject & {
    $defs?: Record<string, OpenApiSchemaObject>;
  };

  let referencesRoot = false;
  const rewriteRef = (ref: string): string => {
    if (ref !== "#" && !ref.startsWith("#/")) return ref; // external or non-local
    const pointer = ref.slice(1);
    const defMatch = pointer.match(/^\/\$defs\/([^/]+)(.*)$/);
    if (defMatch) {
      return `${REF_PREFIX}${defComponentName(componentName, defMatch[1])}${defMatch[2]}`;
    }
    referencesRoot = true;
    return `${REF_PREFIX}${componentName}${pointer}`;
  };

  const schema = rewriteRefs(root, rewriteRef) as OpenApiSchemaObject;
  const components: Record<string, OpenApiSchemaObject> = {};
  for (const [defName, defSchema] of Object.entries($defs ?? {})) {
    components[defComponentName(componentName, encodePointerToken(defName))] =
      rewriteRefs(defSchema, rewriteRef) as OpenApiSchemaObject;
  }
  if (referencesRoot) components[componentName] = schema;

  return { schema, components };
}

/** Component name for a hoisted `$defs` entry, given its (JSON Pointer-escaped) key. */
function defComponentName(componentName: string, pointerToken: string): string {
  const defName = pointerToken.replace(/~1/g, "/").replace(/~0/g, "~");
  return `${componentName}__${defName.replace(/[^A-Za-z0-9._-]/g, "_")}`;
}

function encodePointerToken(token: string): string {
  return token.replace(/~/g, "~0").replace(/\//g, "~1");
}

/** Deep-copy `value`, passing every string `$ref` through `rewrite`. */
function rewriteRefs(
  value: unknown,
  rewrite: (ref: string) => string,
): unknown {
  if (Array.isArray(value)) return value.map((v) => rewriteRefs(v, rewrite));
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    out[key] =
      key === "$ref" && typeof v === "string"
        ? rewrite(v)
        : rewriteRefs(v, rewrite);
  }
  return out;
}
