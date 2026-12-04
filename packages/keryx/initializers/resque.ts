import type { Cluster, Redis as RedisClient } from "ioredis";
import {
  type ErrorPayload,
  type Job,
  type ParsedJob,
  Queue,
  Scheduler,
  Worker,
} from "node-resque";
import {
  Action,
  type ActionParams,
  api,
  CONNECTION_TYPE,
  Connection,
  config,
  logger,
  RUN_MODE,
} from "../api";
import { Initializer } from "../classes/Initializer";
import { LogFormat } from "../classes/Logger";
import { TypedError } from "../classes/TypedError";
import type { TaskInputs } from "./actionts";

const namespace = "resque";

/**
 * Per-job context passed to {@link BeforeJobHook} and {@link AfterJobHook}.
 * The same object instance is threaded from `beforeJob` to `afterJob`, so hooks can
 * stash span refs, timing data, or any other state in `metadata`.
 */
export interface JobContext {
  /** The queue this job was pulled from. Populated from the node-resque worker. */
  queue: string;
  /** Mutable scratch space shared between `beforeJob` and `afterJob`. */
  metadata: Record<string, unknown>;
}

/**
 * Unified outcome passed to {@link AfterJobHook}. Discriminate via the `success` field.
 * Covers both the worker `success` and `failure` paths in a single shape.
 */
export type JobOutcome =
  | { success: true; result: unknown; duration: number }
  | { success: false; error: unknown; duration: number };

/**
 * Runs inside the job wrapper immediately before the action executes (i.e. before
 * `connection.act()`). Receives the action name and decoded params, giving plugins
 * access to trace headers or other correlation data embedded in inputs. Hooks run
 * sequentially in registration order. Throwing fails the job.
 */
export type BeforeJobHook = (
  actionName: string,
  params: TaskInputs,
  ctx: JobContext,
) => Promise<void> | void;

/**
 * Runs inside the job wrapper after the action executes, in a `finally` block so it
 * fires for both success and failure. Receives the same `ctx` passed to `beforeJob`
 * plus a {@link JobOutcome} describing what happened. Hooks run sequentially in
 * registration order. Errors thrown by an `afterJob` hook do not mask an action
 * error but may surface instead of it if the action succeeded.
 */
export type AfterJobHook = (
  actionName: string,
  params: TaskInputs,
  ctx: JobContext,
  outcome: JobOutcome,
) => Promise<void> | void;

function logResqueEvent(
  level: "info" | "warn",
  textMessage: string,
  data: Record<string, any>,
) {
  if (config.logger.format === LogFormat.json) {
    logger[level](`resque ${data.event}`, data);
  } else {
    logger[level](textMessage);
  }
}

declare module "keryx" {
  export interface API {
    [namespace]: Awaited<ReturnType<Resque["initialize"]>>;
  }
}

let SERVER_JOB_COUNTER = 1;

/** How long (ms) to wait for a dedicated scheduler or worker Redis client to quit before disconnecting it. */
const DEDICATED_REDIS_QUIT_TIMEOUT = 5000;

/**
 * Initializer for the node-resque background job system. Manages the queue, scheduler,
 * and worker pool. All actions are automatically registered as resque jobs.
 * Exposes `api.resque.queue`, `api.resque.scheduler`, and `api.resque.workers`.
 */
export class Resque extends Initializer {
  constructor() {
    super(namespace);
    this.dependsOn = ["redis", "db", "actions", "process", "hooks"];
  }

