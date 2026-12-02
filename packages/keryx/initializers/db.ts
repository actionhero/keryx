import fs from "node:fs";
import { unlink } from "node:fs/promises";
import { $, Glob } from "bun";
import { type Config as DrizzleMigrateConfig } from "drizzle-kit";
import { DefaultLogger, is, type LogWriter, sql } from "drizzle-orm";
import type { MigrationConfig } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { PgTable } from "drizzle-orm/pg-core";
import path from "path";
import { Pool } from "pg";
import { api, logger } from "../api";
import { Initializer } from "../classes/Initializer";
import { ErrorType, TypedError } from "../classes/TypedError";
import { config } from "../config";
import {
  formatConnectionStringForLogging,
  isDatabaseDisabled,
  throwConnectionError,
} from "../util/connectionString";
import { globModuleExports } from "../util/glob";

const namespace = "db";

const SCHEMA_DIR = "schema";

/** Characters allowed in a migration name, which becomes part of a file name. */
const MIGRATION_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * Key for the Postgres advisory lock held while migrations run. Advisory locks are
 * scoped to the current database, so processes pointed at different databases on the
 * same server never wait on each other. Any other code taking an advisory lock in the
 * same database should avoid this key.
 */
export const MIGRATION_LOCK_KEY = 4_719_322_158;

/**
 * Apply pending Drizzle migrations while holding a Postgres advisory lock, so that
 * several processes booting against the same database at once (an API service and a
 * worker deployed together, for example) don't race to apply the same migration.
 *
 * The first process to take the lock migrates; the others wait on
 * `pg_advisory_lock()`, then find nothing pending and return. The lock and the
 * migration share one dedicated connection checked out of `pool`, so this works with
 * `pool.max` set to 1. The lock is session-level: it is released in a `finally` block,
 * and Postgres releases it on its own if the connection dies mid-migration.
 *
 * @param pool - Pool to check a connection out of. The connection is returned to the
 * pool afterwards, or destroyed if anything failed so a broken session isn't reused.
 * @param config - Drizzle migration config. `migrationsFolder` must contain
 * `meta/_journal.json`; `migrationsTable` and `migrationsSchema` default to Drizzle's
 * `drizzle.__drizzle_migrations`.
 * @param options - `onWait` is called once, before blocking, when another process
 * already holds the lock. Useful for logging why startup is paused.
 * @throws Whatever Drizzle's `migrate()` throws when a migration fails. The lock is
 * still released.
 */
export async function migrateWithLock(
  pool: InstanceType<typeof Pool>,
  config: MigrationConfig,
  options: { onWait?: () => void } = {},
) {
  const client = await pool.connect();
  let failure: Error | undefined;
  try {
    const { rows } = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock($1) AS locked",
      [MIGRATION_LOCK_KEY],
    );
    if (!rows[0]?.locked) {
      options.onWait?.();
      await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    }

    try {
      await migrate(drizzle(client), config);
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
    }
  } catch (e) {
    failure = e instanceof Error ? e : new Error(String(e));
    throw e;
  } finally {
    // Destroying the connection on failure also ends the session, which releases
    // the lock if the unlock query itself never ran.
    client.release(failure);
  }
}

/** Options for {@link DB.generateMigrations}. */
export type GenerateMigrationsOptions = {
  /**
   * Descriptive suffix for the migration file and journal tag, passed to
   * `drizzle-kit generate --name`. `"add-media-table"` produces
   * `drizzle/0001_add-media-table.sql` instead of a random tag like
   * `0001_noisy_zarda.sql`. Letters, digits, `-` and `_` only. An empty string
   * counts as no name.
   */
  name?: string;
};

/**
 * Check whether the project has any drizzle schema files to generate migrations from.
 * A freshly-scaffolded project (or one whose last schema file was deleted) has an
 * empty `schema/` directory, which `drizzle-kit generate` treats as a fatal error.
 *
 * @param schemaDir - Absolute path to the project's `schema/` directory. A missing
 * directory counts as empty rather than an error.
 * @returns `true` when at least one non-dotfile `.ts`/`.tsx`/`.js` file exists in the tree.
 */
async function hasSchemaFiles(schemaDir: string) {
  if (!fs.existsSync(schemaDir)) return false;

  const glob = new Glob("**/*.{ts,tsx,js,mjs,cjs}");
  for await (const file of glob.scan(schemaDir)) {
    if (path.basename(file).startsWith(".")) continue;
    return true;
  }

  return false;
}

