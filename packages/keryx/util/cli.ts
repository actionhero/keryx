import os from "node:os";
import { Crust, type FlagsDef } from "@crustjs/core";
import { didYouMean, help, version } from "@crustjs/extensions";
import path from "path";
import { Action, api, CONNECTION_TYPE, Connection, RUN_MODE } from "../api";
import { ExitCode } from "./../classes/ExitCode";
import { TypedError } from "./../classes/TypedError";
import { config } from "../config";
import { getValidTypes } from "./componentRegistry";
import { generateComponent } from "./generate";
import { globLoader } from "./glob";
import {
  interactiveScaffold,
  type ScaffoldOptions,
  scaffoldProject,
} from "./scaffold";
import { upgradeProject } from "./upgrade";

/** Options for {@link runCli}. */
export interface RunCliOptions {
  /** Program name shown in help output, usually `name` from `package.json`. */
  name: string;
  /** One-line program description shown in help output. Defaults to `""`. */
  description?: string;
  /** Version printed by `--version`, usually `version` from `package.json`. */
  version: string;
  /**
   * Arguments to parse, without the runtime and script path (e.g.
   * `["generate", "action", "hello"]`). Defaults to the current process's
   * arguments (`process.argv.slice(2)`).
   */
  argv?: readonly string[];
}

/**
 * Run the Keryx CLI: register every framework command and one command per
 * action, parse the arguments, and run the matching command. This is the entry
 * point that `keryx.ts` files call.
 *
 * The argument parser behind it is an implementation detail and may change
 * between versions; nothing it exposes is part of this function's contract.
 *
 * With no arguments, help is printed to stderr and the exit code is 1. A
 * command that fails to parse (unknown command or flag, missing required flag)
 * prints an error and sets the exit code to 1.
 *
 * Commands that finish (e.g. `generate`, `upgrade`, or an action) usually exit
 * the process themselves, so code after `await runCli()` is not guaranteed to
 * run. For `start`, the promise resolves once the server has started.
 *
 * @param opts - Program metadata from `package.json`, plus optional `argv` to
 *   parse instead of the current process's arguments (useful in tests).
 */
export async function runCli(opts: RunCliOptions): Promise<void> {
  const app = await buildCli({
    name: opts.name,
    description: opts.description ?? "",
    version: opts.version,
  });
  const argv = opts.argv ?? process.argv.slice(2);

  if (argv.length === 0) {
    // Running with no command is a usage error: show help on stderr, exit 1.
    await app.execute({
      argv: ["--help"],
      io: { stdout: (text) => process.stderr.write(text) },
    });
    process.exitCode = ExitCode.error;
    return;
  }

  // `execute()` sets `process.exitCode` itself when the command fails.
  await app.execute({ argv });
}

/**
 * The object returned by the deprecated {@link buildProgram}. It supports only
 * the calls that `keryx.ts` files made on the old Commander program.
 */
export interface LegacyCliProgram {
  /**
   * Run the CLI. Kept for `keryx.ts` files written before {@link runCli}.
   *
   * @param argv - Full `process.argv`-style arguments, including the runtime
   *   and script path, which are skipped. Defaults to `process.argv`.
   */
  parse(argv?: readonly string[]): void;
  /** Like {@link LegacyCliProgram.parse}, but resolves when the command has run. */
  parseAsync(argv?: readonly string[]): Promise<void>;
}

/**
 * Build the Keryx CLI for a `keryx.ts` entry point.
 *
 * @deprecated Use {@link runCli} instead; this will be removed in a future
 *   version. It used to return a Commander `Command`. It now returns an object
 *   with only `parse()` and `parseAsync()`, so `(await buildProgram(opts)).parse()`
 *   keeps working, but adding your own Commander commands or options no longer
 *   does. Replace it with `await runCli(opts)`, or run `keryx upgrade`.
 *
 * @param opts - Program metadata (name, description, version) from `package.json`
 * @returns An object whose `parse()` runs the CLI
 */
export async function buildProgram(opts: {
  name: string;
  description: string;
  version: string;
}): Promise<LegacyCliProgram> {
  const parseAsync = (argv?: readonly string[]) =>
    runCli({ ...opts, argv: argv ? argv.slice(2) : undefined });
  return {
    parse: (argv) => {
      void parseAsync(argv);
    },
    parseAsync,
  };
}

