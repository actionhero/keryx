import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { Redis as RedisClient } from "ioredis";
import { z } from "zod";
import { Action, api, Connection, config, logger } from "../../api";
import { DEFAULT_QUEUE } from "../../classes/Action";
import type { Resque } from "../../initializers/resque";
import { HOOK_TIMEOUT, waitFor } from "./../setup";

beforeAll(async () => {
  await api.initialize();
  const redisInitializer = api.initializers.find((i) => i.name === "redis");
  // @ts-ignore
  await redisInitializer.start();

  const dbInitializer = api.initializers.find((i) => i.name === "db");
  // @ts-ignore
  await dbInitializer.start();

  await api.resque.startQueue();
}, HOOK_TIMEOUT);

afterAll(async () => {
  await api.stop();
}, HOOK_TIMEOUT);

let ran: string | null = null;

const testActionInputs = z.object({
  val: z.string().default("I ran"),
});

class TestAction implements Action {
  name = "test_action";
  inputs = testActionInputs;
  run = async (params: z.infer<typeof testActionInputs>): Promise<void> => {
    ran = params.val;
  };
}

afterEach(() => {
  // Remove any test_action instances to avoid polluting other test suites
  api.actions.actions = api.actions.actions.filter(
    (a) => a.name !== "test_action",
  );
  delete api.resque.jobs["test_action"];
});

beforeEach(async () => {
  await api.redis.redis.flushdb();
  ran = null;
  // Remove any previous test_action before adding a fresh one
  api.actions.actions = api.actions.actions.filter(
    (a) => a.name !== "test_action",
  );
  const instance = new TestAction();
  api.actions.actions.push(instance);
  api.resque.jobs[instance.name] = api.resque.wrapActionAsJob(instance);
});

afterEach(() => {
  // Remove test actions so they don't leak into subsequent test files
  api.actions.actions = api.actions.actions.filter(
    (a) => a.name !== "test_action" && a.name !== "recurring_test_action",
  );
  delete api.resque.jobs.test_action;
  delete api.resque.jobs.recurring_test_action;
});

test("actions can be enqueued", async () => {
  const enqueued = await api.actions.enqueue("test_action");
  expect(enqueued).toBe(true);
  const jobs = await api.actions.queued();
  expect(jobs.length).toBe(1);
  expect(jobs[0].class).toBe("test_action");
});

test("actions with the different args will only be enqueued", async () => {
  const enqueued_A = await api.actions.enqueue("test_action", { val: "I ran" });
  const enqueued_B = await api.actions.enqueue("test_action", {
    val: "other args",
  });
  const jobs = await api.actions.queued();
  expect(enqueued_A).toBe(true);
  expect(enqueued_B).toBe(true);
  expect(jobs.length).toBe(2);
  expect(jobs.map((j) => j.args[0].val)).toEqual(["I ran", "other args"]);
});

test("actions can be enqueued later", async () => {
  const enqueued = await api.actions.enqueueIn(5000, "test_action", {
    val: "test",
  });
  expect(enqueued).toBe(true);
  const jobs = await api.actions.queued();
  expect(jobs.length).toBe(0);
  const delayed = await api.actions.scheduledAt(DEFAULT_QUEUE, "test_action", {
    val: "test",
  });
  expect(delayed.length).toBe(1);
  expect(delayed[0]).toBeGreaterThan(Date.now() / 1000);
});

test("enqueueRecurrent re-enqueues on the action's own task.queue", async () => {
  class QueuedRecurringAction implements Action {
    name = "recurring_test_action";
    task = { frequency: 30_000, queue: "orchestrator" };
    run = async () => {};
  }
  const instance = new QueuedRecurringAction();
  api.actions.actions.push(instance);

  await api.actions.enqueueRecurrent(instance);

  const delayed = Object.values(await api.resque.queue.allDelayed())
    .flat()
    .filter((j) => j.class === "recurring_test_action");
  expect(delayed.length).toBe(1);
  expect(delayed[0].queue).toBe("orchestrator");

  // Re-enqueueing clears the existing delayed job on the same queue rather than duplicating it.
  // Wait past the second boundary: node-resque already skips a duplicate in the same second.
  await Bun.sleep(1100);
  await api.actions.enqueueRecurrent(instance);
  const delayedAgain = Object.values(await api.resque.queue.allDelayed())
    .flat()
    .filter((j) => j.class === "recurring_test_action");
  expect(delayedAgain.length).toBe(1);
  expect(delayedAgain[0].queue).toBe("orchestrator");
});

