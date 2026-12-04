import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { zodToOpenApiSchema } from "../../util/openApiSchema";

const Filter: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.object({ field: z.string(), value: z.string() }),
    z.object({ and: z.array(Filter) }),
  ]),
);

describe("zodToOpenApiSchema", () => {
  test("leaves a non-recursive schema untouched and hoists nothing", () => {
    const { schema, components } = zodToOpenApiSchema(
      z.object({ name: z.string(), age: z.number().optional() }),
      "user_create_Request",
    );
    expect(schema).toEqual({
      type: "object",
      properties: { name: { type: "string" }, age: { type: "number" } },
      required: ["name"],
    });
    expect(components).toEqual({});
  });

  test("hoists $defs from a z.lazy schema and rewrites refs to them", () => {
    const { schema, components } = zodToOpenApiSchema(
      z.object({ table: z.string(), filter: Filter.optional() }),
      "admin_table_list_Request",
    );
    expect(schema.$defs).toBeUndefined();
    expect(schema.$schema).toBeUndefined();
    expect((schema.properties as Record<string, unknown>).filter).toEqual({
      $ref: "#/components/schemas/admin_table_list_Request____schema0",
    });

    expect(Object.keys(components)).toEqual([
      "admin_table_list_Request____schema0",
    ]);
    // The hoisted def refers to itself through its new name
    expect(JSON.stringify(components)).not.toContain("#/$defs/");
    expect(JSON.stringify(components)).toContain(
      '"$ref":"#/components/schemas/admin_table_list_Request____schema0"',
    );
  });

  test("rewrites a self-reference (#) and registers the root as a component", () => {
    const Tree = z.object({
      name: z.string(),
      get children() {
        return z.array(Tree).optional();
      },
    });
    const { schema, components } = zodToOpenApiSchema(Tree, "tree_Request");
    expect(
      (schema.properties as Record<string, Record<string, unknown>>).children,
    ).toEqual({
      type: "array",
      items: { $ref: "#/components/schemas/tree_Request" },
    });
    expect(components).toEqual({ tree_Request: schema });
  });

  test("names hoisted defs from .meta({ id }) after the component, sanitized", () => {
    const Named = z.object({ a: z.string() }).meta({ id: "My Thing/v1" });
    const { schema, components } = zodToOpenApiSchema(
      z.object({ x: Named, y: Named }),
      "thing_Request",
    );
    expect(Object.keys(components)).toEqual(["thing_Request__My_Thing_v1"]);
    const props = schema.properties as Record<string, unknown>;
    expect(props.x).toEqual({
      $ref: "#/components/schemas/thing_Request__My_Thing_v1",
    });
    expect(props.y).toEqual(props.x);
  });
});
