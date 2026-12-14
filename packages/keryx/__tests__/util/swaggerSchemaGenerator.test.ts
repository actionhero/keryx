import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import os from "os";
import path from "path";
import { api } from "../../api";
import {
  comparePropertyOrder,
  compareUnionMembers,
  computeActionsHash,
  generateSwaggerSchemas,
  type JSONSchema,
  loadCachedSchemas,
  resolvePluginDirs,
  writeSchemasCache,
} from "../../util/swaggerSchemaGenerator";
import { HOOK_TIMEOUT } from "../setup";

const testCacheDir = path.join(api.rootDir, ".cache-test");

beforeAll(async () => {
  await rm(testCacheDir, { recursive: true, force: true });
});

afterAll(async () => {
  await rm(testCacheDir, { recursive: true, force: true });
});

describe("computeActionsHash", () => {
  test("returns a consistent hash for the same files", async () => {
    const hash1 = await computeActionsHash(api.rootDir);
    const hash2 = await computeActionsHash(api.rootDir);
    expect(hash1).toBe(hash2);
    expect(hash1).toMatch(/^[a-f0-9]{64}$/);
  });

  test("changes when a plugin that contributes actions changes version", async () => {
    class A {
      name = "a";
      async run() {}
    }
    const plugin = { name: "p", version: "1.0.0", actions: [A] };
    const noActions = { name: "q", version: "1.0.0" };
    const base = await computeActionsHash(api.rootDir, []);
    const v1 = await computeActionsHash(api.rootDir, [plugin]);
    const v2 = await computeActionsHash(api.rootDir, [
      { ...plugin, version: "1.0.1" },
    ]);
    expect(v1).not.toBe(base);
    expect(v2).not.toBe(v1);
    // A plugin without actions can't change any response schema
    expect(await computeActionsHash(api.rootDir, [noActions])).toBe(base);
  });

  test("returns a hash even when actions dir does not exist", async () => {
    const hash = await computeActionsHash("/tmp/nonexistent-dir-12345");
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe("loadCachedSchemas", () => {
  test("returns null for missing cache", async () => {
    const result = await loadCachedSchemas("/tmp/nonexistent-dir-12345");
    expect(result).toBeNull();
  });

  test("returns null for corrupted cache", async () => {
    const corruptDir = path.join(testCacheDir, "corrupt");
    await Bun.write(
      path.join(corruptDir, ".cache", "swagger-schemas.json"),
      "not json",
    );
    const result = await loadCachedSchemas(corruptDir);
    expect(result).toBeNull();
  });

  test("returns cached data for valid cache", async () => {
    const validDir = path.join(testCacheDir, "valid");
    const data = {
      hash: "abc123",
      responseSchemas: { "test:action": { type: "object" } },
    };
    await Bun.write(
      path.join(validDir, ".cache", "swagger-schemas.json"),
      JSON.stringify(data),
    );
    const result = await loadCachedSchemas(validDir);
    expect(result).toEqual(data);
  });
});

describe("writeSchemasCache", () => {
  test("creates cache directory and writes valid JSON", async () => {
    const writeDir = path.join(testCacheDir, "write-test");
    const data = {
      hash: "def456",
      responseSchemas: { status: { type: "object" as const } },
    };
    await writeSchemasCache(writeDir, data);

    const file = Bun.file(
      path.join(writeDir, ".cache", "swagger-schemas.json"),
    );
    expect(await file.exists()).toBe(true);
    const parsed = await file.json();
    expect(parsed.hash).toBe("def456");
    expect(parsed.responseSchemas.status).toEqual({ type: "object" });
  });
});

describe("generateSwaggerSchemas", () => {
  test(
    "generates schemas for known actions",
    async () => {
      const result = await generateSwaggerSchemas({
        rootDir: api.rootDir,
        packageDir: api.packageDir,
      });

      expect(result.hash).toMatch(/^[a-f0-9]{64}$/);
      expect(Object.keys(result.responseSchemas).length).toBeGreaterThan(0);

      // The built-in status action should have a schema
      const statusSchema = result.responseSchemas["status"];
      expect(statusSchema).toBeDefined();
      expect(statusSchema.type).toBe("object");
    },
    HOOK_TIMEOUT,
  );
});

describe("generateSwaggerSchemas source precedence", () => {
  // A throwaway app laid out like a real install: framework, plugin, and app.
  let tmp: string;
  let packageDir: string;
  let rootDir: string;

  class PluginAction {
    name = "fake:thing";
    async run() {}
  }
  const fakePlugin = {
    name: "keryx-plugin-fake",
    version: "1.0.0",
    actions: [PluginAction],
  };

  beforeAll(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), "keryx-swagger-"));
    packageDir = path.join(tmp, "framework");
    rootDir = path.join(tmp, "app");

    const frameworkStatus = `export class Status {
  name = "status";
  async run() {
    return { pid: 1, uptime: 2 };
  }
}
`;
    await Bun.write(
      path.join(packageDir, "actions/status.ts"),
      frameworkStatus,
    );
    // A copy of the framework reachable inside the app (as a Bun workspace
    // symlink or a plain install would make it) must not be scanned as app code.
    await Bun.write(
      path.join(rootDir, "node_modules/keryx/actions/status.ts"),
      frameworkStatus,
    );

    await Bun.write(
      path.join(rootDir, "actions/status.ts"),
      `export class Status {
  name = "status";
  async run() {
    return { pid: 1, uptime: 2, commit: "abc123" };
  }
}
`,
    );

    // A plugin package whose action class is built by a factory.
    const pluginDir = path.join(rootDir, "node_modules/keryx-plugin-fake");
    await Bun.write(
      path.join(pluginDir, "package.json"),
      JSON.stringify({ name: "keryx-plugin-fake", module: "index.ts" }),
    );
    await Bun.write(
      path.join(pluginDir, "index.ts"),
      `export { createThingAction } from "./actions/thing";\n`,
    );
    await Bun.write(
      path.join(pluginDir, "actions/thing.ts"),
      `export function createThingAction() {
  return class ThingAction {
    name = "fake:thing";
    async run() {
      return { token: "t", expiresAt: 1 };
    }
  };
}
`,
    );
  });

  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  test("resolvePluginDirs finds the plugin package from its name", () => {
    const dirs = resolvePluginDirs(rootDir, [
      fakePlugin,
      { name: "keryx-plugin-not-installed", version: "1.0.0", actions: [] },
      {
        name: "keryx-plugin-also-not-installed",
        version: "1.0.0",
        actions: [PluginAction],
      },
    ]);
    expect(dirs).toHaveLength(1);
    expect(path.basename(dirs[0])).toBe("keryx-plugin-fake");
  });

  test(
    "an app action overrides a framework action with the same name",
    async () => {
      const { responseSchemas } = await generateSwaggerSchemas({
        rootDir,
        packageDir,
        plugins: [],
      });
      const status = responseSchemas["status"];
      expect(Object.keys(status.properties ?? {}).sort()).toEqual([
        "commit",
        "pid",
        "uptime",
      ]);
    },
    HOOK_TIMEOUT,
  );

  test(
    "actions from registered plugins get response schemas",
    async () => {
      const { responseSchemas } = await generateSwaggerSchemas({
        rootDir,
        packageDir,
        plugins: [fakePlugin],
      });
      expect(responseSchemas["fake:thing"]).toEqual({
        type: "object",
        properties: {
          token: { type: "string" },
          expiresAt: { type: "number" },
        },
        required: ["token", "expiresAt"],
      });
      // The app still wins over the framework when plugins are scanned too
      expect(responseSchemas["status"].properties?.commit).toBeDefined();
    },
    HOOK_TIMEOUT,
  );
});