describe("recurring task locks (issue #554)", () => {
  class RecurringAction implements Action {
    name = "recurring_test_action";
    description = "recurring";
    task = { frequency: 30_000, queue: DEFAULT_QUEUE };
    run = async () => {};
  }

  beforeEach(() => {
    const instance = new RecurringAction();
    api.actions.actions.push(instance);
    api.resque.jobs[instance.name] = api.resque.wrapActionAsJob(instance);
  });

  const lockKeys = async () => Object.keys(await api.actions.locks());

  test("recurring jobs put the plugins that can refuse before the ones that take locks", () => {
    const job = api.resque.jobs.recurring_test_action;
    expect(job.plugins).toEqual(["DelayQueueLock", "QueueLock", "JobLock"]);
    expect(job.pluginOptions?.JobLock).toEqual({
      lockTimeout: 30,
      renewLock: true,
      reEnqueue: true,
      enqueueTimeout: 30_000,
    });
  });

  test("enqueuing while the next run is delayed leaves no lock behind", async () => {
    const action = api.actions.actions.find(
      (a) => a.name === "recurring_test_action",
    )!;
    await api.actions.enqueueRecurrent(action);

    // what enqueueAllRecurrent() does at boot, e.g. after a restart
    const enqueued = await api.actions.enqueue("recurring_test_action", {});
    expect(enqueued).toBe(false);
    expect(await lockKeys()).toEqual([]);
  });

  test("stopRecurrentAction removes queued and delayed runs", async () => {
    await api.actions.enqueue("recurring_test_action", {});
    await api.actions.enqueueIn(60_000, "recurring_test_action", {});
    expect(await lockKeys()).toHaveLength(1);

    const removed = await api.actions.stopRecurrentAction(
      "recurring_test_action",
    );
    expect(removed).toBe(2);
    expect(await api.actions.queued()).toHaveLength(0);
    expect(
      await api.actions.scheduledAt(DEFAULT_QUEUE, "recurring_test_action", {}),
    ).toHaveLength(0);

    // the next boot can enqueue it again right away
    expect(await lockKeys()).toEqual([]);
    expect(await api.actions.enqueue("recurring_test_action", {})).toBe(true);
  });
});

describe("boot order", () => {
  test("resque depends on db so tasks never start before migrations run", () => {
    const resque = api.initializers.find((i) => i.name === "resque");
    expect(resque?.dependsOn).toContain("db");

    const names = api.initializers.map((i) => i.name);
    expect(names.indexOf("db")).toBeLessThan(names.indexOf("resque"));
  });
});

