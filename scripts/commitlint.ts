#!/usr/bin/env bun
/**
 * Conventional Commits linter for this repo (https://www.conventionalcommits.org).
 *
 * Used by the `commit-msg` git hook (`.githooks/commit-msg`) and by the
 * "Conventional Commits" GitHub workflow, which checks PR titles. PRs are
 * squash-merged, so the PR title (or the only commit's subject) becomes the
 * commit on `main`.
 *
 * Usage:
 *   bun scripts/commitlint.ts "feat(mcp): add elicitation"   # lint a string
 *   bun scripts/commitlint.ts --file .git/COMMIT_EDITMSG     # lint a file
 *   bun scripts/commitlint.ts --strict "..."                 # no Merge/fixup!/Revert exemptions
 */

export const COMMIT_TYPES = [
  "feat",
  "fix",
  "docs",
  "style",
  "refactor",
  "perf",
  "test",
  "build",
  "ci",
  "chore",
  "revert",
] as const;

export const MAX_HEADER_LENGTH = 100;

/** Messages git writes for you; allowed unless `strict` is set. */
const GIT_GENERATED = [/^Merge /, /^Revert "/, /^(fixup|squash|amend)! /];

const HEADER =
  /^(?<type>[^(!:\s]+)(?:\((?<scope>[^()]*)\))?(?<breaking>!)?: (?<subject>.*)$/;
const SCOPE = /^[a-z0-9][a-z0-9._/-]*(?:,[a-z0-9][a-z0-9._/-]*)*$/;

export type LintOptions = {
  /** Reject git-generated messages (merge, revert, fixup!) too. Use for PR titles. */
  strict?: boolean;
};

/**
 * Returns the first line of a commit message that isn't blank or a git
 * comment (`#`), which is what git uses as the subject.
 */
export function commitHeader(message: string): string {
  for (const line of message.split("\n")) {
    if (line.startsWith("#")) continue;
    if (line.trim() === "") continue;
    return line.trimEnd();
  }
  return "";
}

/**
 * Lints a commit message (or PR title) against Conventional Commits.
 *
 * @param message - The full commit message; only the header line is checked.
 *   Lines starting with `#` are ignored, as git strips them.
 * @param options - See {@link LintOptions}.
 * @returns A list of problems; empty when the message is valid.
 */
export function lintCommitMessage(
  message: string,
  options: LintOptions = {},
): string[] {
  const header = commitHeader(message);
  if (header === "") return ["commit message is empty"];

  if (!options.strict && GIT_GENERATED.some((re) => re.test(header))) {
    return [];
  }

  const errors: string[] = [];
  if (header.length > MAX_HEADER_LENGTH) {
    errors.push(
      `header is ${header.length} characters; keep it to ${MAX_HEADER_LENGTH} or fewer`,
    );
  }

  const match = HEADER.exec(header);
  if (!match?.groups) {
    errors.push(
      'header must look like "type(optional-scope): subject", e.g. "fix(web): handle empty bodies"',
    );
    return errors;
  }

  const { type, scope, subject } = match.groups;
  if (!(COMMIT_TYPES as readonly string[]).includes(type)) {
    errors.push(
      `type "${type}" is not allowed; use one of: ${COMMIT_TYPES.join(", ")}`,
    );
  }
  if (scope !== undefined && !SCOPE.test(scope)) {
    errors.push(
      `scope "${scope}" must be lowercase words separated by commas, e.g. "mcp" or "web,db"`,
    );
  }
  if (subject.trim() === "" || subject !== subject.trimStart()) {
    errors.push("subject must follow a single space after the colon");
  } else if (subject.endsWith(".")) {
    errors.push("subject must not end with a period");
  }
  return errors;
}

function usage(): never {
  console.error(
    "usage: bun scripts/commitlint.ts [--strict] (--file <path> | <message>)",
  );
  process.exit(2);
}

async function main(argv: string[]) {
  let strict = false;
  let file: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--strict") strict = true;
    else if (arg === "--file") file = argv[++i] ?? usage();
    else rest.push(arg);
  }
  if (file === undefined && rest.length === 0) usage();

  const message = file ? await Bun.file(file).text() : rest.join(" ");
  const errors = lintCommitMessage(message, { strict });
  if (errors.length === 0) return;

  console.error(`✖ Not a Conventional Commit: "${commitHeader(message)}"\n`);
  for (const error of errors) console.error(`  - ${error}`);
  console.error(
    `\nExpected "type(scope): subject", where type is one of: ${COMMIT_TYPES.join(", ")}.` +
      '\nAdd "!" before the colon for breaking changes, e.g. "feat(config)!: rename web.port".' +
      "\nSee https://www.conventionalcommits.org and the Commit Messages section of CLAUDE.md.",
  );
  process.exit(1);
}

if (import.meta.main) await main(process.argv.slice(2));
