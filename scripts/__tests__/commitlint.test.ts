import { describe, expect, test } from "bun:test";
import path from "node:path";
import { commitHeader, lintCommitMessage } from "../commitlint";

const SCRIPT = path.join(import.meta.dir, "..", "commitlint.ts");

describe("lintCommitMessage", () => {
  test.each([
    "feat: run keryx without Postgres or Redis",
    "fix(oauth): ignore the port on loopback redirect URIs (RFC 8252 §7.3)",
    "feat(mcp): support form and URL elicitation (#545)",
    "refactor(docs): regroup navigation by task",
    "feat(web,db): share the connection pool",
    "feat(resque-admin): show failed jobs",
    "feat(config)!: rename web.port to web.serverPort",
    "chore!: drop Node 18",
    "ci: lint PR titles",
  ])("accepts %p", (message) => {
    expect(lintCommitMessage(message)).toEqual([]);
  });

  test.each([
    ["Add runCli() and deprecate buildProgram()", /must look like/],
    ["feature: add a thing", /type "feature" is not allowed/],
    ["Feat: add a thing", /type "Feat" is not allowed/],
    ["feat(MCP): add a thing", /scope "MCP"/],
    ["feat(): add a thing", /scope ""/],
    ["feat:add a thing", /must look like/],
    ["feat:  add a thing", /single space/],
    ["feat: ", /must look like/],
    ["fix: handle empty bodies.", /period/],
    [`feat: ${"x".repeat(100)}`, /keep it to 100/],
    ["", /empty/],
  ])("rejects %p", (message, expected) => {
    const errors = lintCommitMessage(message);
    expect(errors.some((e) => expected.test(e))).toBe(true);
  });

  test("checks only the header and ignores git comments", () => {
    const message = [
      "# Please enter the commit message",
      "",
      "fix(web): stream response bodies",
      "",
      "Body text that is not checked. Ends with a period.",
      "# comment",
    ].join("\n");
    expect(commitHeader(message)).toBe("fix(web): stream response bodies");
    expect(lintCommitMessage(message)).toEqual([]);
  });

  test.each([
    "Merge branch 'main' into feature",
    'Revert "feat: add a thing"',
    "fixup! feat: add a thing",
    "squash! feat: add a thing",
    "amend! feat: add a thing",
  ])("allows git-generated %p unless strict", (message) => {
    expect(lintCommitMessage(message)).toEqual([]);
    expect(lintCommitMessage(message, { strict: true })).not.toEqual([]);
  });
});

describe("CLI", () => {
  async function run(...args: string[]) {
    const proc = Bun.spawn(["bun", SCRIPT, ...args], { stderr: "pipe" });
    const stderr = await new Response(proc.stderr).text();
    return { code: await proc.exited, stderr };
  }

  test("exits 0 for a valid message", async () => {
    expect((await run("feat: add a thing")).code).toBe(0);
  });

  test("exits 1 and explains an invalid message", async () => {
    const { code, stderr } = await run("Add a thing");
    expect(code).toBe(1);
    expect(stderr).toContain('Not a Conventional Commit: "Add a thing"');
  });

  test("reads --file, as the commit-msg hook does", async () => {
    const file = path.join(
      process.env.TMPDIR ?? "/tmp",
      `commitlint-${process.pid}.txt`,
    );
    await Bun.write(file, "# comment\nfix(db): close the pool\n");
    expect((await run("--file", file)).code).toBe(0);
    await Bun.write(file, "fixup! fix(db): close the pool\n");
    expect((await run("--file", file)).code).toBe(0);
    expect((await run("--strict", "--file", file)).code).toBe(1);
  });

  test("exits 2 without input", async () => {
    expect((await run()).code).toBe(2);
  });
});