describe("with workers and scheduler", () => {
  afterEach(async () => {
    await api.resque.stopWorkers();
    await api.resque.stopScheduler();
  });

  test("actions will be worked by workers", async () => {
    await api.actions.enqueue("test_action", { val: "I ran" });
    await api.resque.startWorkers();
    expect(ran).toBeNull();
    await waitFor(() => ran !== null);
    expect(ran).toBe("I ran");
  });

  test("delayed actions will be worked by workers", async () => {
    await api.actions.enqueueIn(1, "test_action", { val: "I ran" });
    await api.resque.startWorkers();
    await api.resque.startScheduler();
    expect(ran).toBeNull();
    await waitFor(() => ran !== null);
    expect(ran).toBe("I ran");
  });

  test("recurring actions will be enqueued and worked", async () => {
    const runs: number[] = [];

    class RecurringTestAction implements Action {
      name = "recurring_test_action";
      task = { frequency: 100, queue: DEFAULT_QUEUE };
      run = async () => {
        runs.push(Date.now());
      };
    }
    const instance = new RecurringTestAction();
    api.resque.jobs[instance.name] = api.resque.wrapActionAsJob(instance);
    api.actions.actions.push(instance);

    await api.resque.startWorkers();
    await api.resque.startScheduler();
    await waitFor(() => runs.length > 1);
    expect(runs.length).toBeGreaterThan(1);
  });

  test("a recurring task survives a lock left behind by a dead worker", async () => {
    const runs: number[] = [];

    class RecurringTestAction implements Action {
      name = "recurring_test_action";
      task = { frequency: 300, queue: DEFAULT_QUEUE };
      run = async () => {
        runs.push(Date.now());
      };
    }
    const instance = new RecurringTestAction();
    api.resque.jobs[instance.name] = api.resque.wrapActionAsJob(instance);
    api.actions.actions.push(instance);

    // A worker that died mid-run never released its JobLock
    const jobLockKey = api.resque.queue.connection.key(
      "workerslock",
      instance.name,
      DEFAULT_QUEUE,
      JSON.stringify([{}]),
    );
    await api.redis.redis.set(jobLockKey, "dead-worker", "EX", 3600);

    await api.resque.startWorkers();
    await api.resque.startScheduler();

    // The lock refuses every run, but each refusal schedules the next attempt
    await Bun.sleep(1000);
    expect(runs).toHaveLength(0);
    const scheduled = await api.actions.scheduledAt(
      DEFAULT_QUEUE,
      instance.name,
      {},
    );
    const queued = await api.actions.queued();
    expect(scheduled.length + queued.length).toBeGreaterThan(0);
    expect(Object.keys(await api.actions.locks())).toEqual([
      "workerslock:recurring_test_action:default:[{}]",
    ]);

    // Once the lock is gone (it expired), the task runs again without a restart
    await api.redis.redis.del(jobLockKey);
    await waitFor(() => runs.length > 0);
    expect(runs.length).toBeGreaterThan(0);
  });

  test("a recurring run longer than recurringLockTimeout keeps its lock", async () => {
    const originalLockTimeout = config.tasks.recurringLockTimeout;
    config.tasks.recurringLockTimeout = 1000;
    const lockSeenDuringRun: string[] = [];

    class LongRecurringAction implements Action {
      name = "recurring_test_action";
      task = { frequency: 60_000, queue: DEFAULT_QUEUE };
      run = async () => {
        await Bun.sleep(2500);
        lockSeenDuringRun.push(...Object.keys(await api.actions.locks()));
      };
    }

    try {
      const instance = new LongRecurringAction();
      api.resque.jobs[instance.name] = api.resque.wrapActionAsJob(instance);
      api.actions.actions.push(instance);

      await api.resque.startWorkers();
      await api.resque.startScheduler();
      await waitFor(() => lockSeenDuringRun.length > 0, { timeout: 10_000 });

      // Without renewal, the 1s lock would have expired before the run checked
      expect(lockSeenDuringRun).toContain(
        "workerslock:recurring_test_action:default:[{}]",
      );
    } finally {
      config.tasks.recurringLockTimeout = originalLockTimeout;
    }
  }, 20_000);

  test("task actions receive a task-typed connection with an empty session (fresh start)", async () => {
    let sessionData: Record<string, any> | undefined;
    let connectionType: string | undefined;

    class BareAction implements Action {
      name = "bare_action";
      inputs = z.object({});
      run = async (
        _params: Record<string, unknown>,
        connection: Connection,
      ): Promise<void> => {
        sessionData = connection.session?.data;
        connectionType = connection.type;
      };
    }
    const instance = new BareAction();
    api.actions.actions.push(instance);
    api.resque.jobs[instance.name] = api.resque.wrapActionAsJob(instance);

    await api.actions.enqueue("bare_action");
    await api.resque.startWorkers();
    await waitFor(() => sessionData !== undefined);

    expect(sessionData).toEqual({});
    expect(connectionType).toBe("task");

    api.actions.actions = api.actions.actions.filter(
      (a) => a.name !== "bare_action",
    );
    delete api.resque.jobs.bare_action;
  });

  test("beforeJob and afterJob hooks fire on success with shared ctx", async () => {
    const before: string[] = [];
    const after: Array<{ outcome: string; marker: unknown }> = [];
    const before_ = (name: string, _p: any, ctx: any) => {
      before.push(name);
      ctx.metadata.marker = "from-before";
    };
    const after_ = (_n: string, _p: any, ctx: any, outcome: any) => {
      after.push({
        outcome: outcome.success ? "success" : "failure",
        marker: ctx.metadata.marker,
      });
    };
    api.hooks.resque.beforeJob(before_);
    api.hooks.resque.afterJob(after_);

    try {
      await api.actions.enqueue("test_action", { val: "hooked" });
      await api.resque.startWorkers();
      await waitFor(() => after.length > 0);
      expect(before).toEqual(["test_action"]);
      expect(after).toEqual([{ outcome: "success", marker: "from-before" }]);
    } finally {
      const hooksInitializer = api.initializers.find((i) => i.name === "hooks");
      (hooksInitializer as any).resqueBeforeJob.length = 0;
      (hooksInitializer as any).resqueAfterJob.length = 0;
    }
  });

  test("afterJob receives failure outcome when action throws", async () => {
    const outcomes: Array<{ success: boolean; errorMessage?: string }> = [];
    api.hooks.resque.afterJob((_n, _p, _ctx, outcome) => {
      outcomes.push({
        success: outcome.success,
        errorMessage: outcome.success
          ? undefined
          : (outcome.error as Error)?.message,
      });
    });

    class ExplodingAction implements Action {
      name = "exploding_action";
      inputs = z.object({});
      run = async (): Promise<void> => {
        throw new Error("kaboom");
      };
    }
    const instance = new ExplodingAction();
    api.actions.actions.push(instance);
    api.resque.jobs[instance.name] = api.resque.wrapActionAsJob(instance);

    try {
      await api.actions.enqueue("exploding_action");
      await api.resque.startWorkers();
      await waitFor(() => outcomes.length > 0);
      expect(outcomes[0].success).toBe(false);
      expect(outcomes[0].errorMessage).toContain("kaboom");
    } finally {
      const hooksInitializer2 = api.initializers.find(
        (i) => i.name === "hooks",
      );
      (hooksInitializer2 as any).resqueAfterJob.length = 0;
      api.actions.actions = api.actions.actions.filter(
        (a) => a.name !== "exploding_action",
      );
      delete api.resque.jobs.exploding_action;
    }
  });
});

