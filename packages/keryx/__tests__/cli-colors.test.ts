import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { styleCliError } from "../util/cli";

const keryxTs = path.join(import.meta.dir, "..", "keryx.ts");
const ESC = "\x1b[";
let tmpDir: string;

/**
 * Run the framework CLI with stdout and stderr piped (not a terminal), with the
 * color environment variables cleared and then set from `env`.
 */
async function runKeryx(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const baseEnv: Record<string, string | undefined> = { ...process.env };
  delete baseEnv.NO_COLOR;
  delete baseEnv.FORCE_COLOR;
  delete baseEnv.CLICOLOR_FORCE;

  const proc = Bun.spawn(["bun", keryxTs, ...args], {
    cwd: tmpDir,
    env: { ...baseEnv, ...env },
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
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "keryx-cli-colors-"));
});

afterAll(() => {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("styleCliError", () => {
  const message =
    "error: unknown command 'usr:create'\n(Did you mean user:create?)\n";

  test("returns the message unchanged without colors", () => {
    expect(styleCliError(message, false)).toBe(message);
  });

  test("colors the error prefix red and the suggestion yellow", () => {
    const styled = styleCliError(message, true);

    expect(styled).toStartWith(`${ESC}1m${ESC}31merror:`);
    expect(styled).toContain(`${ESC}33m(Did you mean `);
    expect(styled).toContain(`${ESC}1m${ESC}33muser:create`);
    // Stripping the escape codes gives back the original text
    expect(Bun.stripANSI(styled)).toBe(message);
  });

  test("leaves messages without the error prefix or a suggestion alone", () => {
    expect(styleCliError("something else\n", true)).toBe("something else\n");
  });
});

describe("CLI colors", () => {
  test("help is plain text when piped", async () => {
    const { exitCode, stdout } = await runKeryx(["generate", "--help"]);

    expect(exitCode).toBe(0);
    expect(stdout).toContain("Usage:");
    expect(stdout).not.toContain(ESC);
  });

  test("FORCE_COLOR=1 colors help titles, commands, options and arguments", async () => {
    const { exitCode, stdout } = await runKeryx(["generate", "--help"], {
      FORCE_COLOR: "1",
    });

    expect(exitCode).toBe(0);
    expect(stdout).toContain(`${ESC}1m${ESC}36mUsage:`);
    expect(stdout).toContain(`${ESC}1m${ESC}36mOptions:`);
    expect(stdout).toContain(`${ESC}32mgenerate|g`);
    expect(stdout).toContain(`${ESC}36m[options]`);
    expect(stdout).toContain(`${ESC}33m<type>`);
    expect(stdout).toContain(`${ESC}36m--dry-run`);
  });

  test("NO_COLOR wins over FORCE_COLOR", async () => {
    const { stdout } = await runKeryx(["generate", "--help"], {
      FORCE_COLOR: "1",
      NO_COLOR: "1",
    });

    expect(stdout).toContain("Usage:");
    expect(stdout).not.toContain(ESC);
  });

  test("errors are plain text when piped", async () => {
    const { exitCode, stderr } = await runKeryx(["generat"]);

    expect(exitCode).toBe(1);
    expect(stderr).toContain("error: unknown command 'generat'");
    expect(stderr).toContain("(Did you mean generate?)");
    expect(stderr).not.toContain(ESC);
  });

  test("FORCE_COLOR=1 colors errors", async () => {
    const { exitCode, stderr } = await runKeryx(["generat"], {
      FORCE_COLOR: "1",
    });

    expect(exitCode).toBe(1);
    expect(stderr).toContain(`${ESC}1m${ESC}31merror:`);
    expect(stderr).toContain(`${ESC}1m${ESC}33mgenerate`);
  });
});
