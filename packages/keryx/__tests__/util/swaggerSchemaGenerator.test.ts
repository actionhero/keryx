import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import os from "os";
import path from "path";
import { api } from "../../api";
import {
  computeActionsHash,
  generateSwaggerSchemas,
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