describe("generateSwaggerSchemas constructor-style actions", () => {
  // Actions that pass `name` to `super({...})` instead of declaring a property.
  let tmp: string;
  let responseSchemas: Record<string, JSONSchema>;

  beforeAll(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), "keryx-swagger-ctor-"));
    const rootDir = path.join(tmp, "app");

    // Stand-in for keryx's Action base class, which sets `this.name` from args.
    await Bun.write(
      path.join(rootDir, "classes/action.ts"),
      `export abstract class Action {
  name: string;
  constructor(args: { name: string; middleware?: unknown[] }) {
    this.name = args.name;
  }
  abstract run(params: unknown): Promise<unknown>;
}

export abstract class AuditedAction extends Action {
  constructor(args: ConstructorParameters<typeof Action>[0]) {
    super({ ...args, middleware: [...(args.middleware ?? []), "audit"] });
  }
}

export abstract class Greeter extends Action {
  async run() {
    return { greeting: "hola" };
  }
}
`,
    );

    await Bun.write(
      path.join(rootDir, "actions/ctor.ts"),
      `import { Action, AuditedAction, Greeter } from "../classes/action";

const dynamicName = "dynamic";

export class HelloAction extends Action {
  constructor() {
    super({ name: "hello" });
  }
  async run() {
    return { message: "hi" };
  }
}

export class TeamEdit extends AuditedAction {
  constructor() {
    super({ name: "team:edit" });
  }
  async run() {
    return { teamId: 1, edited: true };
  }
}

export class Hola extends Greeter {
  constructor() {
    super({ name: "hola" });
  }
}

export abstract class NoRun extends Action {
  constructor() {
    super({ name: "no:run" });
  }
}

export class Dynamic extends Action {
  constructor() {
    super({ name: dynamicName });
  }
  async run() {
    return { ok: true };
  }
}
`,
    );

    ({ responseSchemas } = await generateSwaggerSchemas({
      rootDir,
      packageDir: path.join(tmp, "framework"),
      plugins: [],
    }));
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  test("reads the action name from a super({ name }) call", () => {
    expect(responseSchemas["hello"]).toEqual({
      type: "object",
      properties: { message: { type: "string" } },
      required: ["message"],
    });
  });

  test("works through an intermediate base class", () => {
    expect(responseSchemas["team:edit"]?.properties).toEqual({
      teamId: { type: "number" },
      edited: { type: "boolean" },
    });
  });

  test("uses an inherited run() when the class has none of its own", () => {
    expect(responseSchemas["hola"]?.properties).toEqual({
      greeting: { type: "string" },
    });
  });

  test("skips classes whose only run() is abstract", () => {
    expect(responseSchemas["no:run"]).toBeUndefined();
  });

  test("skips names that aren't string literals", () => {
    expect(responseSchemas["dynamic"]).toBeUndefined();
    expect(responseSchemas["dynamicName"]).toBeUndefined();
    // Base classes that forward args have no name of their own
    expect(Object.keys(responseSchemas).sort()).toEqual([
      "hello",
      "hola",
      "team:edit",
    ]);
  });
});