async function buildCli(opts: {
  name: string;
  description: string;
  version: string;
}) {
  // Load actions from the project directory
  let actions: Action[] = [];
  try {
    actions = await globLoader<Action>(path.join(api.rootDir, "actions"));
  } catch {
    // rootDir may not be set or project may not have actions yet
  }

  let app = new Crust(opts.name, {
    description: opts.description,
    version: opts.version,
  })
    .extend(help(), version(undefined, { format: "plain" }), didYouMean())
    .command(
      "new",
      {
        description: "Create a new Keryx project",
        sections: [
          {
            title: "Details",
            body: "Scaffold a new Keryx application with project boilerplate.",
          },
        ],
      },
      (command) =>
        command
          .args({
            name: "project-name",
            type: "string",
            description: "Directory and package name for the new project",
          })
          .flags({
            yes: {
              type: "boolean",
              short: "y",
              noNegate: true,
              description: "Skip prompts and use defaults",
            },
            interactive: {
              type: "boolean",
              default: true,
              description:
                "Prompt for options; --no-interactive skips prompts and uses defaults",
            },
            db: {
              type: "boolean",
              default: true,
              description:
                "Include PostgreSQL; --no-db runs without a database (empty DATABASE_URL)",
            },
            redis: {
              type: "boolean",
              default: true,
              description:
                "Use a Redis server; --no-redis uses in-memory Redis (REDIS_URL=memory://)",
            },
            example: {
              type: "boolean",
              default: true,
              description: "Include the example action; --no-example skips it",
            },
            force: {
              type: "boolean",
              noNegate: true,
              description:
                "Scaffold into an existing directory (skips files that already exist)",
            },
          })
          .action(async ({ args, flags }) => {
            let projectName = args["project-name"];
            let options: ScaffoldOptions;

            if (flags.yes || flags.interactive === false) {
              projectName = projectName || "my-keryx-app";
              options = {
                includeDb: flags.db !== false,
                includeRedis: flags.redis !== false,
                includeExample: flags.example !== false,
                force: flags.force === true,
              };
            } else {
              const result = await interactiveScaffold(projectName);
              projectName = result.projectName;
              options = { ...result.options, force: flags.force === true };
            }

            const targetDir = path.resolve(process.cwd(), projectName);

            console.log(`\nCreating new Keryx project: ${projectName}\n`);

            const files = await scaffoldProject(
              projectName,
              targetDir,
              options,
            );
            files.forEach((f) => console.log(`  ${f}`));

            const steps = [`  cd ${projectName}`, `  cp .env.example .env`];
            if (options.includeDb) {
              steps.push(`  createdb ${projectName}`);
              steps.push(`  createdb ${projectName}-test`);
            }
            steps.push(`  bun install`);
            steps.push(`  bun dev`);

            console.log(`\nDone! To get started:\n\n${steps.join("\n")}\n`);
            process.exit(0);
          }),
    )
    .command(
      "upgrade",
      {
        description:
          "Update framework-owned files to match the installed keryx version",
      },
      (command) =>
        command
          .flags({
            "dry-run": {
              type: "boolean",
              noNegate: true,
              description: "Show what would change without writing files",
            },
            force: {
              type: "boolean",
              noNegate: true,
              description: "Overwrite all framework files without confirmation",
            },
            yes: {
              type: "boolean",
              short: "y",
              noNegate: true,
              description: "Overwrite all framework files without confirmation",
            },
          })
          .action(async ({ flags }) => {
            try {
              await upgradeProject(process.cwd(), {
                dryRun: flags["dry-run"] || false,
                force: flags.force || flags.yes || false,
              });
              process.exit(0);
            } catch (e) {
              console.error((e as Error).message);
              process.exit(1);
            }
          }),
    )
    .command(
      "build",
      {
        description: "Pre-generate swagger schemas for production",
        sections: [
          {
            title: "Details",
            body:
              "Run build-time code generation. Analyzes Action return types via ts-morph\n" +
              "and writes .cache/swagger-schemas.json so the server can skip this step at\n" +
              "startup. Strongly recommended for memory-constrained environments (e.g.,\n" +
              "Docker): the analysis can peak over 1 GB of RSS and will OOM a small\n" +
              "container if it runs at boot instead. Needs no database and no Redis.",
          },
          {
            title: "Example Dockerfile usage",
            body:
              "COPY . .\n" +
              "RUN bun keryx.ts build\n" +
              'CMD ["bun", "keryx.ts", "start"]',
          },
        ],
      },
      (command) =>
        command.action(async () => {
          const { generateSwaggerSchemas, writeSchemasCache } = await import(
            "./swaggerSchemaGenerator"
          );
          // Load the app's config so registered plugins are known: their action
          // sources are scanned too, and they are part of the cache hash.
          await api.loadConfig();
          const result = await generateSwaggerSchemas({
            rootDir: api.rootDir,
            packageDir: api.packageDir,
          });
          await writeSchemasCache(api.rootDir, result);
          console.log(
            `Generated ${Object.keys(result.responseSchemas).length} swagger response schemas`,
          );
          process.exit(0);
        }),
    )
    .command(
      "generate",
      {
        aliases: ["g"],
        description: "Generate a new component",
        sections: [
          {
            title: "Valid types",
            body: getValidTypes().join(", "),
          },
          {
            title: "Examples",
            body: [
              "keryx generate action user:delete",
              "keryx generate initializer cache",
              "keryx generate middleware auth",
              "keryx generate channel notifications",
              "keryx generate ops UserOps",
              "keryx generate plugin analytics",
              "keryx g action hello",
            ].join("\n"),
          },
        ],
      },
      (command) =>
        command
          .args(
            {
              name: "type",
              type: "string",
              required: true,
              description: "Component type",
            },
            {
              name: "name",
              type: "string",
              required: true,
              description: "Component name",
            },
          )
          .flags({
            "dry-run": {
              type: "boolean",
              noNegate: true,
              description: "Show what would be generated without writing files",
            },
            force: {
              type: "boolean",
              noNegate: true,
              description: "Overwrite existing files",
            },
            test: {
              type: "boolean",
              default: true,
              description: "Generate a test file; --no-test skips it",
            },
          })
          .action(async ({ args, flags }) => {
            try {
              const rootDir = process.cwd();
              const files = await generateComponent(
                args.type,
                args.name,
                rootDir,
                {
                  dryRun: flags["dry-run"],
                  force: flags.force,
                  noTest: flags.test === false,
                },
              );

              if (!flags["dry-run"]) {
                console.log("\nGenerated:");
                files.forEach((f) => console.log(`  ${f}`));
                console.log();
              }

              process.exit(0);
            } catch (e) {
              console.error((e as Error).message);
              process.exit(1);
            }
          }),
    )
    .command("start", { description: "Run the server" }, (command) =>
      command.action(async () => {
        try {
          await api.start();
        } catch (e) {
          api.logger.fatal(e instanceof Error ? e.message : String(e));
          // Tear down whatever did start (Redis, workers, etc.), then exit non-zero
          // so process managers and health checks see the failure.
          try {
            await api.signals.stop("START_FAILED", ExitCode.error, false);
          } finally {
            process.exit(ExitCode.error);
          }
        }
      }),
    )
    .command("actions", { description: "List all actions" }, (command) =>
      command.action(() => {
        const actionSpacing =
          actions
            .map((a) => a.name.length)
            .reduce((a, b) => Math.max(a, b), 0) + 2;
        const routeSpacing =
          actions
            .map((a) =>
              a.web ? a.web.route.toString().length + a.web.method.length : 0,
            )
            .reduce((a, b) => Math.max(a, b), 0) + 2;

        actions
          .sort((a, b) => a.name.localeCompare(b.name))
          .forEach((action) => {
            console.log(
              `${action.name}${" ".repeat(actionSpacing - action.name.length)} ${action.web ? `[${action.web.method}] ${action.web.route}` : " "}${" ".repeat(routeSpacing - (action.web ? action.web.method.length + action.web.route.toString().length + 2 : 0))} ${action.description ?? ""}`,
            );
          });
      }),
    );

  for (const action of actions) {
    const { flags, unavailable } = actionInputFlags(action);
    const summary = `Run action "${action.name}"${action.description ? ` (${action.description})` : ""}`;
    const sections = [
      {
        title: "Details",
        body:
          "Inputs should be passed as options and will be formatted and validated per the action's definition.\n" +
          "The server will be initialized and started, except for initializers with the skipCLI flag (e.g. web server).",
      },
    ];
    if (unavailable.length > 0) {
      sections.push({
        title: "Inputs not available from the CLI",
        body: unavailable.join("\n"),
      });
    }

    try {
      app = app.command(
        action.name,
        { description: summary, sections },
        (command) =>
          command
            .flags(flags)
            .action(({ flags: values }) =>
              runActionViaCLI(action.name, values),
            ),
      );
    } catch (e) {
      // e.g. an action named like a framework command ("start", "generate")
      console.warn(
        `Skipping CLI command for action "${action.name}": ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  return app;
}

/** Flag names the CLI itself defines on every action command. */
const RESERVED_ACTION_FLAGS = new Set(["help", "h", "quiet", "q"]);

/**
 * Explain why an action input can't become a CLI flag, or return `undefined`
 * when it can. These mirror the parser's own naming rules, checked up front so
 * one oddly named input can't break the whole CLI.
 */
function flagNameProblem(name: string): string | undefined {
  if (RESERVED_ACTION_FLAGS.has(name)) {
    return `"--${name}" is used by the CLI itself`;
  }
  if (name.startsWith("no-")) {
    return 'names starting with "no-" are reserved for turning boolean flags off';
  }
  if (/^(0|[1-9]\d*)$/.test(name)) return "names can't be integers";
  if (
    name === "" ||
    name === "__proto__" ||
    name.startsWith("-") ||
    /[\s=]/.test(name)
  ) {
    return "it isn't a valid flag name";
  }
  return undefined;
}

/**
 * Build the CLI flags for an action from its Zod input schema. Every input is
 * a string flag (Zod coerces and validates it when the action runs); required
 * inputs become required flags. Inputs whose names can't be flags are returned
 * in `unavailable` so the command's help can say so.
 */
function actionInputFlags(action: Action): {
  flags: FlagsDef;
  unavailable: string[];
} {
  const flags: FlagsDef = {};
  const unavailable: string[] = [];

  const shape = getZodShape(action.inputs);
  for (const [name, fieldSchema] of Object.entries(shape)) {
    const problem = flagNameProblem(name);
    if (problem) {
      unavailable.push(`${name}: ${problem}`);
      continue;
    }

    const description = getZodDescription(fieldSchema) || `${name} parameter`;
    flags[name] = isZodOptional(fieldSchema)
      ? { type: "string", description }
      : { type: "string", required: true, description };
  }

  flags.quiet = {
    type: "boolean",
    short: "q",
    noNegate: true,
    description:
      "disable all logging except for the action response.  You may also override the log level via environment variables",
  };

  return { flags, unavailable };
}

/**
 * Run one action from the CLI: start the server in CLI mode, call the action
 * through a CLI connection, print `{ response, error? }` as JSON, and exit.
 */
async function runActionViaCLI(
  actionName: string,
  flags: Readonly<Record<string, unknown>>,
) {
  const { quiet, ...inputs } = flags;
  if (quiet || config.server.cli.quiet) api.logger.quiet = true;

  await api.initialize();

  const action = api.actions.actions.find((a: Action) => a.name === actionName);
  if (!action) {
    exitWithError(`Action "${actionName}" not found`);
  }

  await api.start(RUN_MODE.CLI);

  const id = "cli:" + os.userInfo().username;
  const connection = new Connection(CONNECTION_TYPE.CLI, id);
  const params: Record<string, unknown> = { ...inputs };

  const { response, error } = await connection.act(actionName, params);
  const payload: { response: any; error?: any } = { response };
  let exitCode = ExitCode.success;

  if (error) {
    exitCode = ExitCode.error;
    if (error instanceof TypedError) {
      payload.error = {
        message: error.message,
        type: error.type,
        key: error.key,
        value: error.value,
        ...(config.server.cli.includeStackInErrors
          ? { stack: error.stack }
          : {}),
      };
    } else {
      payload.error = error;
    }
  }

  await api.signals.stop(
    "CLI_COMPLETE",
    exitCode,
    false,
    JSON.stringify(payload),
  );
}

function exitWithError(error: string | Error) {
  if (typeof error === "string") {
    error = new Error(error);
  }

  console.error(error.message);
  process.exit(1);
}

/** Minimal view of a Zod schema, enough to read optionality and descriptions. */
interface ZodLike {
  isOptional?: () => boolean;
  description?: string;
  shape?: Record<string, unknown>;
  _zod?: { def?: { type?: string; description?: string } };
}

function asZodLike(schema: unknown): ZodLike | undefined {
  return schema && typeof schema === "object" ? (schema as ZodLike) : undefined;
}

/** The field schemas of a Zod v4 object schema, or `{}` for anything else. */
function getZodShape(schema: unknown): Record<string, unknown> {
  const shape = asZodLike(schema)?.shape;
  return shape && typeof shape === "object" ? shape : {};
}

function isZodOptional(fieldSchema: unknown): boolean {
  const schema = asZodLike(fieldSchema);
  if (!schema) return true;

  // Zod v4 has .isOptional() method
  if (typeof schema.isOptional === "function") return schema.isOptional();

  // Fallback for Zod v4: check the type in _zod.def
  const type = schema._zod?.def?.type;
  return type === "optional" || type === "default";
}

function getZodDescription(fieldSchema: unknown): string | undefined {
  const schema = asZodLike(fieldSchema);
  if (!schema) return undefined;

  // Zod v4: description is directly on the schema
  if (schema.description) return schema.description;

  // Fallback: check _zod.def.description
  return schema._zod?.def?.description || undefined;
}
