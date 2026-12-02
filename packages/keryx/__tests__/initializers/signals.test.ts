import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import path from "path";
import { api } from "../../api";
import { HOOK_TIMEOUT } from "./../setup";

beforeAll(async () => {
  await api.initialize();
}, HOOK_TIMEOUT);

afterAll(async () => {
  await api.stop();
}, HOOK_TIMEOUT);

describe("signals initializer", () => {
  test("signals namespace is initialized", () => {
    expect(api.signals).toBeDefined();
  });

  test("exposes a stop function", () => {
    expect(typeof api.signals.stop).toBe("function");
  });
});

const keryxTs = path.join(import.meta.dir, "..", "..", "keryx.ts");
const SIGNAL_TEST_TIMEOUT = 60_000;

/**
 * Start a real server in a child process (standalone mode, so no Postgres or
 * Redis server is needed), wait for it to finish starting, send `signal`, and
 * collect how it exited.
 */
async function startThenSignal(signal: "SIGTERM" | "SIGINT") {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const proc = Bun.spawn(["bun", keryxTs, "start"], {
    cwd: path.join(import.meta.dir, "..", ".."),
    env: {
      ...process.env,
      // Avoid picking up `*_TEST` overrides meant for the in-process test server.
      NODE_ENV: "development",
      DATABASE_URL: "",
      REDIS_URL: "memory://",
      WEB_SERVER_PORT: String(port),
      LOG_COLORIZE: "false",
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  let output = "";
  const decoder = new TextDecoder();
  const drain = async (stream: ReadableStream<Uint8Array>) => {
    for await (const chunk of stream) output += decoder.decode(chunk);
  };
  const drained = Promise.all([drain(proc.stdout), drain(proc.stderr)]);

  const deadline = Date.now() + SIGNAL_TEST_TIMEOUT / 2;
  while (!output.includes("Starting complete")) {
    if (proc.exitCode !== null || Date.now() > deadline) {
      proc.kill("SIGKILL");
      throw new Error(`server did not start:\n${output}`);
    }
    await Bun.sleep(50);
  }

  proc.kill(signal);
  const exitCode = await proc.exited;
  await drained;
  return { exitCode, output };
}

describe("process signals", () => {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    test(
      `${signal} shuts the server down gracefully`,
      async () => {
        const { exitCode, output } = await startThenSignal(signal);

        expect(exitCode).toBe(0);
        expect(output).toContain(`Received ${signal}, shutting down...`);
        expect(output).toContain("Stopping process");
        expect(output).toContain("Stopping complete");
        expect(output).toContain("Bye!");
      },
      SIGNAL_TEST_TIMEOUT,
    );
  }
});
