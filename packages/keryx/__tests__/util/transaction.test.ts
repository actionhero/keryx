import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { sql } from "drizzle-orm";
import { api, logger } from "../../api";
import { TypedError } from "../../classes/TypedError";
import {
  afterCommit,
  isTransaction,
  type Transaction,
  withTransaction,
} from "../../util/transaction";
import { HOOK_TIMEOUT } from "../setup";

const TABLE = "_keryx_tx_after_commit_test";

beforeAll(async () => {
  await api.start();
  await api.db.db.execute(
    sql.raw(
      `CREATE TABLE IF NOT EXISTS ${TABLE} (id serial primary key, val text not null)`,
    ),
  );
}, HOOK_TIMEOUT);

afterEach(async () => {
  await api.db.db.execute(sql.raw(`TRUNCATE TABLE ${TABLE} RESTART IDENTITY`));
});

afterAll(async () => {
  await api.db.db.execute(sql.raw(`DROP TABLE IF EXISTS ${TABLE}`));
  await api.stop();
}, HOOK_TIMEOUT);

/** Count rows through the pool, i.e. from outside any open transaction. */
async function committedRows(): Promise<string[]> {
  const result = await api.db.db.execute(
    sql.raw(`SELECT val FROM ${TABLE} ORDER BY id`),
  );
  return (result.rows as Array<{ val: string }>).map((r) => r.val);
}

async function insert(db: Transaction, val: string) {
  await db.execute(sql`INSERT INTO ${sql.raw(TABLE)} (val) VALUES (${val})`);
}

describe("withTransaction afterCommit", () => {
  test("runs callbacks in order after COMMIT, with the row visible", async () => {
    const calls: Array<{ name: string; seen: string[] }> = [];

    const result = await withTransaction(async (tx) => {
      await insert(tx, "a");
      tx.afterCommit(async () => {
        calls.push({ name: "first", seen: await committedRows() });
      });
      tx.afterCommit(() => {
        calls.push({ name: "second", seen: [] });
      });
      // Nothing has run yet, and the row isn't visible outside the transaction.
      expect(calls).toEqual([]);
      expect(await committedRows()).toEqual([]);
      return "done";
    });

    expect(result).toBe("done");
    expect(calls.map((c) => c.name)).toEqual(["first", "second"]);
    expect(calls[0].seen).toEqual(["a"]);
  });

  test("awaits async callbacks before resolving", async () => {
    let finished = false;
    await withTransaction(async (tx) => {
      tx.afterCommit(async () => {
        await Bun.sleep(20);
        finished = true;
      });
    });
    expect(finished).toBe(true);
  });

  test("discards callbacks when the transaction rolls back", async () => {
    let ran = false;
    await expect(
      withTransaction(async (tx) => {
        await insert(tx, "rolled-back");
        tx.afterCommit(() => {
          ran = true;
        });
        throw new Error("boom");
      }),
    ).rejects.toBeInstanceOf(TypedError);

    expect(ran).toBe(false);
    expect(await committedRows()).toEqual([]);
  });

  test("a failing callback is logged, doesn't undo the commit, and later callbacks still run", async () => {
    const errorSpy = spyOn(logger, "error").mockImplementation(() => {});
    let laterRan = false;
    try {
      const result = await withTransaction(async (tx) => {
        await insert(tx, "kept");
        tx.afterCommit(() => {
          throw new Error("enqueue failed");
        });
        tx.afterCommit(() => {
          laterRan = true;
        });
        return 42;
      });

      expect(result).toBe(42);
      expect(laterRan).toBe(true);
      expect(await committedRows()).toEqual(["kept"]);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(String(errorSpy.mock.calls[0][0])).toContain("enqueue failed");
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("afterCommit on a finished transaction throws", async () => {
    let captured: Transaction | undefined;
    await withTransaction(async (tx) => {
      captured = tx;
    });
    expect(() => captured?.afterCommit(() => {})).toThrow(/already committed/);

    await withTransaction(async (tx) => {
      captured = tx;
      throw new Error("rollback");
    }).catch(() => {});
    expect(() => captured?.afterCommit(() => {})).toThrow(
      /already rolled back/,
    );
  });

  test("releases the pool client before running callbacks", async () => {
    let idleDuringCallback = -1;
    const idleBefore = api.db.pool.idleCount;
    await withTransaction(async (tx) => {
      tx.afterCommit(() => {
        idleDuringCallback = api.db.pool.idleCount;
      });
    });
    expect(idleDuringCallback).toBeGreaterThanOrEqual(Math.max(1, idleBefore));
  });
});

describe("afterCommit() helper", () => {
  test("isTransaction distinguishes api.db.db from a transaction", async () => {
    expect(isTransaction(api.db.db)).toBe(false);
    await withTransaction(async (tx) => {
      expect(isTransaction(tx)).toBe(true);
    });
  });

  test("runs immediately when given api.db.db", async () => {
    let ran = false;
    await afterCommit(api.db.db, async () => {
      await Bun.sleep(5);
      ran = true;
    });
    expect(ran).toBe(true);
  });

  test("propagates errors when given api.db.db", async () => {
    await expect(
      afterCommit(api.db.db, () => {
        throw new Error("direct failure");
      }),
    ).rejects.toThrow("direct failure");
  });

  test("defers until commit when given a transaction", async () => {
    let ran = false;
    await withTransaction(async (tx) => {
      await insert(tx, "deferred");
      await afterCommit(tx, () => {
        ran = true;
      });
      expect(ran).toBe(false);
    });
    expect(ran).toBe(true);
  });
});
