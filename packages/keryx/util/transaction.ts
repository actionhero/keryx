import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PoolClient } from "pg";
import { api, logger } from "../api";
import { ErrorType, TypedError } from "../classes/TypedError";

/**
 * A callback registered with {@link Transaction.afterCommit} (or the standalone
 * {@link afterCommit} helper). It may be sync or async; its return value is ignored.
 */
export type AfterCommitCallback = () => unknown;

/**
 * A Drizzle database instance scoped to a single PostgreSQL connection.
 * Passed to the {@link withTransaction} callback and stored on `connection.metadata.transaction`
 * by `TransactionMiddleware`. Shares the same query-builder interface as `api.db.db`,
 * so ops functions can accept either without changing their query code.
 */
export type Transaction = NodePgDatabase<Record<string, never>> & {
  /**
   * Register a callback to run once this transaction has committed. Use it for
   * side effects that must not be seen before the data is visible to other
   * connections, such as enqueueing a task that reads a row written in the
   * transaction.
   *
   * Callbacks run in registration order, one at a time, after `COMMIT` succeeds
   * and the pool client has been released. They are discarded if the transaction
   * rolls back. A callback that throws is logged and the remaining callbacks still
   * run; the error can't undo the commit, so it is not re-thrown.
   *
   * With `TransactionMiddleware`, callbacks registered by nested actions (via
   * `connection.act()`) join the outermost transaction and run only when it commits.
   *
   * @param fn - Sync or async callback. Its return value is ignored.
   * @throws {TypedError} With `ErrorType.CONNECTION_ACTION_RUN` if the transaction
   *   has already committed or rolled back.
   *
   * @example
   * ```ts
   * await withTransaction(async (tx) => {
   *   const [row] = await tx.insert(messages).values(input).returning();
   *   tx.afterCommit(() => api.actions.enqueue("message:deliver", { id: row.id }));
   * });
   * ```
   */
  afterCommit(fn: AfterCommitCallback): void;
};

/**
 * Union of the top-level Drizzle database and a transaction-scoped instance.
 * Use this as the `db` parameter type in ops/helper functions so callers can
 * pass either `api.db.db` (no transaction) or a `Transaction` from middleware.
 *
 * @example
 * ```ts
 * import { api, type DbOrTransaction } from "keryx";
 * import { users } from "../schema/users";
 *
 * export async function findUserByEmail(email: string, db: DbOrTransaction = api.db.db) {
 *   return db.select().from(users).where(eq(users.email, email)).limit(1);
 * }
 * ```
 */
export type DbOrTransaction = NodePgDatabase<Record<string, never>>;

/**
 * Throw a clear error when code that needs Postgres runs while the database is
 * disabled (`DATABASE_URL` empty or `"none"`). Without this, callers would fail with
 * an opaque `cannot read properties of undefined` on `api.db.pool` / `api.db.db`.
 *
 * @param feature - What needed the database, included in the error message.
 * @throws {TypedError} With `ErrorType.SERVER_INITIALIZATION` when `api.db.enabled` is `false`.
 */
export function assertDatabaseEnabled(feature: string) {
  if (api.db?.enabled) return;
  throw new TypedError({
    message: `${feature} requires a database, but the database is disabled (DATABASE_URL is empty or "none")`,
    type: ErrorType.SERVER_INITIALIZATION,
  });
}

/**
 * Run a callback inside a database transaction with automatic commit/rollback.
 *
 * Acquires a dedicated `PoolClient` from `api.db.pool`, issues `BEGIN`, and
 * creates a Drizzle instance scoped to that client. If `fn` resolves, the
 * transaction is committed; if it throws, the transaction is rolled back and
 * the error is re-thrown. The pool client is always released.
 *
 * For request-scoped transactions that span middleware + action execution,
 * use `TransactionMiddleware` instead — it manages the same lifecycle
 * automatically via `connection.metadata.transaction`.
 *
 * @param fn - Async callback that receives a transaction-scoped Drizzle instance.
 *   All queries executed through `tx` participate in the same transaction.
 * @returns The value returned by `fn`.
 * @throws {TypedError} Re-throws `TypedError` directly. Wraps other errors in
 *   a `TypedError` with `ErrorType.CONNECTION_ACTION_RUN`. Throws
 *   `ErrorType.SERVER_INITIALIZATION` when the database is disabled.
 *
 * @example
 * ```ts
 * const user = await withTransaction(async (tx) => {
 *   const [created] = await tx.insert(users).values({ name: "Alice" }).returning();
 *   await tx.insert(auditLogs).values({ action: "user:create", userId: created.id });
 *   return created;
 * });
 * ```
 */
