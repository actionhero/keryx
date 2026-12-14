import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Validator } from "@seriousme/openapi-schema-validator";
import Ajv2020 from "ajv/dist/2020";
import { z } from "zod";
import { api } from "../../api";
import { type Action, HTTP_METHOD } from "../../classes/Action";
import { useTestServer } from "./../setup";

const getUrl = useTestServer();

describe("swagger with recursive inputs", () => {
  // A recursive filter (`and` groups nest filters), as the admin plugin uses
  const Filter: z.ZodType<unknown> = z.lazy(() =>
    z.union([
      z.object({ field: z.string(), value: z.string() }),
      z.object({ and: z.array(Filter) }),
    ]),
  );
  const Tree = z.object({
    name: z.string(),
    get children() {
      return z.array(Tree).optional();
    },
  });

  beforeAll(() => {
    const run = async () => ({});
    api.actions.actions.push(
      {
        name: "test:recursive:body",
        inputs: z.object({ table: z.string(), filter: Filter.optional() }),
        web: { route: "/test/recursive-body", method: HTTP_METHOD.POST },
        run,
      } as unknown as Action,
      {
        name: "test:recursive:query",
        inputs: z.object({ table: z.string(), filter: Filter.optional() }),
        web: { route: "/test/recursive-query", method: HTTP_METHOD.GET },
        run,
      } as unknown as Action,
      {
        name: "test:recursive:self",
        inputs: Tree,
        web: { route: "/test/recursive-self", method: HTTP_METHOD.PUT },
        run,
      } as unknown as Action,
    );
  });

  afterAll(() => {
    api.actions.actions = api.actions.actions.filter(
      (a) => !a.name.startsWith("test:recursive:"),
    );
  });

  /** Every `$ref` string anywhere in `value`. */
  const collectRefs = (value: unknown, refs: string[] = []): string[] => {
    if (Array.isArray(value)) for (const v of value) collectRefs(v, refs);
    else if (value && typeof value === "object") {
      for (const [key, v] of Object.entries(value)) {
        if (key === "$ref" && typeof v === "string") refs.push(v);
        else collectRefs(v, refs);
      }
    }
    return refs;
  };

  /** Follow a local JSON Pointer ref from the document root. */
  const resolve = (doc: unknown, ref: string): unknown =>
    ref
      .slice(2)
      .split("/")
      .map((t) => t.replace(/~1/g, "/").replace(/~0/g, "~"))
      .reduce<unknown>(
        (node, token) =>
          node && typeof node === "object"
            ? (node as Record<string, unknown>)[token]
            : undefined,
        doc,
      );

  test("every $ref in the document resolves", async () => {
    const res = await fetch(getUrl() + "/api/swagger");
    const doc = (await res.json()) as Record<string, any>;

    const refs = collectRefs(doc);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(ref.startsWith("#/components/schemas/")).toBe(true);
      expect({ ref, resolved: resolve(doc, ref) !== undefined }).toEqual({
        ref,
        resolved: true,
      });
    }
    expect(JSON.stringify(doc)).not.toContain('"$defs"');
  });

  test("hoists recursive definitions into components.schemas", async () => {
    const res = await fetch(getUrl() + "/api/swagger");
    const doc = (await res.json()) as Record<string, any>;
    const schemas = doc.components.schemas;

    // Request body: the filter points at the hoisted, self-referencing def
    expect(schemas.test_recursive_body_Request.properties.filter).toEqual({
      $ref: "#/components/schemas/test_recursive_body_Request____schema0",
    });
    expect(
      JSON.stringify(schemas.test_recursive_body_Request____schema0),
    ).toContain("#/components/schemas/test_recursive_body_Request____schema0");

    // Query parameters: the hoisted def exists even without a request body
    const queryOp = doc.paths["/test/recursive-query"].get;
    const filterParam = queryOp.parameters.find(
      (p: { name: string }) => p.name === "filter",
    );
    expect(filterParam.schema).toEqual({
      $ref: "#/components/schemas/test_recursive_query_Request____schema0",
    });
    expect(schemas.test_recursive_query_Request____schema0).toBeDefined();

    // A schema that refers to itself (`#`) points at its own component
    expect(schemas.test_recursive_self_Request.properties.children).toEqual({
      type: "array",
      items: { $ref: "#/components/schemas/test_recursive_self_Request" },
    });
  });
});

