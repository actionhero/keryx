import type { PoolClient } from "pg";
import { api } from "../api";
import type { ActionMiddleware } from "../classes/Action";
import type { Connection } from "../classes/Connection";
import type { TypedError } from "../classes/TypedError";
import {
  assertDatabaseEnabled,
  beginTransaction,
  type TransactionScope,
} from "../util/transaction";

/**
 * Action middleware that wraps the entire action execution in a database transaction.
 *
 * In `runBefore`, a dedicated `PoolClient` is acquired from `api.db.pool`, a `BEGIN`
 * is issued, and a transaction-scoped Drizzle instance is stored on
 * `connection.metadata.transaction`. Actions and ops functions should use this
 * instance (instead of `api.db.db`) for all queries that must be atomic.
 *
 * In `runAfter`, the transaction is committed on success or rolled back if the
 * action threw an error. The pool client is always released. After a commit,
 * callbacks registered with `tx.afterCommit()` run in order (and are awaited
 * before the response is sent); after a rollback they are discarded.
 *
 * **Re-entrant**: When a parent action already opened a transaction (e.g., via
 * `connection.act()` chaining), the middleware reuses the existing transaction
 * instead of opening a new one. Only the outermost middleware instance commits
 * or rolls back, and `afterCommit` callbacks registered by nested actions run only
 * after that outermost commit.
 *
 * @example
 * ```ts
 * import { Action, api, HTTP_METHOD, TransactionMiddleware, type ActionParams, type Connection } from "keryx";
 *
 * export class TransferFunds extends Action {
 *   constructor() {
 *     super({
 *       name: "transfer:funds",
 *       middleware: [SessionMiddleware, TransactionMiddleware],
 *       web: { route: "/transfer", method: HTTP_METHOD.POST },
 *       inputs: z.object({ fromId: z.number(), toId: z.number(), amount: z.number() }),
 *     });
 *   }
 *
 *   async run(params: ActionParams<TransferFunds>, connection: Connection) {
 *     const tx = connection.metadata.transaction;
 *     await tx.update(accounts).set(...).where(eq(accounts.id, params.fromId));
 *     await tx.update(accounts).set(...).where(eq(accounts.id, params.toId));
 *     // Runs only once the transfer has committed
 *     tx.afterCommit(() => api.actions.enqueue("transfer:notify", { fromId: params.fromId }));
 *     return { success: true };
 *   }
 * }
 * ```
 */
export const TransactionMiddleware: ActionMiddleware = {
  runBefore: async (
    _params: Record<string, unknown>,
    connection: Connection,
  ) => {
    assertDatabaseEnabled("TransactionMiddleware");

    // If a parent action already opened a transaction, reuse it.
    // Track depth so only the outermost middleware commits/rolls back.
    const depth = (connection.metadata._txDepth as number | undefined) ?? 0;
    connection.metadata._txDepth = depth + 1;

    if (depth > 0) return; // already inside a transaction — nothing to do

    const client: PoolClient = await api.db.pool.connect();
    let scope: TransactionScope;
    try {
      scope = await beginTransaction(client);
    } catch (e) {
      client.release();
      throw e;
    }
    connection.metadata.transaction = scope.tx;
    connection.metadata._txClient = client;
    connection.metadata._txScope = scope;
  },

  runAfter: async (
    _params: Record<string, unknown>,
    connection: Connection,
    error?: TypedError,
  ) => {
    const depth = (connection.metadata._txDepth as number | undefined) ?? 0;
    connection.metadata._txDepth = Math.max(0, depth - 1);

    // Only the outermost middleware manages the transaction lifecycle
    if (depth > 1) return;

    const client = connection.metadata._txClient as PoolClient | undefined;
    const scope = connection.metadata._txScope as TransactionScope | undefined;
    if (!client || !scope) return;

    try {
      if (error) await scope.rollback();
      else await scope.commit();
    } finally {
      client.release();
      connection.metadata.transaction = undefined;
      connection.metadata._txClient = undefined;
      connection.metadata._txScope = undefined;
    }

    // Runs only if COMMIT succeeded; errors are logged, never thrown.
    await scope.runAfterCommit();
  },
};