describe("generateSwaggerSchemas mapped types and index signatures", () => {
  // Properties of mapped types (Record, Partial, Pick) have no declaration node
  // of their own, and index signatures aren't properties at all.
  let tmp: string;
  let responseSchemas: Record<string, JSONSchema>;

  beforeAll(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), "keryx-swagger-mapped-"));
    const rootDir = path.join(tmp, "app");

    await Bun.write(
      path.join(rootDir, "actions/mapped.ts"),
      `type User = { id: number; name: string; email: string };

export class RecordLiteralKeys {
  name = "record:literal";
  async run() {
    return {
      urls: Object.fromEntries(
        ["64", "256"].map((size) => [size, "https://example.com/" + size]),
      ) as Record<"64" | "256", string>,
    };
  }
}

export class RecordStringKeys {
  name = "record:string";
  async run() {
    return { counts: {} as Record<string, number> };
  }
}

export class PartialObject {
  name = "partial";
  async run() {
    return { patch: {} as Partial<{ a: string }> };
  }
}

export class PickedObject {
  name = "pick";
  async run() {
    return {} as Pick<User, "id" | "name">;
  }
}

export class IndexSignature {
  name = "index:signature";
  async run() {
    return {} as { total: number; [key: string]: number };
  }
}

export class NestedRecord {
  name = "record:nested";
  async run() {
    return {} as Record<"small" | "large", { url: string; width?: number }>;
  }
}
`,
    );

    ({ responseSchemas } = await generateSwaggerSchemas({
      rootDir,
      packageDir: path.join(tmp, "framework"),
      plugins: [],
    }));
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  test("Record with literal keys lists each key as a required property", () => {
    // The keys have no declaration to give them a source order, so they are by name
    expect(responseSchemas["record:literal"]?.properties?.urls).toEqual({
      type: "object",
      properties: { "256": { type: "string" }, "64": { type: "string" } },
      required: ["256", "64"],
    });
  });

  test("Record<string, T> becomes additionalProperties", () => {
    expect(responseSchemas["record:string"]?.properties?.counts).toEqual({
      type: "object",
      properties: {},
      additionalProperties: { type: "number" },
    });
  });

  test("Partial<T> keeps its properties, all optional", () => {
    expect(responseSchemas["partial"]?.properties?.patch).toEqual({
      type: "object",
      properties: { a: { type: "string" } },
    });
  });

  test("Pick<T, K> keeps the picked properties", () => {
    expect(responseSchemas["pick"]).toEqual({
      type: "object",
      properties: { id: { type: "number" }, name: { type: "string" } },
      required: ["id", "name"],
    });
  });

  test("an index signature alongside named properties becomes additionalProperties", () => {
    expect(responseSchemas["index:signature"]).toEqual({
      type: "object",
      properties: { total: { type: "number" } },
      required: ["total"],
      additionalProperties: { type: "number" },
    });
  });

  test("Record values that are objects are described in full", () => {
    const value = {
      type: "object",
      properties: { url: { type: "string" }, width: { type: "number" } },
      required: ["url"],
    };
    expect(responseSchemas["record:nested"]).toEqual({
      type: "object",
      properties: { large: value, small: value },
      required: ["large", "small"],
    });
  });
});