describe("swagger document validity", () => {
  beforeAll(() => {
    api.actions.actions.push(
      {
        name: "test:valid:literals",
        // `z.literal` becomes `const` and `.nullable()` becomes `{ type: "null" }`:
        // JSON Schema 2020-12, valid in OpenAPI 3.1 but not 3.0
        inputs: z.object({
          kind: z.literal("game"),
          note: z.string().nullable().optional(),
        }),
        web: { route: "/test/valid-literals", method: HTTP_METHOD.POST },
        run: async () => ({}),
      } as unknown as Action,
      {
        name: "test:valid:error",
        inputs: z.object({ count: z.coerce.number().int() }),
        web: { route: "/test/valid-error", method: HTTP_METHOD.GET },
        run: async () => ({}),
      } as unknown as Action,
    );
  });

  afterAll(() => {
    api.actions.actions = api.actions.actions.filter(
      (a) => !a.name.startsWith("test:valid:"),
    );
  });

  const getDocument = async () => {
    const res = await fetch(getUrl() + "/api/swagger");
    return (await res.json()) as Record<string, any>;
  };

  /** Every schema object in the document: components and those inlined in operations. */
  const collectSchemas = (doc: Record<string, any>) => {
    const schemas: Record<string, unknown> = { ...doc.components.schemas };
    for (const [path, methods] of Object.entries<Record<string, any>>(
      doc.paths,
    )) {
      for (const [method, op] of Object.entries<Record<string, any>>(methods)) {
        for (const param of op.parameters ?? []) {
          schemas[`${method} ${path} param ${param.name}`] = param.schema;
        }
        for (const [status, response] of Object.entries<Record<string, any>>(
          op.responses,
        )) {
          for (const [type, media] of Object.entries<Record<string, any>>(
            response.content ?? {},
          )) {
            schemas[`${method} ${path} ${status} ${type}`] = media.schema;
          }
        }
      }
    }
    return schemas;
  };

  test("declares OpenAPI 3.1.0 and is a valid OpenAPI 3.1 document", async () => {
    const doc = await getDocument();
    expect(doc.openapi).toBe("3.1.0");

    const result = await new Validator().validate(doc);
    expect(result.errors ?? []).toEqual([]);
    expect(result.valid).toBe(true);
  });

  test("every schema is valid JSON Schema 2020-12", async () => {
    // The OpenAPI 3.1 meta-schema doesn't descend into schema objects, so check
    // each one against the JSON Schema dialect OpenAPI 3.1 uses.
    const doc = await getDocument();
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    for (const [name, schema] of Object.entries(collectSchemas(doc))) {
      const valid = ajv.validateSchema(schema as object);
      expect({ name, valid, errors: ajv.errors ?? null }).toEqual({
        name,
        valid: true,
        errors: null,
      });
    }
  });

  test("every error response references the shared error schema", async () => {
    const doc = await getDocument();
    expect(doc.components.schemas.ErrorResponse).toBeDefined();

    let errorResponses = 0;
    for (const methods of Object.values<Record<string, any>>(doc.paths)) {
      for (const op of Object.values<Record<string, any>>(methods)) {
        for (const status of ["400", "404", "422", "500"]) {
          expect(
            op.responses[status].content["application/json"].schema,
          ).toEqual({ $ref: "#/components/schemas/ErrorResponse" });
          errorResponses++;
        }
      }
    }
    expect(errorResponses).toBeGreaterThan(0);
  });

  test("the error schema matches the body the server sends", async () => {
    const doc = await getDocument();
    const errorSchema = doc.components.schemas.ErrorResponse;

    const res = await fetch(getUrl() + "/api/test/valid-error?count=abc");
    expect(res.status).toBeGreaterThanOrEqual(400);
    const body = (await res.json()) as { error: Record<string, unknown> };

    const validate = new Ajv2020({
      strict: false,
      validateFormats: false,
    }).compile(errorSchema);
    expect({ valid: validate(body), errors: validate.errors ?? null }).toEqual({
      valid: true,
      errors: null,
    });

    // Every field the server sends is documented
    const documented = Object.keys(errorSchema.properties.error.properties);
    for (const key of Object.keys(body.error)) {
      expect(documented).toContain(key);
    }
    expect(body.error.key).toBe("count");
    expect(body.error.details).toBeDefined();
  });
});
