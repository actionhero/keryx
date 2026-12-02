import { beforeAll, describe, expect, test } from "bun:test";
import { $ } from "bun";
import { api } from "keryx";
import pkg from "./../../package.json";
import { HOOK_TIMEOUT } from "./../setup";

beforeAll(async () => {
  await api.start();
  await api.db.clearDatabase();
  await api.stop();
}, HOOK_TIMEOUT);

describe("CLI", () => {
  test("help describes the CLI and actions", async () => {
    const { stdout, stderr, exitCode } = await $`./keryx.ts --help`.quiet();

    expect(exitCode).toBe(0);
    expect(stderr).toBeEmpty();
    expect(stdout.toString()).toContain("Keryx");
    expect(stdout.toString()).toContain("status");
    expect(stdout.toString()).toContain("user:create");
  });

  test("no action is the same as help, but technically an error", async () => {
    const { stdout, stderr, exitCode } = await $`./keryx.ts`.quiet().nothrow();

    expect(exitCode).toBe(1);
    expect(stdout).toBeEmpty();
    expect(stderr.toString()).toContain("Keryx");
  });

  test('the version is returned with "--version"', async () => {
    const { stdout, stderr, exitCode } = await $`./keryx.ts --version`.quiet();

    expect(exitCode).toBe(0);
    expect(stderr).toBeEmpty();
    expect(stdout.toString()).toContain(pkg.version);
  });

  test('"-v" is a short alias for "--version"', async () => {
    const { stdout, exitCode } = await $`./keryx.ts -v`.quiet();

    expect(exitCode).toBe(0);
    expect(stdout.toString().trim()).toBe(pkg.version);
  });

  test("a mistyped command suggests the closest one", async () => {
    const { stdout, stderr, exitCode } = await $`./keryx.ts usr:create`
      .quiet()
      .nothrow();

    expect(exitCode).toBe(1);
    expect(stdout).toBeEmpty();
    expect(stderr.toString()).toContain('Did you mean "user:create"?');
  });

  test('actions with inputs can be described with "--help"', async () => {
    const { stdout, stderr, exitCode } =
      await $`./keryx.ts "user:create" --help`.quiet();

    expect(exitCode).toBe(0);
    expect(stderr).toBeEmpty();

    expect(stdout.toString()).toContain("--name <string>");
    expect(stdout.toString()).toContain("The user's name");
    expect(stdout.toString()).toContain("--email <string>");
    expect(stdout.toString()).toContain("The user's email");
    expect(stdout.toString()).toContain("--password <string>");
    expect(stdout.toString()).toContain("The user's password");
  });

  test(
    "create user and session via the CLI as integration test",
    async () => {
      const { stdout, stderr, exitCode } =
        await $`./keryx.ts "user:create" --name test --email test@test.com --password testpass123`.quiet();

      expect(exitCode).toBe(0);
      expect(stderr).toBeEmpty();

      const { response } = JSON.parse(stdout.toString());
      expect(response.user.id).toBeGreaterThan(0);
      expect(response.user.email).toEqual("test@test.com");

      const {
        stdout: stdout2,
        stderr: stderr2,
        exitCode: exitCode2,
      } = await $`./keryx.ts "session:create" --email test@test.com --password testpass123`.quiet();

      expect(exitCode2).toBe(0);
      expect(stderr2).toBeEmpty();

      const { response: response2 } = JSON.parse(stdout2.toString());
      expect(response2.user.id).toBeGreaterThan(1);
      expect(response2.user.email).toEqual("test@test.com");
      expect(response2.session.id).not.toBeNull();
    },
    // Two full CLI subprocess boots (init + start + action + stop) can exceed
    // Bun's default 5s per-test timeout under load — especially in CI runners
    // where the benchmark suite caps a single CLI call at 3s.
    HOOK_TIMEOUT,
  );

  describe("CLI errors", () => {
    test("action not found", async () => {
      const { stdout, stderr, exitCode } = await $`./keryx.ts foo`
        .quiet()
        .nothrow();

      expect(exitCode).toBe(1);
      expect(stdout).toBeEmpty();
      expect(stderr.toString()).toContain('Unknown command "foo"');
    });

    test("action param missing", async () => {
      // missing password
      const { stdout, stderr, exitCode } =
        await $`./keryx.ts "user:create" --name test --email test@test.com`
          .quiet()
          .nothrow();

      expect(exitCode).toBe(1);
      expect(stderr.toString()).toContain('Missing required flag "--password"');
      expect(stdout).toBeEmpty();
    });

    test("validation from within action", async () => {
      // password too short
      const { stdout, stderr, exitCode } =
        await $`./keryx.ts "user:create" --name test --email test@test.com --password x`
          .quiet()
          .nothrow();

      expect(exitCode).toBe(1);
      expect(stdout).toBeEmpty();

      const { response } = JSON.parse(stderr.toString());
      expect(response).toEqual({});
    });
  });
});