  /**
   * Connection options for the resque Queue, Scheduler and Workers. With the in-memory
   * Redis, `pkg: "ioredis-mock"` tells node-resque to skip its `cjson`-based Lua script
   * (unsupported by ioredis-mock) and fall back to plain commands when workers pop jobs.
   *
   * @param dedicated - When `true`, use a new client duplicated from `api.redis.redis`
   *   instead of sharing it. The Scheduler and each Worker need one: the Scheduler's
   *   `cleanupTimestamp()` relies on `WATCH`, which is per connection and is cleared by any
   *   `EXEC` on that connection. On a shared client, a worker re-enqueuing a recurring job
   *   (`MULTI … EXEC`) into the timestamp being cleaned up cancels the `WATCH`, and the
   *   Scheduler deletes the job it just pushed. node-resque never closes a client it was
   *   handed, so the caller must close it with {@link closeDedicatedRedis}. With the
   *   in-memory Redis, which has no `WATCH`, `api.redis.redis` is always shared.
   */
  connectionOptions = (dedicated = false) => ({
    redis:
      dedicated && !api.redis.inMemory
        ? api.redis.redis.duplicate()
        : api.redis.redis,
    ...(api.redis.inMemory ? { pkg: "ioredis-mock" } : {}),
  });

  /**
   * Close a client created by `connectionOptions(true)` and wait for its socket to close.
   * Does nothing for the shared `api.redis.redis` or a client that is already closed.
   * If Redis is unreachable, `QUIT` can sit in the offline queue forever, so after
   * {@link DEDICATED_REDIS_QUIT_TIMEOUT} ms the client is disconnected instead.
   */
  closeDedicatedRedis = async (redis: RedisClient | Cluster | undefined) => {
    if (!redis || redis === api.redis.redis || redis.status === "end") return;
    // quit() resolves on Redis's reply, before the socket closes
    const ended = new Promise((resolve) => redis.once("end", resolve));
    let timer: Timer | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(
        () => resolve("timeout"),
        DEDICATED_REDIS_QUIT_TIMEOUT,
      );
    });
    try {
      const quit = redis.quit().then(() => ended);
      if ((await Promise.race([quit, timedOut])) === "timeout") {
        redis.disconnect();
      }
    } catch (e) {
      logger.error(`[resque] error closing redis connection: ${e}`);
      redis.disconnect();
    } finally {
      clearTimeout(timer);
    }
  };

  /** Create and connect the resque `Queue` instance (used for enqueuing jobs). */
  startQueue = async () => {
    api.resque.queue = new Queue(
      { connection: this.connectionOptions() },
      api.resque.jobs,
    );

    api.resque.queue.on("error", (error: Error) => {
      logger.error(`[resque:queue] ${error}`);
    });

    await api.resque.queue.connect();
  };

  /** Disconnect the resque `Queue`. */
  stopQueue = async () => {
    if (api.resque.queue) {
      return api.resque.queue.end();
    }
  };

  /** Create and start the resque `Scheduler` (leader election, delayed job promotion, stuck worker cleanup). */
  startScheduler = async () => {
    if (config.tasks.enabled === true) {
      api.resque.scheduler = new Scheduler({
        connection: this.connectionOptions(true),
        timeout: config.tasks.timeout,
        stuckWorkerTimeout: config.tasks.stuckWorkerTimeout,
        retryStuckJobs: config.tasks.retryStuckJobs,
      });

      api.resque.scheduler.on("error", (error: Error) => {
        logger.error(`[resque:scheduler] ${error}`);
      });

      await api.resque.scheduler.connect();

      api.resque.scheduler.on("start", () => {
        logger.info(`[resque:scheduler] started`);
      });
      api.resque.scheduler.on("end", () => {
        logger.info(`[resque:scheduler] ended`);
      });
      api.resque.scheduler.on("poll", () => {
        logger.debug(`[resque:scheduler] polling`);
      });
      api.resque.scheduler.on("leader", () => {
        logger.info(`[resque:scheduler] leader elected`);
      });
      api.resque.scheduler.on(
        "cleanStuckWorker",
        (workerName: string, errorPayload: ErrorPayload, delta: number) => {
          logger.warn(
            `[resque:scheduler] cleaning stuck worker: ${workerName}, ${errorPayload}, ${delta}`,
          );
        },
      );

      api.resque.scheduler.start();
      await api.actions.enqueueAllRecurrent();
    }
  };

  /** Stop the resque `Scheduler` and close its dedicated Redis connection. */
  stopScheduler = async () => {
    const scheduler = api.resque.scheduler;
    if (!scheduler) return;
    if (scheduler.connection?.connected) {
      await scheduler.end();
    }
    await this.closeDedicatedRedis(scheduler.options.connection?.redis);
  };

  /** Spin up `config.tasks.taskProcessors` worker instances and connect them to Redis. */
  startWorkers = async () => {
    let id = 0;

    while (id < config.tasks.taskProcessors) {
      const worker = new Worker(
        {
          connection: this.connectionOptions(true),
          queues: Array.isArray(config.tasks.queues)
            ? config.tasks.queues
            : await config.tasks.queues(),
          timeout: config.tasks.timeout,
          name: `worker:${id}`,
        },
        api.resque.jobs,
      );

      // normal worker emitters
      worker.on("start", () => {
        logger.info(`[resque:${worker.name}] started`);
      });
      worker.on("end", () => {
        logger.info(`[resque:${worker.name}] ended`);
      });
      worker.on("cleaning_worker", (workerName, pid) => {
        logger.debug(
          `[resque:${worker.name}] cleaning worker, ${workerName}, ${pid}`,
        );
      });
      worker.on("poll", (queue) => {
        logger.debug(`[resque:${worker.name}] polling, ${queue}`);
      });
      worker.on("job", (queue, job: ParsedJob) => {
        logger.debug(
          `[resque:${worker.name}] job acquired, ${queue}, ${job.class}, ${JSON.stringify(job.args[0])}`,
        );
      });
      worker.on("reEnqueue", (queue, job: ParsedJob, _plugin) => {
        logger.debug(
          `[resque:${worker.name}] job reEnqueue, ${queue}, ${job.class}, ${JSON.stringify(job.args[0])}`,
        );
      });
      worker.on("pause", () => {
        logger.debug(`[resque:${worker.name}] paused`);
      });

      worker.on("failure", (queue, job, failure, duration) => {
        logResqueEvent(
          "warn",
          `[resque:${worker.name}] job failed, ${queue}, ${job.class}, ${JSON.stringify(job?.args[0] ?? {})}: ${failure} (${duration}ms)`,
          {
            worker: worker.name,
            event: "failure",
            queue,
            jobClass: job?.class,
            args: job?.args[0] ?? {},
            error: String(failure),
            duration,
          },
        );
      });
      worker.on("error", (error, queue, job) => {
        logResqueEvent(
          "warn",
          `[resque:${worker.name}] job error, ${queue}, ${job?.class}, ${JSON.stringify(job?.args[0] ?? {})}: ${error}`,
          {
            worker: worker.name,
            event: "error",
            queue,
            jobClass: job?.class,
            args: job?.args[0] ?? {},
            error: String(error),
          },
        );
      });

      worker.on("success", (queue, job: ParsedJob, result, duration) => {
        logResqueEvent(
          "info",
          `[resque:${worker.name}] job success ${queue}, ${job.class}, ${JSON.stringify(job.args[0])} | ${JSON.stringify(result)} (${duration}ms)`,
          {
            worker: worker.name,
            event: "success",
            queue,
            jobClass: job.class,
            args: job.args[0],
            result,
            duration,
          },
        );
      });

      api.resque.workers.push(worker);
      id++;
    }

    for (const worker of api.resque.workers) {
      try {
        await worker.connect();
        await worker.start();
      } catch (error) {
        logger.fatal(`[resque:${worker.name}] ${error}`);
        throw error;
      }
    }
  };

  /** Gracefully stop all workers: signal them to stop polling, drain in-flight operations, then close their Redis connections. */
  stopWorkers = async () => {
    // Signal all workers to stop polling/pinging before closing connections.
    // worker.end() clears timers and closes the Redis connection, but if a
    // poll() or ping() callback already fired and has an in-flight Redis
    // command, it will reject with "Connection is closed." Setting running=false
    // first ensures no NEW operations start, then we drain any in-flight ones.
    for (const worker of api.resque.workers) {
      worker.running = false;
    }
    await Bun.sleep(250);

    while (true) {
      const worker = api.resque.workers.pop();
      if (!worker) break;
      await worker.end();
      await this.closeDedicatedRedis(worker.options.connection?.redis);
    }
    api.resque.workers = [];
  };

  /** Load all actions as tasks and wrap them for node-resque jobs */
  loadJobs = async () => {
    const jobs: Record<string, Job<any>> = {};

    for (const action of api.actions.actions) {
      const job = this.wrapActionAsJob(action);
      jobs[action.name] = job;
    }

    return jobs;
  };

  /**
   * Wrap an action as a node-resque job. Creates a fresh `Connection` of type `"task"`
   * with an empty in-memory session stub (tasks are fresh starts — no Redis read/write
   * for session), converts inputs to a plain object, and runs the action via
   * `connection.act()`. Handles fan-out result/error collection and recurring task
   * re-enqueue.
   */
  wrapActionAsJob = (
    action: Action,
  ): Job<Awaited<ReturnType<(typeof action)["run"]>>> => {
    const job: Job<ReturnType<Action["run"]>> = {
      plugins: [],
      pluginOptions: {},

      perform: async function (params: ActionParams<typeof action>) {
        const plainParams: Record<string, unknown> =
          typeof params === "object" && params !== null
            ? Object.fromEntries(
                typeof params.entries === "function"
                  ? params.entries()
                  : Object.entries(params),
              )
            : {};

        const propagatedCorrelationId = plainParams._correlationId as
          | string
          | undefined;

        const connection = new Connection(
          CONNECTION_TYPE.TASK,
          `job:${api.process.name}:${SERVER_JOB_COUNTER++}`,
        );
        if (propagatedCorrelationId) {
          connection.correlationId = propagatedCorrelationId;
        }
        // Synthesize an empty session in-memory — tasks are fresh starts; needed data
        // must come through action params, not session state.
        connection.session = {
          id: `task:${connection.id}`,
          cookieName: config.session.cookieName,
          createdAt: Date.now(),
          data: {},
        };
        connection.sessionLoaded = true;

        const fanOutId = plainParams._fanOutId as string | undefined;

        // node-resque invokes `perform` via `.apply(worker, args)`, so `this`
        // is the Worker and `Worker.queue` is the queue the current job was
        // pulled from. TypeScript infers `this` as the Job here because
        // `perform` lives inside the Job literal, so cast through `unknown` to
        // read the runtime binding. Exposed on JobContext so hooks (e.g.
        // observability) can label per-job metrics.
        const runtimeThis = this as unknown as { queue?: unknown };
        const currentQueue =
          typeof runtimeThis?.queue === "string" ? runtimeThis.queue : "";
        const jobCtx: JobContext = { queue: currentQueue, metadata: {} };
        const jobStartTime = Date.now();

        let response: Awaited<ReturnType<(typeof action)["run"]>>;
        let error: TypedError | undefined;
        let outcome: JobOutcome | undefined;
        try {
          for (const hook of api.hooks.resque.beforeJobHooks) {
            await hook(action.name, plainParams, jobCtx);
          }
          const payload = await connection.act(action.name, plainParams);
          response = payload.response;
          error = payload.error;

          if (error) throw error;
          outcome = {
            success: true,
            result: response,
            duration: Date.now() - jobStartTime,
          };
        } catch (e) {
          outcome = {
            success: false,
            error: e,
            duration: Date.now() - jobStartTime,
          };
          // Collect fan-out error before re-throwing
          if (fanOutId) {
            const metaKey = `fanout:${fanOutId}`;
            const errorsKey = `fanout:${fanOutId}:errors`;
            const errorMessage = e instanceof Error ? e.message : String(e);
            await api.redis.redis.rpush(
              errorsKey,
              JSON.stringify({ params, error: errorMessage }),
            );
            await api.redis.redis.hincrby(metaKey, "failed", 1);
            // Refresh TTL on all fan-out keys
            const ttl = await api.redis.redis.ttl(metaKey);
            if (ttl > 0) {
              await api.redis.redis.expire(metaKey, ttl);
              await api.redis.redis.expire(`fanout:${fanOutId}:results`, ttl);
              await api.redis.redis.expire(errorsKey, ttl);
            }
          }
          throw e;
        } finally {
          if (outcome) {
            for (const hook of api.hooks.resque.afterJobHooks) {
              await hook(action.name, plainParams, jobCtx, outcome);
            }
          }
          if (
            action.task &&
            action.task.frequency &&
            action.task.frequency > 0
          ) {
            await api.actions.enqueueRecurrent(action);
          }
        }

        // Collect fan-out result on success
        if (fanOutId) {
          const metaKey = `fanout:${fanOutId}`;
          const resultsKey = `fanout:${fanOutId}:results`;
          await api.redis.redis.rpush(
            resultsKey,
            JSON.stringify({ params, result: response }),
          );
          await api.redis.redis.hincrby(metaKey, "completed", 1);
          // Refresh TTL on all fan-out keys
          const ttl = await api.redis.redis.ttl(metaKey);
          if (ttl > 0) {
            await api.redis.redis.expire(metaKey, ttl);
            await api.redis.redis.expire(resultsKey, ttl);
            await api.redis.redis.expire(`fanout:${fanOutId}:errors`, ttl);
          }
        }

        return response;
      },
    };

    if (action.task && action.task.frequency && action.task.frequency > 0) {
      // Order matters: node-resque stops at the first plugin that refuses a job, so a plugin that
      // takes a lock must not be followed by one that can refuse (its lock would be left behind).
      // - beforeEnqueue: DelayQueueLock refuses before QueueLock sets its key.
      // - beforePerform: QueueLock clears its key before JobLock can refuse.
      job.plugins!.push("DelayQueueLock");
      job.plugins!.push("QueueLock");
      job.plugins!.push("JobLock");
      // - renewLock + a short lockTimeout: a running job keeps extending its lock, so a lock left
      //   by a worker that died mid-run expires within `recurringLockTimeout`, not an hour.
      // - reEnqueue: if another run still holds the lock (or a dead worker left it behind), try
      //   again one interval later instead of dropping the job, which would end the chain.
      job.pluginOptions!.JobLock = {
        lockTimeout: Math.max(
          1,
          Math.ceil(config.tasks.recurringLockTimeout / 1000),
        ),
        renewLock: true,
        reEnqueue: true,
        enqueueTimeout: action.task.frequency,
      };
    }

    return job;
  };

  async initialize() {
    const resqueContainer = {
      jobs: await this.loadJobs(),
      workers: [] as Worker[],
      startQueue: this.startQueue,
      stopQueue: this.stopQueue,
      startScheduler: this.startScheduler,
      stopScheduler: this.stopScheduler,
      startWorkers: this.startWorkers,
      stopWorkers: this.stopWorkers,
      wrapActionAsJob: this.wrapActionAsJob,
    } as {
      queue: Queue;
      scheduler: Scheduler;
      workers: Worker[];
      jobs: Awaited<ReturnType<Resque["loadJobs"]>>;
      startQueue: () => Promise<void>;
      stopQueue: () => Promise<void>;
      startScheduler: () => Promise<void>;
      stopScheduler: () => Promise<void>;
      startWorkers: () => Promise<void>;
      stopWorkers: () => Promise<void>;
      wrapActionAsJob: (action: Action) => Job<any>;
    };

    return resqueContainer;
  }

  async start() {
    await this.startQueue();

    if (api.runMode === RUN_MODE.SERVER) {
      await this.startScheduler();
      await this.startWorkers();
    }
  }

  async stop() {
    if (api.runMode === RUN_MODE.SERVER) {
      await this.stopWorkers();
      await this.stopScheduler();
    }

    await this.stopQueue();
  }
}