describe("generateSwaggerSchemas intersection types", () => {
  // Branded primitives are intersections, which used to fall through to the
  // `{ type: "object", additionalProperties: true }` fallback.
  let tmp: string;
  let responseSchemas: Record<string, JSONSchema>;

  beforeAll(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), "keryx-swagger-intersection-"));
    const rootDir = path.join(tmp, "app");

    await Bun.write(
      path.join(rootDir, "actions/branded.ts"),
      `type Id<P extends string> = string & { readonly __brand: P };
type Cents = number & { readonly brand: "Cents" };
type Status = ("open" | "closed") & { readonly __brand: "Status" };
type Named = { name: string };
type Aged = { age?: number };

export class Branded {
  name = "branded";
  async run() {
    return {
      id: "u_1" as Id<"User">,
      ids: [] as Id<"Game">[],
      price: 100 as Cents,
      status: "open" as Status,
      maybe: null as Id<"User"> | null,
    };
  }
}

export class Merged {
  name = "merged";
  async run() {
    return { person: {} as Named & Aged };
  }
}
`,
    );

    ({ responseSchemas } = await generateSwaggerSchemas({
      rootDir,
      packageDir: path.join(tmp, "framework"),
      plugins: [],
    }));
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  test("a branded string is a string", () => {
    const props = responseSchemas.branded?.properties;
    expect(props?.id).toEqual({ type: "string" });
    expect(props?.ids).toEqual({ type: "array", items: { type: "string" } });
    expect(props?.maybe).toEqual({
      oneOf: [{ type: "string" }, { type: "null" }],
    });
  });

  test("a branded number is a number, whatever the brand key is called", () => {
    expect(responseSchemas.branded?.properties?.price).toEqual({
      type: "number",
    });
  });

  test("branded literals keep their values", () => {
    expect(responseSchemas.branded?.properties?.status).toEqual({
      oneOf: [
        { type: "string", const: "closed" },
        { type: "string", const: "open" },
      ],
    });
  });

  test("an intersection of objects merges their properties", () => {
    expect(responseSchemas.merged?.properties?.person).toEqual({
      type: "object",
      properties: { name: { type: "string" }, age: { type: "number" } },
      required: ["name"],
    });
  });
});

describe("generateSwaggerSchemas undefined", () => {
  // `undefined` isn't a JSON type, so `{ type: "undefined" }` made the document invalid.
  let tmp: string;
  let responseSchemas: Record<string, JSONSchema>;

  beforeAll(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), "keryx-swagger-undefined-"));
    const rootDir = path.join(tmp, "app");

    await Bun.write(
      path.join(rootDir, "actions/undefined.ts"),
      `export class WithUndefined {
  name = "undefined";
  async run() {
    return {
      kept: "x",
      gone: undefined,
      holes: [undefined] as undefined[],
    };
  }
}
`,
    );

    ({ responseSchemas } = await generateSwaggerSchemas({
      rootDir,
      packageDir: path.join(tmp, "framework"),
      plugins: [],
    }));
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  test("a property that is always undefined is left out, as JSON.stringify does", () => {
    expect(responseSchemas.undefined?.properties?.gone).toBeUndefined();
    expect(responseSchemas.undefined?.required).not.toContain("gone");
    expect(responseSchemas.undefined?.properties?.kept).toEqual({
      type: "string",
    });
  });

  test("undefined elsewhere is null, as JSON.stringify writes it", () => {
    expect(responseSchemas.undefined?.properties?.holes).toEqual({
      type: "array",
      items: { type: "null" },
    });
  });
});

