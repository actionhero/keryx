import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { getTableName, is, sql } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import fs from "fs";
import os from "os";
import path from "path";
import { Pool } from "pg";
import { api } from "../../api";
import { ErrorType, TypedError } from "../../classes/TypedError";
import { config } from "../../config";
import {
  DB,
  loadSchema,
  MIGRATION_LOCK_KEY,
  migrateWithLock,
} from "../../initializers/db";
import { HOOK_TIMEOUT } from "../setup";

beforeAll(async () => {
  await api.start();
}, HOOK_TIMEOUT);

afterAll(async () => {
  await api.stop();
}, HOOK_TIMEOUT);

describe("DB initializer", () => {
  test("declares no initializer dependencies", () => {
    const d = new DB();
    expect(d.dependsOn).toEqual([]);
  });

  test("exposes a Pool and a drizzle instance on api.db", () => {
    expect(api.db.pool).toBeInstanceOf(Pool);
    expect(api.db.db).toBeDefined();
    expect(typeof api.db.db.execute).toBe("function");
  });

  test("exposes clearDatabase and generateMigrations methods", () => {
    expect(typeof api.db.clearDatabase).toBe("function");
    expect(typeof api.db.generateMigrations).toBe("function");
  });

  test("exposes a schema registry on api.db", () => {
    // api.rootDir is the framework package itself, which has no schema/ directory,
    // so the registry is empty rather than absent.
    expect(api.db.schema).toEqual({});
  });

  describe("loadSchema", () => {
    const fixtureSchemaDir = path.join(
      import.meta.dir,
      "..",
      "fixtures",
      "schema",
    );

    test("registers every Drizzle table it finds, keyed by export name", async () => {
      const schema = await loadSchema(fixtureSchemaDir);

      expect(Object.keys(schema).sort()).toEqual(["gadgets", "widgets"]);
      expect(is(schema.widgets, PgTable)).toBe(true);
      expect(getTableName(schema.widgets)).toBe("widgets");
      expect(getTableName(schema.gadgets)).toBe("gadgets_table");
    });

    test("ignores schema exports that are not tables", async () => {
      const schema = await loadSchema(fixtureSchemaDir);

      expect(schema.WIDGET_KINDS).toBeUndefined();
      expect(schema.widgetLabel).toBeUndefined();
    });

    test("returns an empty registry when schema/ does not exist", async () => {
      const schema = await loadSchema(
        path.join(api.rootDir, "no-such-schema-dir"),
      );

      expect(schema).toEqual({});
    });

    test("registered tables can be handed straight to the query builder", async () => {
      const schema = await loadSchema(fixtureSchemaDir);
      const { sql: query } = api.db.db.select().from(schema.widgets).toSQL();

      expect(query).toContain('"widgets"');
    });
  });

  test("round-trips SELECT NOW() through the raw pool", async () => {
    const result = await api.db.pool.query("SELECT NOW() as now");
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].now).toBeInstanceOf(Date);
  });

  test("round-trips SELECT 1 through the drizzle instance", async () => {
    const result = await api.db.db.execute(sql`SELECT 1::int as one`);
    const rows = result.rows as unknown as Array<{ one: number }>;
    expect(rows[0].one).toBe(1);
  });

  test("pool handles concurrent queries", async () => {
    const queries = Array.from({ length: 5 }, () =>
      api.db.pool.query("SELECT pg_sleep(0), 1 as one"),
    );
    const results = await Promise.all(queries);
    for (const r of results) {
      expect(r.rows[0].one).toBe(1);
    }
  });

  test("clearDatabase throws in production environment", async () => {
    const originalNodeEnv = Bun.env.NODE_ENV;
    Bun.env.NODE_ENV = "production";
    try {
      await expect(api.db.clearDatabase()).rejects.toThrow(TypedError);
      try {
        await api.db.clearDatabase();
      } catch (e) {
        expect(e).toBeInstanceOf(TypedError);
        expect((e as TypedError).type).toBe(ErrorType.SERVER_INITIALIZATION);
        expect((e as TypedError).message).toContain("production");
      }
    } finally {
      Bun.env.NODE_ENV = originalNodeEnv;
    }
  });

  test(
    "generateMigrations is a no-op when the project has no schema files",
    async () => {
      // api.rootDir is the framework package itself, which has no schema/ directory.
      expect(fs.existsSync(path.join(api.rootDir, "schema"))).toBe(false);
      await expect(api.db.generateMigrations()).resolves.toBeUndefined();
      // The early return happens before the temp drizzle-kit config is written.
      expect(
        fs.existsSync(path.join(api.rootDir, "drizzle", "config.tmp.ts")),
      ).toBe(false);
    },
    HOOK_TIMEOUT,
  );

  test(
    "generateMigrations is a no-op when schema/ holds only placeholders",
    async () => {
      // Mirrors `keryx new --no-example`, which scaffolds schema/.gitkeep and nothing else.
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "keryx-schema-"));
      const originalRootDir = api.rootDir;
      api.rootDir = tmpRoot;

      try {
        fs.mkdirSync(path.join(tmpRoot, "schema"));
        fs.writeFileSync(path.join(tmpRoot, "schema", ".gitkeep"), "");
        await expect(api.db.generateMigrations()).resolves.toBeUndefined();
        expect(fs.existsSync(path.join(tmpRoot, "drizzle"))).toBe(false);
      } finally {
        api.rootDir = originalRootDir;
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    },
    HOOK_TIMEOUT,
  );

  test(
    "generateMigrations runs drizzle-kit when a schema file exists",
    async () => {
      // Inside the package so the generated schema file can resolve `drizzle-orm`.
      const tmpRoot = fs.mkdtempSync(
        path.join(import.meta.dir, "..", "..", "tmp-schema-"),
      );
      const originalRootDir = api.rootDir;
      api.rootDir = tmpRoot;

      try {
        fs.mkdirSync(path.join(tmpRoot, "schema"));
        fs.writeFileSync(
          path.join(tmpRoot, "schema", "widgets.ts"),
          [
            `import { pgTable, serial, text } from "drizzle-orm/pg-core";`,
            `export const widgets = pgTable("widgets", {`,
            `  id: serial("id").primaryKey(),`,
            `  name: text("name").notNull(),`,
            `});`,
          ].join("\n"),
        );

        await api.db.generateMigrations();

        const generated = fs
          .readdirSync(path.join(tmpRoot, "drizzle"))
          .filter((f) => f.endsWith(".sql"));
        expect(generated.length).toBeGreaterThan(0);
        // The temp drizzle-kit config is always cleaned up.
        expect(
          fs.existsSync(path.join(tmpRoot, "drizzle", "config.tmp.ts")),
        ).toBe(false);
      } finally {
        api.rootDir = originalRootDir;
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    },
    HOOK_TIMEOUT,
  );

  test(
    "generateMigrations names the migration file and journal tag",
    async () => {
      const tmpRoot = fs.mkdtempSync(
        path.join(import.meta.dir, "..", "..", "tmp-schema-"),
      );
      const originalRootDir = api.rootDir;
      api.rootDir = tmpRoot;

      try {
        fs.mkdirSync(path.join(tmpRoot, "schema"));
        fs.writeFileSync(
          path.join(tmpRoot, "schema", "widgets.ts"),
          [
            `import { pgTable, serial } from "drizzle-orm/pg-core";`,
            `export const widgets = pgTable("widgets", {`,
            `  id: serial("id").primaryKey(),`,
            `});`,
          ].join("\n"),
        );

        await api.db.generateMigrations({ name: "add-widgets-table" });

        const generated = fs
          .readdirSync(path.join(tmpRoot, "drizzle"))
          .filter((f) => f.endsWith(".sql"));
        expect(generated).toEqual(["0000_add-widgets-table.sql"]);

        const journal = JSON.parse(
          fs.readFileSync(
            path.join(tmpRoot, "drizzle", "meta", "_journal.json"),
            "utf-8",
          ),
        );
        expect(journal.entries.map((e: { tag: string }) => e.tag)).toEqual([
          "0000_add-widgets-table",
        ]);
      } finally {
        api.rootDir = originalRootDir;
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    },
    HOOK_TIMEOUT,
  );

  test("generateMigrations rejects names that aren't file-name safe", async () => {
    for (const name of ["../escape", "has space", "semi;colon"]) {
      const promise = api.db.generateMigrations({ name });
      await expect(promise).rejects.toThrow(TypedError);
      await expect(promise).rejects.toThrow(/Invalid migration name/);
    }
  });

  test("stop() is a no-op when pool was never initialized", async () => {
    // Verifies the `if (api.db.db && api.db.pool)` guard in DB.stop().
    const standalone = new DB();
    const liveDb = api.db;
    (api as any).db = { db: undefined, pool: undefined };
    try {
      await expect(standalone.stop()).resolves.toBeUndefined();
    } finally {
      (api as any).db = liveDb;
    }
  });
});

