import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