describe("dedicated redis connections", () => {
  afterEach(async () => {
    await api.resque.stopWorkers();
    await api.resque.stopScheduler();
  });

  test("the scheduler and each worker get their own redis connection, closed on stop", async () => {
    const originalTaskProcessors = config.tasks.taskProcessors;
    config.tasks.taskProcessors = 2;
    try {
      await api.resque.startScheduler();
      await api.resque.startWorkers();

      const schedulerRedis = api.resque.scheduler.connection.redis;
      const workerRedis = api.resque.workers.map((w) => w.connection.redis);
      const all = [api.redis.redis, schedulerRedis, ...workerRedis];
      expect(new Set(all).size).toBe(all.length);
      expect(api.resque.queue.connection.redis).toBe(api.redis.redis);

      await api.resque.stopWorkers();
      await api.resque.stopScheduler();

      for (const redis of [schedulerRedis, ...workerRedis]) {
        expect(redis.status).toBe("end");
      }
      expect(api.redis.redis.status).toBe("ready");
    } finally {
      config.tasks.taskProcessors = originalTaskProcessors;
    }
  });

  test("closing a dedicated connection to an unreachable redis returns and stops reconnecting", async () => {
    const resque = api.initializers.find((i) => i.name === "resque") as Resque;
    const unreachable = new RedisClient("redis://127.0.0.1:1", {
      retryStrategy: () => 50,
    });
    unreachable.on("error", () => {});
    let reconnects = 0;
    unreachable.on("reconnecting", () => reconnects++);
    // a command stuck in the offline queue makes QUIT wait behind it
    const stuck = unreachable.get("never").catch(() => "rejected");

    const startedAt = Date.now();
    await resque.closeDedicatedRedis(unreachable);
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(await stuck).toBe("rejected");

    // ioredis never emits "end" for a client disconnected between retries, but it stops retrying
    const reconnectsAtClose = reconnects;
    await Bun.sleep(300);
    expect(reconnects).toBe(reconnectsAtClose);
  }, 15_000);

  test("a job enqueued while the scheduler cleans up its timestamp survives", async () => {
    // Scheduler.cleanupTimestamp(T) WATCHes delayed:T, finds it empty, then
    // DELetes it in a MULTI. A JobLock re-enqueue landing in T between those
    // steps must abort that MULTI. On a shared connection, the enqueue's own
    // EXEC cleared the WATCH, the DEL went through, and the job was lost.
    await api.resque.startScheduler();
    const scheduler = api.resque.scheduler;
    const redis = scheduler.connection.redis;
    const timestamp = Math.round(Date.now() / 1000) + 3600; // never due, so polling leaves it alone
    const args = [{ val: "raced" }];

    const originalLlen = redis.llen;
    redis.llen = (async (key: string) => {
      const length = await originalLlen.call(redis, key);
      // what a worker's JobLock reEnqueue() does, via the app's queue
      await api.resque.queue.enqueueAt(
        timestamp * 1000,
        DEFAULT_QUEUE,
        "test_action",
        args,
      );
      return length;
    }) as typeof redis.llen;

    try {
      // @ts-expect-error -- cleanupTimestamp is private; call it directly to drive the race
      await scheduler.cleanupTimestamp(timestamp);
    } finally {
      // @ts-expect-error -- drop the instance override to restore the prototype's llen
      delete redis.llen;
    }

    const { tasks } = await api.resque.queue.delayedAt(timestamp * 1000);
    expect(tasks.map((t) => t.args)).toEqual([args]);
    expect(
      await api.redis.redis.zscore(
        api.resque.queue.connection.key("delayed_queue_schedule"),
        String(timestamp),
      ),
    ).toBe(String(timestamp));
  });
});