describe("migrateWithLock", () => {
  // Each test migrates into its own schema (which also holds Drizzle's bookkeeping
  // table), so nothing leaks into the shared test database.
  let tmpRoot: string;
  let migrationsSchema: string;
  const pools: InstanceType<typeof Pool>[] = [];

  /** A separate pool stands in for a separate process booting against the same database. */
  function newPool() {
    const pool = new Pool({
      connectionString: config.database.connectionString,
      max: 1,
    });
    pools.push(pool);
    return pool;
  }

  /** Write a one-migration Drizzle folder. `{schema}` in the SQL is replaced. */
  function writeMigration(statements: string[]) {
    const folder = path.join(tmpRoot, "drizzle");
    fs.mkdirSync(path.join(folder, "meta"), { recursive: true });
    const tag = "0000_lock_test";
    fs.writeFileSync(
      path.join(folder, "meta", "_journal.json"),
      JSON.stringify({
        version: "7",
        dialect: "postgresql",
        entries: [
          { idx: 0, version: "7", when: Date.now(), tag, breakpoints: true },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(folder, `${tag}.sql`),
      statements
        .map((stmt) => stmt.replaceAll("{schema}", migrationsSchema))
        .join("\n--> statement-breakpoint\n"),
    );
    return { migrationsFolder: folder, migrationsSchema };
  }

  async function appliedMigrationCount() {
    const { rows } = await api.db.pool.query(
      `SELECT count(*)::int AS count FROM "${migrationsSchema}"."__drizzle_migrations"`,
    );
    return rows[0].count as number;
  }

  async function lockIsFree() {
    const client = await api.db.pool.connect();
    try {
      const { rows } = await client.query(
        "SELECT pg_try_advisory_lock($1) AS locked",
        [MIGRATION_LOCK_KEY],
      );
      if (rows[0].locked) {
        await client.query("SELECT pg_advisory_unlock($1)", [
          MIGRATION_LOCK_KEY,
        ]);
      }
      return rows[0].locked as boolean;
    } finally {
      client.release();
    }
  }

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "keryx-migrate-lock-"));
    migrationsSchema = `migrate_lock_${Math.random().toString(36).slice(2, 10)}`;
  });

  afterEach(async () => {
    await Promise.all(pools.splice(0).map((pool) => pool.end()));
    await api.db.pool.query(
      `DROP SCHEMA IF EXISTS "${migrationsSchema}" CASCADE`,
    );
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test(
    "processes migrating at the same moment apply each migration once",
    async () => {
      const migrationConfig = writeMigration([
        `CREATE TABLE "{schema}"."waitlist_signups" ("id" serial PRIMARY KEY, "email" text NOT NULL)`,
        // Hold the transaction open so the processes overlap mid-migration.
        "SELECT pg_sleep(0.3)",
      ]);

      let waits = 0;
      const onWait = () => waits++;
      await Promise.all([
        migrateWithLock(newPool(), migrationConfig, { onWait }),
        migrateWithLock(newPool(), migrationConfig, { onWait }),
        migrateWithLock(newPool(), migrationConfig, { onWait }),
      ]);

      expect(waits).toBe(2);
      expect(await appliedMigrationCount()).toBe(1);
      expect(await lockIsFree()).toBe(true);
    },
    HOOK_TIMEOUT,
  );

  test(
    "waits for another session holding the lock, then migrates",
    async () => {
      const migrationConfig = writeMigration([
        `CREATE TABLE "{schema}"."widgets" ("id" serial PRIMARY KEY)`,
      ]);

      const holder = await newPool().connect();
      await holder.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);

      let waited = false;
      let done = false;
      const migrating = migrateWithLock(newPool(), migrationConfig, {
        onWait: () => (waited = true),
      }).then(() => (done = true));

      await new Promise((r) => setTimeout(r, 300));
      expect(waited).toBe(true);
      expect(done).toBe(false);

      await holder.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
      holder.release();
      await migrating;

      expect(done).toBe(true);
      expect(await appliedMigrationCount()).toBe(1);
    },
    HOOK_TIMEOUT,
  );

  test(
    "releases the lock when a migration fails",
    async () => {
      const migrationConfig = writeMigration([
        "SELECT * FROM table_that_does_not_exist",
      ]);
      const pool = newPool();

      await expect(migrateWithLock(pool, migrationConfig)).rejects.toThrow(
        /table_that_does_not_exist/,
      );
      expect(await lockIsFree()).toBe(true);
      // The single connection was destroyed, not leaked: the pool still serves queries.
      const { rows } = await pool.query("SELECT 1::int AS one");
      expect(rows[0].one).toBe(1);
    },
    HOOK_TIMEOUT,
  );
});