describe("generateSwaggerSchemas template literal and string-mapping types", () => {
  // Both used to fall through to `{ type: "object", additionalProperties: true }`.
  let tmp: string;
  let props: Record<string, JSONSchema>;

  beforeAll(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), "keryx-swagger-template-"));
    const rootDir = path.join(tmp, "app");

    await Bun.write(
      path.join(rootDir, "actions/template.ts"),
      `type IdPrefix = "plr" | "gam";
type Id<P extends IdPrefix> = \`\${P}_\${string}\`;
type Brand<P extends string> = string & { readonly __brand: P };

export class TemplateIds {
  name = "template:ids";
  async run() {
    return {
      player: "plr_1" as Id<"plr">,
      either: "plr_1" as Id<"plr" | "gam">,
      ids: [] as Id<"gam">[],
      maybe: null as Id<"plr"> | null,
      file: "a.json" as \`\${string}.json\`,
      middle: "a-b" as \`\${string}-\${string}\`,
      version: "v1.2" as \`v\${string}.\${string}\`,
      special: "a.b(c" as \`a.b(\${string}\`,
      numbered: "n1" as \`n\${number}\`,
      shout: "X" as Uppercase<string>,
      shouts: "X" as Uppercase<string> | Lowercase<string>,
      brandedTemplate: "plr_1" as Id<"plr"> & { readonly __brand: "Player" },
      brandedUnion: "u" as Brand<"User"> | Brand<"Game">,
    };
  }
}
`,
    );

    const { responseSchemas } = await generateSwaggerSchemas({
      rootDir,
      packageDir: path.join(tmp, "framework"),
      plugins: [],
    });
    props = responseSchemas["template:ids"]?.properties ?? {};
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  test("a literal-prefix template is a string with a prefix pattern", () => {
    expect(props.player).toEqual({ type: "string", pattern: "^plr_" });
    expect(props.ids).toEqual({
      type: "array",
      items: { type: "string", pattern: "^gam_" },
    });
    expect(props.maybe).toEqual({
      oneOf: [{ type: "string", pattern: "^plr_" }, { type: "null" }],
    });
  });

  test("a union of templates is a oneOf of patterned strings", () => {
    expect(props.either).toEqual({
      oneOf: [
        { type: "string", pattern: "^gam_" },
        { type: "string", pattern: "^plr_" },
      ],
    });
  });

  test("suffixes, middles and regex characters are handled", () => {
    expect(props.file).toEqual({ type: "string", pattern: "\\.json$" });
    expect(props.middle).toEqual({ type: "string", pattern: "-" });
    expect(props.version).toEqual({ type: "string", pattern: "^v.*\\." });
    expect(props.special).toEqual({ type: "string", pattern: "^a\\.b\\(" });
  });

  test("patterns are valid with the u flag and match the values they describe", () => {
    const samples: Record<string, [string[], string[]]> = {
      player: [
        ["plr_1", "plr_"],
        ["gam_1", "xplr_1"],
      ],
      file: [
        ["a.json", ".json"],
        ["a.jsonx", "ajson"],
      ],
      middle: [["a-b", "-"], ["ab"]],
      version: [
        ["v1.2", "v."],
        ["1.2", "v12"],
      ],
      special: [
        ["a.b(c", "a.b("],
        ["axb(c", "a.b"],
      ],
    };
    for (const [name, [matches, misses]] of Object.entries(samples)) {
      const regex = new RegExp(props[name]?.pattern ?? "(?!)", "u");
      for (const value of matches)
        expect({ name, value, ok: regex.test(value) }).toEqual({
          name,
          value,
          ok: true,
        });
      for (const value of misses)
        expect({ name, value, ok: regex.test(value) }).toEqual({
          name,
          value,
          ok: false,
        });
    }
  });

  test("a template with a non-string hole is a plain string", () => {
    expect(props.numbered).toEqual({ type: "string" });
  });

  test("string mappings are strings", () => {
    expect(props.shout).toEqual({ type: "string" });
    // Two members with the same schema collapse into one
    expect(props.shouts).toEqual({ type: "string" });
  });

  test("a branded template keeps its pattern", () => {
    expect(props.brandedTemplate).toEqual({ type: "string", pattern: "^plr_" });
  });

  test("a union of branded strings is one string, not a oneOf of duplicates", () => {
    // `oneOf` with two identical members rejects every value
    expect(props.brandedUnion).toEqual({ type: "string" });
  });
});