describe("onEnqueue hook", () => {
  afterEach(() => {
    const hooksInitializer = api.initializers.find((i) => i.name === "hooks");
    (hooksInitializer as any).actionsOnEnqueue.length = 0;
  });

  test("fires for enqueue with actionName, inputs, and queue", async () => {
    const calls: Array<{
      actionName: string;
      inputs: any;
      queue: string;
    }> = [];
    api.hooks.actions.onEnqueue((actionName, inputs, queue) => {
      calls.push({ actionName, inputs, queue });
    });

    await api.actions.enqueue("test_action", { val: "payload" });
    expect(calls).toEqual([
      {
        actionName: "test_action",
        inputs: { val: "payload" },
        queue: DEFAULT_QUEUE,
      },
    ]);
  });

  test("returning new inputs replaces the enqueued payload", async () => {
    api.hooks.actions.onEnqueue((_name, inputs) => ({
      ...inputs,
      injected: "yes",
    }));

    await api.actions.enqueue("test_action", { val: "orig" });
    const jobs = await api.actions.queued();
    expect(jobs[0].args[0]).toEqual({ val: "orig", injected: "yes" });
  });

  test("fires for enqueueIn", async () => {
    let fired = false;
    api.hooks.actions.onEnqueue(() => {
      fired = true;
    });
    await api.actions.enqueueIn(5000, "test_action", { val: "delayed" });
    expect(fired).toBe(true);
  });

  test("fires for enqueueAt", async () => {
    let fired = false;
    api.hooks.actions.onEnqueue(() => {
      fired = true;
    });
    await api.actions.enqueueAt(
      Date.now() + 5000,
      "test_action",
      { val: "at" },
      DEFAULT_QUEUE,
      true,
    );
    expect(fired).toBe(true);
  });

  test("multiple hooks run in order and thread inputs through", async () => {
    api.hooks.actions.onEnqueue((_n, inputs) => ({ ...inputs, a: 1 }));
    api.hooks.actions.onEnqueue((_n, inputs) => ({ ...inputs, b: 2 }));
    await api.actions.enqueue("test_action", { val: "chain" });
    const jobs = await api.actions.queued();
    expect(jobs[0].args[0]).toEqual({ val: "chain", a: 1, b: 2 });
  });
});

