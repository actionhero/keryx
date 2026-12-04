import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import {
  generateBuiltinActionContents,
  scaffoldProject,
} from "../util/scaffold";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "keryx-scaffold-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function targetDir(name: string) {
  return path.join(tmpDir, name);
}

describe("scaffoldProject", () => {
  test("creates all default files with db and example (auth starter)", async () => {
    const files = await scaffoldProject("test-app", targetDir("test-app"), {
      includeDb: true,
      includeExample: true,
    });

    expect(files).toContain("package.json");
    expect(files).toContain("index.ts");
    expect(files).toContain("keryx.ts");
    expect(files).toContain("tsconfig.json");
    expect(files).toContain(".env.example");
    expect(files).toContain(".gitignore");
    expect(files).toContain("config/index.ts");
    expect(files).toContain("config/channels.ts");
    expect(files).toContain("config/database.ts");
    expect(files).toContain("config/logger.ts");
    expect(files).toContain("config/process.ts");
    expect(files).toContain("config/rateLimit.ts");
    expect(files).toContain("config/redis.ts");
    expect(files).toContain("config/session.ts");
    expect(files).toContain("config/tasks.ts");
    expect(files).toContain("config/server/cli.ts");
    expect(files).toContain("config/server/mcp.ts");
    expect(files).toContain("config/server/web.ts");
    expect(files).toContain("initializers/.gitkeep");
    expect(files).toContain("middleware/.gitkeep");
    expect(files).toContain("channels/.gitkeep");
    expect(files).toContain("migrations.ts");
    expect(files).toContain("actions/status.ts");
    expect(files).toContain("actions/swagger.ts");
    // Auth starter files replace hello.ts when DB is included
    expect(files).toContain("schema/users.ts");
    expect(files).toContain("ops/UserOps.ts");
    expect(files).toContain("middleware/session.ts");
    expect(files).toContain("actions/user.ts");
    expect(files).toContain("actions/session.ts");
    expect(files).toContain("actions/me.ts");
    expect(files).toContain("drizzle/0000_users.sql");
    expect(files).toContain("drizzle/meta/_journal.json");
    expect(files).not.toContain("actions/hello.ts");
    expect(files).not.toContain("schema/.gitkeep");

    // Verify files actually exist on disk
    for (const f of files) {
      expect(fs.existsSync(path.join(targetDir("test-app"), f))).toBe(true);
    }
  });

  test("package.json has correct name and keryx dependency", async () => {
    await scaffoldProject("my-project", targetDir("my-project"), {
      includeDb: true,
      includeExample: true,
    });

    const pkg = JSON.parse(
      fs.readFileSync(
        path.join(targetDir("my-project"), "package.json"),
        "utf-8",
      ),
    );
    expect(pkg.name).toBe("my-project");
    expect(pkg.dependencies.keryx).toMatch(/^\^/);
    expect(pkg.dependencies.zod).toBeDefined();
    expect(pkg.dependencies["drizzle-orm"]).toBeDefined();
    expect(pkg.dependencies["drizzle-zod"]).toBeDefined();
    expect(pkg.devDependencies["drizzle-kit"]).toBeDefined();
    // `lint`/`format` run `tsc`, so a fresh app must ship its own typescript (#510)
    expect(pkg.devDependencies.typescript).toBeDefined();
  });

  test("tsconfig types match the @types/bun package (#510)", async () => {
    await scaffoldProject("ts-project", targetDir("ts-project"), {
      includeDb: true,
      includeExample: true,
    });

    const tsconfig = JSON.parse(
      fs.readFileSync(
        path.join(targetDir("ts-project"), "tsconfig.json"),
        "utf-8",
      ),
    );
    // `@types/bun` provides the `bun` types package, not `bun-types`
    expect(tsconfig.compilerOptions.types).toEqual(["bun"]);
  });

  test("skips db files when includeDb is false", async () => {
    const files = await scaffoldProject("no-db", targetDir("no-db"), {
      includeDb: false,
      includeExample: true,
    });

    expect(files).not.toContain("migrations.ts");
    expect(files).not.toContain("schema/.gitkeep");
    expect(files).not.toContain("drizzle/.gitkeep");
    expect(files).toContain("actions/hello.ts");

    const pkg = JSON.parse(
      fs.readFileSync(path.join(targetDir("no-db"), "package.json"), "utf-8"),
    );
    expect(pkg.dependencies.zod).toBeDefined();
    expect(pkg.dependencies["drizzle-orm"]).toBeUndefined();
    expect(pkg.dependencies["drizzle-zod"]).toBeUndefined();
    expect(pkg.devDependencies["drizzle-kit"]).toBeUndefined();
    expect(pkg.scripts.migrations).toBeUndefined();
  });

  test("skips example action when includeExample is false", async () => {
    const files = await scaffoldProject("no-example", targetDir("no-example"), {
      includeDb: true,
      includeExample: false,
    });

    expect(files).not.toContain("actions/hello.ts");
    expect(files).not.toContain("actions/user.ts");
    expect(files).not.toContain("actions/session.ts");
    expect(files).not.toContain("actions/me.ts");
    expect(files).toContain("actions/status.ts");
    expect(files).toContain("actions/swagger.ts");
    // schema and drizzle placeholders written when db included but no example
    expect(files).toContain("schema/.gitkeep");
    expect(files).toContain("drizzle/meta/_journal.json");
  });

  test("uses hello action when includeDb is false and includeExample is true", async () => {
    const files = await scaffoldProject(
      "no-db-example",
      targetDir("no-db-example"),
      {
        includeDb: false,
        includeExample: true,
      },
    );

    expect(files).toContain("actions/hello.ts");
    expect(files).not.toContain("actions/user.ts");
    expect(files).not.toContain("actions/session.ts");
    expect(files).not.toContain("actions/me.ts");
    expect(files).not.toContain("schema/users.ts");
  });

  test(".env.example points at postgres and redis by default", async () => {
    await scaffoldProject("with-services", targetDir("with-services"), {
      includeDb: true,
      includeExample: false,
    });

    const content = fs.readFileSync(
      path.join(targetDir("with-services"), ".env.example"),
      "utf-8",
    );
    expect(content).toContain(
      'DATABASE_URL="postgres://$USER@localhost:5432/with-services"',
    );
    expect(content).toContain('REDIS_URL="redis://localhost:6379/0"');
    expect(content).not.toContain("memory://");
  });

  test(".env.example disables the database and uses in-memory redis without services", async () => {
    await scaffoldProject("standalone", targetDir("standalone"), {
      includeDb: false,
      includeRedis: false,
      includeExample: true,
    });

    const content = fs.readFileSync(
      path.join(targetDir("standalone"), ".env.example"),
      "utf-8",
    );
    expect(content).toContain('DATABASE_URL=""');
    expect(content).not.toContain('DATABASE_URL="postgres://');
    expect(content).not.toContain("DATABASE_AUTO_MIGRATE");
    expect(content).toContain('REDIS_URL="memory://"');
    expect(content).not.toContain('REDIS_URL="redis://');
  });

  test("index.ts sets rootDir", async () => {
    await scaffoldProject("check-index", targetDir("check-index"), {
      includeDb: false,
      includeExample: false,
    });

    const content = fs.readFileSync(
      path.join(targetDir("check-index"), "index.ts"),
      "utf-8",
    );
    expect(content).toContain("api.rootDir = import.meta.dir");
  });

  test(".env.example uses project name", async () => {
    await scaffoldProject("cool-api", targetDir("cool-api"), {
      includeDb: true,
      includeExample: false,
    });

    const content = fs.readFileSync(
      path.join(targetDir("cool-api"), ".env.example"),
      "utf-8",
    );
    expect(content).toContain("PROCESS_NAME=cool-api");
    expect(content).toContain("cool-api");
  });

  test("config files use keryx package imports", async () => {
    await scaffoldProject("check-config", targetDir("check-config"), {
      includeDb: false,
      includeExample: false,
    });

    const process = fs.readFileSync(
      path.join(targetDir("check-config"), "config/process.ts"),
      "utf-8",
    );
    expect(process).toContain('from "keryx"');
    expect(process).not.toContain("../util/config");

    const web = fs.readFileSync(
      path.join(targetDir("check-config"), "config/server/web.ts"),
      "utf-8",
    );
    expect(web).toContain('from "keryx"');
    expect(web).not.toContain("../../util/config");
    expect(web).not.toContain("../../util/clientIp");
    expect(web).not.toContain("../../classes/TypedError");

    // No scaffolded config file may import framework internals by relative
    // path — those files don't exist in the user's project.
    const configDir = path.join(targetDir("check-config"), "config");
    for (const file of fs.readdirSync(configDir, { recursive: true })) {
      if (!String(file).endsWith(".ts")) continue;
      const content = fs.readFileSync(
        path.join(configDir, String(file)),
        "utf-8",
      );
      expect(content).not.toMatch(/from ["'](?:\.\.\/)+(?:util|classes)\//);
    }

    const index = fs.readFileSync(
      path.join(targetDir("check-config"), "config/index.ts"),
      "utf-8",
    );
    expect(index).toContain("export default");
    expect(index).not.toContain("export const config");
  });

  test("throws if directory already exists", async () => {
    const dir = targetDir("existing");
    fs.mkdirSync(dir, { recursive: true });

    expect(
      scaffoldProject("existing", dir, {
        includeDb: true,
        includeExample: true,
      }),
    ).rejects.toThrow('Directory "existing" already exists');
  });
});

describe("scaffolded mcp config", () => {
  // Regression: the templates shipped `mcp = { enabled: false, … }` long after
  // `enabled` was removed from McpActionConfig. It type-checks as an excess
  // property in an untyped class field, so nothing caught it — every generated
  // app carried a silently ignored option.
  const MCP_FIELDS = [
    "tool",
    "isLoginAction",
    "isSignupAction",
    "resource",
    "prompt",
    "ui",
    "responseFormat",
  ];

  test("uses only real McpActionConfig keys", async () => {
    const dir = targetDir("mcp-keys");
    await scaffoldProject("mcp-keys", dir, {
      includeDb: true,
      includeExample: true,
    });

    const actionsDir = path.join(dir, "actions");
    const files = fs
      .readdirSync(actionsDir)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => path.join(actionsDir, f));
    expect(files.length).toBeGreaterThan(0);

    const offenders: string[] = [];
    for (const file of files) {
      const src = fs.readFileSync(file, "utf-8");
      for (const m of src.matchAll(/\bmcp\s*=\s*\{([^}]*)\}/g)) {
        for (const k of m[1].matchAll(/(\w+)\s*:/g)) {
          if (!MCP_FIELDS.includes(k[1])) {
            offenders.push(`${path.basename(file)}: mcp.${k[1]}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("does not opt scaffolded auth actions into tool exposure", async () => {
    const dir = targetDir("mcp-optin");
    await scaffoldProject("mcp-optin", dir, {
      includeDb: true,
      includeExample: true,
    });

    const session = fs.readFileSync(
      path.join(dir, "actions/session.ts"),
      "utf-8",
    );
    expect(session).toContain("isLoginAction: true");
    expect(session).not.toContain("tool: true");
  });
});

describe("generateBuiltinActionContents", () => {
  test("rewrites every framework-relative import to the keryx package", async () => {
    const contents = await generateBuiltinActionContents();
    for (const [file, content] of contents) {
      // `../package.json` is the app's own package.json, so it stays relative
      const relativeImports = [
        ...content.matchAll(/from ["'](\.{1,2}\/[^"']+)["']/g),
      ]
        .map((m) => m[1])
        .filter((spec) => spec !== "../package.json");
      expect({ file, relativeImports }).toEqual({ file, relativeImports: [] });
    }
    expect(contents.get("actions/swagger.ts")).toContain(
      'import { zodToOpenApiSchema } from "keryx";',
    );
  });
});
