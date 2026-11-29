import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { api } from "../../api";
import { ErrorType, TypedError } from "../../classes/TypedError";
import { config } from "../../config";
import { WebServer } from "../../servers/web";
import { HOOK_TIMEOUT } from "./../setup";

/**
 * When the web server can't bind its port, startup must fail loudly instead of
 * logging "Starting complete" with no listener. Runs without Postgres or a Redis
 * server so it works in any environment.
 */

const original = {
  redis: config.redis.connectionString,
  database: config.database.connectionString,
  port: config.server.web.port,
  host: config.server.web.host,
};

let blocker: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  config.redis.connectionString = "memory://";
  config.database.connectionString = "";

  // Pin an explicit IPv4 address. "localhost" can resolve to both 127.0.0.1 and
  // ::1 (as on GitHub runners), letting the web server bind the other address
  // family on the same port instead of hitting EADDRINUSE.
  config.server.web.host = "127.0.0.1";

  // Hold a port so the web server can't bind it.
  blocker = Bun.serve({
    port: 0,
    hostname: config.server.web.host,
    fetch: () => new Response("occupied"),
  });
  config.server.web.port = blocker.port!;
});

afterEach(async () => {
  try {
    await api.stop();
  } catch (_e) {
    // nothing may have started
  }
}, HOOK_TIMEOUT);

afterAll(() => {
  blocker.stop(true);
  config.redis.connectionString = original.redis;
  config.database.connectionString = original.database;
  config.server.web.port = original.port;
  config.server.web.host = original.host;
});

test("WebServer.start() rejects with SERVER_START when the port is in use", async () => {
  const web = new WebServer();

  let error: unknown;
  try {
    await web.start();
  } catch (e) {
    error = e;
  } finally {
    // If start() unexpectedly succeeded, don't leak a listener into later tests.
    await web.stop();
  }

  expect(error).toBeInstanceOf(TypedError);
  expect((error as TypedError).type).toBe(ErrorType.SERVER_START);
  expect((error as TypedError).message).toContain(
    `failed to start web server @ ${config.server.web.host}:${config.server.web.port}`,
  );
  expect((error as TypedError).cause).toBeDefined();
});

test(
  "api.start() rejects and does not mark the process started when the port is in use",
  async () => {
    let error: unknown;
    try {
      await api.start();
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(TypedError);
    expect((error as TypedError).type).toBe(ErrorType.SERVER_START);
    expect((error as TypedError).message).toContain(
      'Failed to start initializer "servers"',
    );
    expect(api.started).toBe(false);

    // The port still belongs to the blocker, not a half-started Keryx server.
    const res = await fetch(
      `http://${config.server.web.host}:${config.server.web.port}`,
    );
    expect(await res.text()).toBe("occupied");
  },
  HOOK_TIMEOUT,
);