describe("generateSwaggerSchemas union member order", () => {
  // TypeScript orders a union's members by internal type ID: roughly when the
  // checker first met each one, which depends on file-read order. Two apps that
  // differ only in what an earlier file mentions must produce the same schema.
  let tmp: string;

  const action = `export class JobStatus {
  name = "job:status";
  async run() {
    return {
      status: "pending" as "pending" | "ready" | "failed",
      code: 200 as 404 | 200 | 500,
      flag: true as boolean | null,
      result: {} as { ok: true; data: string } | { ok: false; error: string } | null,
    };
  }
}
`;

  // An action declared ahead of the one under test, so the generator checks its
  // return type first and its members get lower type IDs. (It shares the file:
  // the order files are globbed in varies by filesystem.)
  const primers = [
    `export class Primer {
  name = "primer";
  async run() {
    return {
      a: { error: "", ok: false as const },
      b: "failed" as "failed" | "ready" | "pending",
      c: 500 as 500 | 404 | 200,
      d: null,
    };
  }
}
`,
    `export class Primer {
  name = "primer";
  async run() {
    return {
      b: "ready" as "ready" | "pending" | "failed",
      c: 404 as 404 | 500 | 200,
      a: { ok: true as const, data: "" },
    };
  }
}
`,
  ];

  const generate = async (primer: string, i: number) => {
    const rootDir = path.join(tmp, `app${i}`);
    await Bun.write(path.join(rootDir, "actions/job.ts"), primer + action);
    const { responseSchemas } = await generateSwaggerSchemas({
      rootDir,
      packageDir: path.join(tmp, "framework"),
      plugins: [],
    });
    return responseSchemas["job:status"];
  };

  let schemas: (JSONSchema | undefined)[];

  beforeAll(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), "keryx-swagger-union-"));
    schemas = [];
    for (const [i, primer] of primers.entries()) {
      schemas.push(await generate(primer, i));
    }
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  test("the same code produces the same schema whatever order types were first seen", () => {
    expect(schemas[0]).toBeDefined();
    expect(JSON.stringify(schemas[1])).toBe(JSON.stringify(schemas[0]));
  });

  test("string literals are sorted by value", () => {
    expect(schemas[0]?.properties?.status).toEqual({
      oneOf: [
        { type: "string", const: "failed" },
        { type: "string", const: "pending" },
        { type: "string", const: "ready" },
      ],
    });
  });

  test("number literals are sorted numerically", () => {
    expect(schemas[0]?.properties?.code?.oneOf).toEqual([
      { type: "number", const: 200 },
      { type: "number", const: 404 },
      { type: "number", const: 500 },
    ]);
  });

  test("boolean literals come before null", () => {
    expect(schemas[0]?.properties?.flag?.oneOf).toEqual([
      { type: "boolean", const: false },
      { type: "boolean", const: true },
      { type: "null" },
    ]);
  });

  test("object members are in a stable order, before null", () => {
    const members = schemas[0]?.properties?.result?.oneOf ?? [];
    expect(members.map((m) => m.type)).toEqual(["object", "object", "null"]);
    expect(members[0]?.properties?.ok).toEqual({
      type: "boolean",
      const: false,
    });
  });
});

