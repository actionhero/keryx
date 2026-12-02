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

describe("runCli with unusual actions", () => {
  let projectDir: string;

  /** Run the CLI with `api.rootDir` pointed at a project holding `actionsSource`. */
  async function runWithActions(argv: string[]) {
    return runScript(
      `import { api } from ${JSON.stringify(indexTs)};\n` +
        `api.rootDir = ${JSON.stringify(projectDir)};\n` +
        `await runCli({ name: "my-app", version: "1.0.0", argv: ${JSON.stringify(argv)} });`,
    );
  }

  beforeAll(() => {
    projectDir = fs.mkdtempSync(path.join(tmpDir, "project-"));
    fs.mkdirSync(path.join(projectDir, "actions"));
    const zodPath = Bun.resolveSync("zod", import.meta.dir);
    fs.writeFileSync(
      path.join(projectDir, "actions", "odd.ts"),
      `import { z } from ${JSON.stringify(zodPath)};

export class OddInputs {
  name = "odd:inputs";
  inputs = z.object({
    name: z.string().describe("A normal input"),
    "no-cache": z.string().optional(),
    help: z.string().optional(),
    quiet: z.string().optional(),
  });
  async run() { return {}; }
}

// Same name as a framework command
export class Start {
  name = "start";
  inputs = z.object({});
  async run() { return {}; }
}
`,
    );
  });

  test("inputs whose names can't be flags are listed in help instead of breaking the CLI", async () => {
    const { exitCode, stdout } = await runWithActions(["odd:inputs", "--help"]);

    expect(exitCode).toBe(0);
    expect(stdout).toContain("--name <string>");
    expect(stdout).toContain("A normal input");
    expect(stdout).toContain("Inputs not available from the CLI");
    expect(stdout).toContain("no-cache:");
    expect(stdout).toContain("help:");
    expect(stdout).toContain("quiet:");
    expect(stdout).not.toContain("--no-cache");
  });

  test("an action named like a framework command is skipped with a warning", async () => {
    const { exitCode, stdout, stderr } = await runWithActions(["--help"]);

    expect(exitCode).toBe(0);
    expect(stderr).toContain('Skipping CLI command for action "start"');
    expect(stdout).toContain("odd:inputs");
    expect(stdout).toContain("Run the server");
  });
});