describe("cleaning_worker event handler (issue #464)", () => {
  afterEach(async () => {
    await api.resque.stopWorkers();
  });

  test("logs worker name and pid from the cleaning_worker event", async () => {
    const logged: string[] = [];
    const originalDebug = logger.debug;
    logger.debug = ((msg: string) => logged.push(msg)) as typeof logger.debug;

    try {
      await api.resque.startWorkers();
      const worker = api.resque.workers[0];
      worker.emit("cleaning_worker", worker, "12345");

      const match = logged.find((m) => m.includes("cleaning worker"));
      expect(match).toBeDefined();
      expect(match).toContain("cleaning worker");
      expect(match).toContain("12345");
    } finally {
      logger.debug = originalDebug;
    }
  });
});

describe("Redis disconnect during enqueue (issue #385)", () => {
  // Each test disconnects the primary client to simulate a Redis outage during
  // enqueue. We MUST reconnect before the test ends — the shared `beforeEach`
  // flushdb call on the primary client would otherwise fail for the next test.
  afterEach(async () => {
    if (api.redis.redis.status !== "ready") {
      try {
        await api.redis.redis.connect();
      } catch {
        // already connecting or connected — fall through to waitFor
      }
      await waitFor(() => api.redis.redis.status === "ready");
    }
  });

  test("rejects and leaves no phantom task when Redis is unreachable", async () => {
    api.redis.redis.disconnect(false);
    await waitFor(() => api.redis.redis.status === "end");

    await expect(
      api.actions.enqueue("test_action", { val: "x" }),
    ).rejects.toThrow(/Connection is closed/);

    // Reconnect so we can inspect queue state for a phantom task.
    await api.redis.redis.connect();
    await waitFor(() => api.redis.redis.status === "ready");

    const jobs = await api.actions.queued();
    expect(jobs.filter((j) => j.class === "test_action")).toHaveLength(0);

    const delayed = await api.actions.allDelayed();
    expect(delayed).toEqual({});
  });

  test("subsequent enqueue succeeds after the primary client reconnects", async () => {
    api.redis.redis.disconnect(false);
    await waitFor(() => api.redis.redis.status === "end");

    await api.redis.redis.connect();
    await waitFor(() => api.redis.redis.status === "ready");

    const ok = await api.actions.enqueue("test_action", {
      val: "after-reconnect",
    });
    expect(ok).toBe(true);

    const jobs = await api.actions.queued();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].class).toBe("test_action");
    expect(jobs[0].args[0].val).toBe("after-reconnect");
  });

  test("retry after a failed enqueue does not double-enqueue", async () => {
    api.redis.redis.disconnect(false);
    await waitFor(() => api.redis.redis.status === "end");

    await expect(
      api.actions.enqueue("test_action", { val: "retry" }),
    ).rejects.toThrow(/Connection is closed/);

    await api.redis.redis.connect();
    await waitFor(() => api.redis.redis.status === "ready");

    const ok = await api.actions.enqueue("test_action", { val: "retry" });
    expect(ok).toBe(true);

    const jobs = await api.actions.queued();
    expect(jobs.filter((j) => j.class === "test_action")).toHaveLength(1);
  });
});