/**
 * Build a registry of the project's Drizzle tables so the framework and plugins can
 * enumerate the database at runtime. Drizzle itself only ever sees the tables an action
 * imports directly, which leaves generic tooling — an admin dashboard, a schema
 * explorer — with nothing to introspect.
 *
 * Every `.ts` file under the directory is imported and its exports filtered down to
 * Drizzle tables. Keys are the *export* names (`users`), which may differ from the SQL
 * table names (`"users"`); use `getTableName()` when the SQL name is what you need.
 *
 * @param schemaDir - Absolute path to the project's `schema/` directory. A missing
 * directory yields an empty registry, so `schema/` remains an optional convention and
 * schema-less projects are unaffected.
 * @returns Map of export name to Drizzle table, ready to hand to `db.select().from()`
 * or `getTableConfig()`.
 * @throws {TypedError} With `ErrorType.SERVER_INITIALIZATION` if a schema file fails to import.
 */
export async function loadSchema(schemaDir: string) {
  return globModuleExports<PgTable>(schemaDir, (value): value is PgTable =>
    is(value, PgTable),
  );
}

declare module "keryx" {
  export interface API {
    [namespace]: Awaited<ReturnType<DB["initialize"]>>;
  }
}

/**
 * Initializer that connects Drizzle ORM to Postgres, runs migrations, and exposes
 * `api.db.db` (the Drizzle instance), `api.db.pool` and `api.db.schema`.
 *
 * An empty `DATABASE_URL` (or `"none"`) disables the database: nothing connects, no
 * migrations run, `api.db.enabled` is `false`, and `api.db.db` / `api.db.pool` stay
 * unset. Helpers that need a database (`withTransaction`, `TransactionMiddleware`,
 * `zIdOrModel`) then throw a clear `TypedError` instead.
 */
export class DB extends Initializer {
  constructor() {
    super(namespace);
  }

  async initialize() {
    const schema = await loadSchema(path.join(api.rootDir, SCHEMA_DIR));
    const tableCount = Object.keys(schema).length;
    logger.debug(`loaded ${tableCount} table(s) from ${SCHEMA_DIR}/`);

    const dbContainer = {} as {
      db: ReturnType<typeof drizzle>;
      pool: InstanceType<typeof Pool>;
    };
    return Object.assign(
      {
        generateMigrations: this.generateMigrations,
        clearDatabase: this.clearDatabase,
        schema,
        /** `false` when `DATABASE_URL` is empty or `"none"` and no database is connected. */
        enabled: false,
      },
      dbContainer,
    );
  }

  async start() {
    if (isDatabaseDisabled(config.database.connectionString)) {
      api.db.enabled = false;
      logger.warn('database disabled (DATABASE_URL is empty or "none")');
      const tableCount = Object.keys(api.db.schema).length;
      if (tableCount > 0) {
        logger.warn(
          `${tableCount} table(s) found in ${SCHEMA_DIR}/ will not be available without a database`,
        );
      }
      return;
    }

    api.db.enabled = true;
    api.db.pool = new Pool({
      connectionString: config.database.connectionString,
      ...config.database.pool,
    });

    class DrizzleLogger implements LogWriter {
      write(message: string) {
        logger.debug(message);
      }
    }

    api.db.db = drizzle(api.db.pool, {
      schema: api.db.schema,
      logger: new DefaultLogger({ writer: new DrizzleLogger() }),
    });

    try {
      await api.db.db.execute(sql`SELECT NOW()`);
    } catch (e) {
      throwConnectionError("database", config.database.connectionString, e);
    }

    if (config.database.autoMigrate) {
      try {
        const migrationsFolder = path.join(api.rootDir, "drizzle");
        const journalPath = path.join(
          migrationsFolder,
          "meta",
          "_journal.json",
        );
        if (!fs.existsSync(journalPath)) {
          fs.mkdirSync(path.dirname(journalPath), { recursive: true });
          fs.writeFileSync(journalPath, JSON.stringify({ entries: [] }));
          logger.info("created empty drizzle migrations journal");
        }
        await migrateWithLock(
          api.db.pool,
          { migrationsFolder },
          {
            onWait: () =>
              logger.info(
                "another process is migrating the database, waiting for it to finish",
              ),
          },
        );
        logger.info("database migrated successfully");
      } catch (e) {
        throw new TypedError({
          type: ErrorType.SERVER_INITIALIZATION,
          message: `Cannot migrate database (${formatConnectionStringForLogging(config.database.connectionString)}): ${e}`,
        });
      }
    }

    logger.info(
      `database connection established (${formatConnectionStringForLogging(config.database.connectionString)})`,
    );
  }