export async function withTransaction<T>(
  fn: (tx: Transaction) => Promise<T>,
): Promise<T> {
  assertDatabaseEnabled("withTransaction");
  const client = await api.db.pool.connect();
  let scope: TransactionScope | undefined;
  let result: T;
  try {
    scope = await beginTransaction(client);
    result = await fn(scope.tx);
    await scope.commit();
  } catch (e) {
    if (scope) await scope.rollback();
    else await client.query("ROLLBACK");
    if (e instanceof TypedError) throw e;
    throw new TypedError({
      message: `${e}`,
      type: ErrorType.CONNECTION_ACTION_RUN,
      cause: e,
    });
  } finally {
    client.release();
  }
  await scope.runAfterCommit();
  return result;
}

/**
 * Run `fn` after the transaction commits, or right away when `db` is not a
 * transaction. Lets ops functions that take a {@link DbOrTransaction} defer side
 * effects (like enqueueing a task) without knowing which one they were given.
 *
 * - Given a {@link Transaction}, this is the same as `db.afterCommit(fn)`: `fn` runs
 *   after `COMMIT`, is discarded on rollback, and a thrown error is logged rather
 *   than re-thrown.
 * - Given `api.db.db` (or any non-transaction instance), the write has already
 *   happened, so `fn` is awaited immediately and its errors propagate to the caller.
 *
 * @param db - `api.db.db`, any {@link DbOrTransaction}, or a `Transaction` from
 *   `withTransaction` / `TransactionMiddleware`.
 * @param fn - Sync or async callback. Its return value is ignored.
 * @throws {TypedError} With `ErrorType.CONNECTION_ACTION_RUN` if `db` is a transaction
 *   that has already committed or rolled back.
 *
 * @example
 * ```ts
 * export async function sendMessage(input: NewMessage, db: DbOrTransaction = api.db.db) {
 *   const [row] = await db.insert(messages).values(input).returning();
 *   await afterCommit(db, () => api.actions.enqueue("message:deliver", { id: row.id }));
 *   return row;
 * }
 * ```
 */
export async function afterCommit<
  TSchema extends Record<string, unknown> = Record<string, never>,
>(db: NodePgDatabase<TSchema>, fn: AfterCommitCallback): Promise<void> {
  if (isTransaction(db)) {
    db.afterCommit(fn);
    return;
  }
  await fn();
}

/**
 * Whether `db` is a transaction-scoped instance (from `withTransaction` or
 * `TransactionMiddleware`) rather than the top-level `api.db.db`.
 *
 * @param db - The instance to check.
 */
export function isTransaction<
  TSchema extends Record<string, unknown> = Record<string, never>,
>(
  db: NodePgDatabase<TSchema>,
): db is NodePgDatabase<TSchema> & Pick<Transaction, "afterCommit"> {
  return (
    "afterCommit" in db &&
    typeof (db as Partial<Pick<Transaction, "afterCommit">>).afterCommit ===
      "function"
  );
}

/**
 * @internal Lifecycle handle for a transaction opened by {@link beginTransaction}.
 * Shared by `withTransaction` and `TransactionMiddleware`.
 */
export interface TransactionScope {
  /** The transaction-scoped Drizzle instance, with `afterCommit()` attached. */
  tx: Transaction;
  /** Issue `COMMIT`. After it succeeds, `afterCommit` registrations are refused. */
  commit(): Promise<void>;
  /** Issue `ROLLBACK` and discard every registered `afterCommit` callback. */
  rollback(): Promise<void>;
  /**
   * Run the registered callbacks in order if the transaction committed; a no-op
   * otherwise. Call after releasing the pool client. Errors are logged, not thrown.
   */
  runAfterCommit(): Promise<void>;
}

/**
 * @internal Issue `BEGIN` on `client` and return a {@link TransactionScope}.
 * The caller owns `client` and must release it.
 *
 * @param client - A dedicated client checked out from `api.db.pool`.
 */
export async function beginTransaction(
  client: PoolClient,
): Promise<TransactionScope> {
  await client.query("BEGIN");

  let state: "open" | "committed" | "rolledBack" = "open";
  let callbacks: AfterCommitCallback[] = [];

  const tx: Transaction = Object.assign(drizzle(client), {
    afterCommit(fn: AfterCommitCallback) {
      if (state !== "open") {
        throw new TypedError({
          message: `afterCommit() called on a transaction that has already ${state === "committed" ? "committed" : "rolled back"}`,
          type: ErrorType.CONNECTION_ACTION_RUN,
        });
      }
      callbacks.push(fn);
    },
  });

  return {
    tx,
    async commit() {
      await client.query("COMMIT");
      state = "committed";
      logger.debug("transaction committed");
    },
    async rollback() {
      state = "rolledBack";
      callbacks = [];
      await client.query("ROLLBACK");
      logger.debug("transaction rolled back");
    },
    async runAfterCommit() {
      if (state !== "committed") return;
      const pending = callbacks;
      callbacks = [];
      for (const fn of pending) {
        try {
          await fn();
        } catch (e) {
          logger.error(`afterCommit callback failed: ${e}`, {
            error: e instanceof Error ? e.stack : e,
          });
        }
      }
    },
  };
}
