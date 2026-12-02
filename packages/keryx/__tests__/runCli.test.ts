import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";

const indexTs = path.join(import.meta.dir, "..", "index.ts");
let tmpDir: string;

/**
 * Write `body` to a script that imports from the framework's index, run it with
 * `processArgs`, and return its output. The CLI exits the process for most
 * commands, so it has to run in a child process.
 */
async function runScript(
  body: string,
  processArgs: string[] = [],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const scriptPath = path.join(
    tmpDir,
    `script-${Math.random().toString(36).slice(2)}.ts`,
  );
  fs.writeFileSync(
    scriptPath,
    `import { buildProgram, runCli } from ${JSON.stringify(indexTs)};\n${body}\n`,
  );

  const proc = Bun.spawn(["bun", scriptPath, ...processArgs], {
    cwd: tmpDir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "keryx-run-cli-"));
});

afterAll(() => {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("runCli", () => {
  test("parses the process's arguments by default", async () => {
    const { exitCode, stdout } = await runScript(
      `await runCli({ name: "my-app", version: "9.8.7" });`,
      ["--version"],
    );

    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe("9.8.7");
  });

  test("parses `argv` instead of the process's arguments when given", async () => {
    const { exitCode, stdout } = await runScript(
      `await runCli({ name: "my-app", version: "1.2.3", argv: ["--version"] });`,
      ["not-a-command"],
    );

    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe("1.2.3");
  });

  test("shows the name and description in help", async () => {
    const { stdout } = await runScript(
      `await runCli({ name: "my-app", description: "Does app things", version: "1.0.0", argv: ["--help"] });`,
    );

    expect(stdout).toContain("my-app");
    expect(stdout).toContain("Does app things");
    expect(stdout).toContain("generate");
  });

  test("works without a description", async () => {
    const { exitCode, stdout } = await runScript(
      `await runCli({ name: "my-app", version: "1.0.0", argv: ["--help"] });`,
    );

    expect(exitCode).toBe(0);
    expect(stdout).toContain("my-app");
  });

  test("resolves after the command has finished", async () => {
    const { exitCode, stdout } = await runScript(
      `await runCli({ name: "my-app", version: "1.0.0", argv: ["actions"] });\nconsole.log("AFTER_RUN_CLI");`,
    );

    expect(exitCode).toBe(0);
    const listingAt = stdout.indexOf("status");
    const afterAt = stdout.indexOf("AFTER_RUN_CLI");
    expect(listingAt).toBeGreaterThanOrEqual(0);
    expect(afterAt).toBeGreaterThan(listingAt);
  });

  test("the deprecated buildProgram() still works", async () => {
    const { exitCode, stdout } = await runScript(
      `const program = await buildProgram({ name: "my-app", description: "", version: "4.5.6" });\nprogram.parse();`,
      ["--version"],
    );

    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe("4.5.6");
  });
});