describe("generateSwaggerSchemas property order", () => {
  // `getProperties()` lists a mapped type's keys (Pick, Omit, Drizzle's
  // `$inferSelect`) in internal type-ID order, and an intersection lists its
  // members' properties in turn. Type IDs depend on what the checker met first, so
  // the same code produced different `properties` and `required` orders on
  // different machines.
  let tmp: string;

  const action = `type Columns = { placeId: string; noteId: string; body: string; mediaIds: string[] };
type Selected<T> = { [K in keyof T as K extends "placeId" ? never : K]: T[K] };

export class PlayNote {
  name = "play:note";
  async run() {
    return {
      picked: {} as { placeId: string } & Pick<Columns, "body" | "noteId"> & { mediaIds: string[] },
      remapped: {} as { placeId: string } & Selected<Columns>,
      keys: {} as { first: string } & Record<"b" | "a", number>,
    };
  }
}
`;

  // Declared ahead of the action under test, so the checker meets these keys first
  // and gives them lower type IDs. (It shares the file: the order files are globbed
  // in varies by filesystem.)
  const primers = [
    "",
    `export class Primer {
  name = "primer";
  async run() {
    return { k: "mediaIds" as "mediaIds" | "body" | "noteId" | "a" | "b" };
  }
}
`,
  ];

  let schemas: (JSONSchema | undefined)[];

  beforeAll(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), "keryx-swagger-props-"));
    schemas = [];
    for (const [i, primer] of primers.entries()) {
      const rootDir = path.join(tmp, `app${i}`);
      await Bun.write(path.join(rootDir, "actions/note.ts"), primer + action);
      const { responseSchemas } = await generateSwaggerSchemas({
        rootDir,
        packageDir: path.join(tmp, "framework"),
        plugins: [],
      });
      schemas.push(responseSchemas["play:note"]);
    }
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  test("the same code produces the same schema whatever order keys were first seen", () => {
    expect(schemas[0]).toBeDefined();
    expect(JSON.stringify(schemas[1])).toBe(JSON.stringify(schemas[0]));
  });

  for (const i of primers.keys()) {
    test(`intersection members and their properties are in source order (app ${i})`, () => {
      const props = schemas[i]?.properties;
      const order = ["placeId", "noteId", "body", "mediaIds"];
      expect(Object.keys(props?.picked?.properties ?? {})).toEqual(order);
      expect(props?.picked?.required).toEqual(order);
      expect(Object.keys(props?.remapped?.properties ?? {})).toEqual(order);
      expect(props?.remapped?.required).toEqual(order);
    });

    test(`keys with no declaration follow declared ones, by name (app ${i})`, () => {
      const keys = schemas[i]?.properties?.keys;
      expect(Object.keys(keys?.properties ?? {})).toEqual(["first", "a", "b"]);
      expect(keys?.required).toEqual(["first", "a", "b"]);
    });
  }
});

describe("comparePropertyOrder", () => {
  test("orders by member, then file and position, then undeclared keys by name", () => {
    const ordered = [
      { name: "placeId", member: 0, file: "/app/b.ts", pos: 5 },
      { name: "noteId", member: 1, file: "/app/a.ts", pos: 90 },
      { name: "body", member: 1, file: "/app/b.ts", pos: 10 },
      { name: "mediaIds", member: 1, file: "/app/b.ts", pos: 40 },
      { name: "a", member: 1 },
      { name: "b", member: 1 },
      { name: "extra", member: 2, file: "/app/a.ts", pos: 0 },
    ];
    // Every rotation of the reversed list, so no input order happens to be sorted
    const reversed = [...ordered].reverse();
    for (let i = 0; i < reversed.length; i++) {
      const shuffled = [...reversed.slice(i), ...reversed.slice(0, i)];
      expect(shuffled.sort(comparePropertyOrder)).toEqual(ordered);
    }
  });
});

describe("compareUnionMembers", () => {
  test("orders by type, then wide type before literals, then by value", () => {
    const members: JSONSchema[] = [
      { type: "null" },
      { type: "string", const: "b" },
      { type: "number", const: 10 },
      { type: "string" },
      { type: "number", const: 9 },
      { type: "string", const: "a" },
      { type: "array", items: { type: "string" } },
    ];
    expect(members.sort(compareUnionMembers)).toEqual([
      { type: "string" },
      { type: "string", const: "a" },
      { type: "string", const: "b" },
      { type: "number", const: 9 },
      { type: "number", const: 10 },
      { type: "array", items: { type: "string" } },
      { type: "null" },
    ]);
  });
});