  async stop() {
    if (api.db.db && api.db.pool) {
      try {
        await api.db.pool.end();
        logger.info("database connection closed");
      } catch (e) {
        logger.error("error closing database connection", e);
      }
    }
  }

  /**
   * Generate migrations for the database schema.
   * Learn more @ https://orm.drizzle.team/kit-docs/overview
   *
   * An empty `schema/` directory is a legitimate state for a new project, so this
   * is a no-op (rather than an error) when there is nothing to generate from.
   *
   * @param options - Optional settings. `options.name` names the migration
   * (`0001_<name>.sql` and the matching journal `tag`); without it drizzle-kit picks a
   * random name.
   * @throws {TypedError} With `ErrorType.SERVER_INITIALIZATION` if the name contains
   * characters other than letters, digits, `-` and `_`, or if `drizzle-kit generate` fails.
   */
  async generateMigrations(options: GenerateMigrationsOptions = {}) {
    const schemaDir = path.join(api.rootDir, SCHEMA_DIR);
    const migrationsDir = path.join(api.rootDir, "drizzle");
    const name = options.name || undefined;

    if (name !== undefined && !MIGRATION_NAME_PATTERN.test(name)) {
      throw new TypedError({
        message: `Invalid migration name "${name}": use only letters, digits, "-" and "_"`,
        type: ErrorType.SERVER_INITIALIZATION,
      });
    }

    if (!(await hasSchemaFiles(schemaDir))) {
      logger.info(
        `no schema files found in ${SCHEMA_DIR}/ - nothing to generate`,
      );
      return;
    }

    // Paths stay relative — drizzle-kit concatenates `out` onto "./" when reading
    // existing snapshots, so an absolute path breaks on any non-empty migrations
    // folder. The child process is run with cwd set to the project root instead.
    const migrationConfig: DrizzleMigrateConfig = {
      dialect: "postgresql" as const,
      schema: path.join(SCHEMA_DIR, "*"),
      dbCredentials: {
        url: config.database.connectionString,
      },
      out: "drizzle",
    };

    const fileContent = `export default ${JSON.stringify(migrationConfig, null, 2)}`;
    const tmpfilePath = path.join(migrationsDir, "config.tmp.ts");

    try {
      await Bun.write(tmpfilePath, fileContent);
      // .nothrow() so a failing drizzle-kit surfaces as a TypedError with its
      // stderr, rather than a bare ShellError from the tagged template.
      const nameArgs = name === undefined ? [] : ["--name", name];
      const { exitCode, stdout, stderr } =
        await $`bun drizzle-kit generate --config ${tmpfilePath} ${nameArgs}`
          .cwd(api.rootDir)
          .nothrow();
      logger.trace(stdout.toString());
      if (exitCode !== 0) {
        throw new TypedError({
          message: `Failed to generate migrations: ${stderr.toString()}`,
          type: ErrorType.SERVER_INITIALIZATION,
        });
      }
    } finally {
      const filePointer = Bun.file(tmpfilePath);
      if (await filePointer.exists()) await unlink(tmpfilePath);
    }
  }

  /**
   * Erase all the tables in the active database.  Will fail on production environments.
   * A no-op when the database is disabled.
   */
  async clearDatabase(restartIdentity = true, cascade = true) {
    if (Bun.env.NODE_ENV === "production") {
      throw new TypedError({
        message: "clearDatabase cannot be called in production",
        type: ErrorType.SERVER_INITIALIZATION,
      });
    }

    if (!api.db.enabled) return;

    const { rows } = await api.db.db.execute(
      sql`SELECT tablename FROM pg_tables WHERE schemaname = CURRENT_SCHEMA`,
    );

    for (const row of rows) {
      logger.debug(`truncating table ${row.tablename}`);
      await api.db.db.execute(
        sql.raw(
          `TRUNCATE TABLE "${row.tablename}" ${restartIdentity ? "RESTART IDENTITY" : ""} ${cascade ? "CASCADE" : ""} `,
        ),
      );
    }
  }
}