describe("DB pool exhaustion", () => {
  const originalMax = config.database.pool.max;
  const originalConnectTimeout = config.database.pool.connectionTimeoutMillis;

  beforeAll(async () => {
    await api.stop();
    config.database.pool.max = 2;
    config.database.pool.connectionTimeoutMillis = 500;
    await api.start();
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await api.stop();
    config.database.pool.max = originalMax;
    config.database.pool.connectionTimeoutMillis = originalConnectTimeout;
    await api.start();
  }, HOOK_TIMEOUT);

  test("queues requests beyond pool.max instead of erroring", async () => {
    const start = Date.now();
    const queries = Array.from({ length: 4 }, () =>
      api.db.pool.query("SELECT pg_sleep(0.2), 1 as one"),
    );
    // Yield so the pool dispatches 2 and queues the rest.
    await new Promise((r) => setTimeout(r, 20));
    expect(api.db.pool.waitingCount).toBeGreaterThanOrEqual(1);
    expect(api.db.pool.totalCount).toBeLessThanOrEqual(2);

    const results = await Promise.all(queries);
    expect(results).toHaveLength(4);
    for (const r of results) expect(r.rows[0].one).toBe(1);
    // 4 queries × 0.2s serialized 2-at-a-time should take ~0.4s.
    expect(Date.now() - start).toBeGreaterThanOrEqual(350);
  });

  test("rejects with a timeout error when queue wait exceeds connectionTimeoutMillis", async () => {
    const held = Array.from({ length: 2 }, () =>
      api.db.pool.query("SELECT pg_sleep(2)").catch(() => undefined),
    );
    // Yield so held queries claim both connections.
    await new Promise((r) => setTimeout(r, 20));

    await expect(api.db.pool.query("SELECT 1")).rejects.toThrow(
      /timeout|timed out/i,
    );

    // Let the held queries finish (or fail on shutdown) before moving on.
    await Promise.all(held);
  });

  test("pool recovers after the queue drains", async () => {
    const result = await api.db.pool.query("SELECT 1::int as one");
    expect(result.rows[0].one).toBe(1);
    expect(api.db.pool.waitingCount).toBe(0);

    const burst = await Promise.all(
      Array.from({ length: 4 }, () =>
        api.db.pool.query("SELECT 1::int as one"),
      ),
    );
    expect(burst).toHaveLength(4);
    for (const r of burst) expect(r.rows[0].one).toBe(1);
  });

  test("pool.end() drains in-flight queries on graceful shutdown", async () => {
    // Standalone pool so we don't tear down api.db mid-suite.
    const pool = new Pool({
      connectionString: config.database.connectionString,
      max: 2,
    });
    const inflight = Promise.all([
      pool.query("SELECT pg_sleep(0.2), 1 as one"),
      pool.query("SELECT pg_sleep(0.2), 2 as two"),
    ]);
    // Yield so queries claim connections before we request shutdown.
    await new Promise((r) => setTimeout(r, 20));

    const ended = pool.end();
    const [results] = await Promise.all([inflight, ended]);
    const [q1, q2] = results;
    expect(q1.rows[0].one).toBe(1);
    expect(q2.rows[0].two).toBe(2);

    await expect(pool.query("SELECT 1")).rejects.toThrow();
  });
});
