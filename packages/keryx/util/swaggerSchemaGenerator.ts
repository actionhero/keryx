import fs from "node:fs";
import { mkdir } from "fs/promises";
import path from "path";
import type {
  ClassDeclaration,
  ClassExpression,
  Node,
  SourceFile,
  SyntaxKind,
  Type,
} from "ts-morph";
import type { KeryxPlugin } from "../classes/Plugin";
import { config } from "../config";
import { comparePropertyOrder, propertiesInSourceOrder } from "./propertyOrder";
import { compareUnionMembers } from "./unionOrder";

export { comparePropertyOrder, compareUnionMembers };

/** Directory (relative to the app root) holding build-time generated artifacts. */
export const SCHEMA_CACHE_DIR = ".cache";
/** File name of the pre-generated swagger response schema cache. */
export const SCHEMA_CACHE_FILE = "swagger-schemas.json";
/** Human-readable path to the schema cache, for log and doc messages. */
export const SCHEMA_CACHE_RELATIVE_PATH = `${SCHEMA_CACHE_DIR}/${SCHEMA_CACHE_FILE}`;

export type JSONSchema = {
  type?: string;
  properties?: Record<string, JSONSchema>;
  items?: JSONSchema;
  oneOf?: JSONSchema[];
  required?: string[];
  additionalProperties?: boolean | JSONSchema;
  enum?: (string | number | boolean | null)[];
  const?: unknown;
  pattern?: string;
  $ref?: string;
  description?: string;
};

/**
 * Whether a type is a string on the wire but isn't `string` or a string literal: a template
 * literal (`` `plr_${string}` ``) or a string mapping (`Uppercase<string>`). ts-morph has no
 * helper for string mappings, but like template literals their apparent type is `String`.
 *
 * @param type - The type to check
 */
function isStringLike(type: Type): boolean {
  if (type.isTemplateLiteral()) return true;
  if (
    type.isObject() ||
    type.isUnion() ||
    type.isIntersection() ||
    type.isAny() ||
    type.isUnknown()
  ) {
    return false;
  }
  return type.getApparentType().getSymbol()?.getName() === "String";
}

/** Escape text for use in an ECMA-262 regular expression (with the `u` flag). */
function escapeRegExp(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
}

/**
 * A `pattern` for a template literal whose holes are all `${string}`, such as
 * `` `plr_${string}` `` (`^plr_`) or `` `${string}.json` `` (`\.json$`). Holes of any
 * other type (`${number}`, a union of literals, ...) get no pattern.
 *
 * @param type - The type to describe
 * @returns The pattern, or `undefined` when the type isn't such a template or the
 *   template has no fixed text
 */
function templateLiteralPattern(type: Type): string | undefined {
  if (!type.isTemplateLiteral()) return undefined;
  // ts-morph is loaded whenever a `Type` exists; required here so this module doesn't
  // load it at import time (see `generateSwaggerSchemas`).
  const { ts } = require("ts-morph") as typeof import("ts-morph");
  const { texts, types } = type.compilerType;
  if (!types.every((t) => t.flags === ts.TypeFlags.String)) return undefined;
  if (texts.every((text) => text === "")) return undefined;

  const pattern = texts.map(escapeRegExp).join(".*");
  const start = texts[0] === "" ? pattern.slice(2) : `^${pattern}`;
  return texts[texts.length - 1] === "" ? start.slice(0, -2) : `${start}$`;
}

/**
 * Convert a ts-morph Type to JSON Schema format.
 *
 * Union members are sorted with {@link compareUnionMembers}, so the same code
 * always produces the same schema regardless of the order source files were read.
 * Object properties (and `required`) are listed in source order with
 * {@link propertiesInSourceOrder}, for the same reason.
 *
 * Object properties are typed through their declaration when they have one. Properties
 * synthesized by a mapped type (e.g. the keys of `Record<"a" | "b", string>`) have no
 * declaration, so they are typed at `location` instead. A string index signature
 * (`Record<string, T>`, `{ [key: string]: T }`) becomes `additionalProperties`.
 *
 * An intersection that includes a primitive (a branded type such as
 * `string & { readonly __brand: "UserId" }`) becomes that primitive. An intersection of
 * object types becomes one object with the members' properties merged, rather than
 * `allOf`, matching how the rest of the generator inlines types.
 *
 * The output is JSON Schema 2020-12, as used by OpenAPI 3.1: literals use `const` and
 * `null` is `{ type: "null" }`.
 *
 * @param type - The ts-morph Type to convert
 * @param visited - Set of type text strings already visited (prevents infinite recursion for circular types)
 * @param location - Any node in the project the type came from (typically the action
 *   class). Needed to type properties that have no declaration of their own; when
 *   omitted, such properties are left out of the schema.
 * @returns A JSON Schema representation of the type
 */
export function typeToJsonSchema(
  type: Type,
  visited: Set<string> = new Set(),
  location?: Node,
): JSONSchema {
  const typeText = type.getText();

  // Prevent infinite recursion for circular types
  if (visited.has(typeText)) {
    return { type: "object", additionalProperties: true };
  }

  // Handle Promise<T> - unwrap to T
  if (
    type.getSymbol()?.getName() === "Promise" ||
    typeText.startsWith("Promise<")
  ) {
    const typeArgs = type.getTypeArguments();
    if (typeArgs.length > 0) {
      return typeToJsonSchema(typeArgs[0], visited, location);
    }
  }

  // Handle primitives
  if (type.isString() || type.isStringLiteral()) {
    if (type.isStringLiteral()) {
      return { type: "string", const: type.getLiteralValue() };
    }
    return { type: "string" };
  }

  if (type.isNumber() || type.isNumberLiteral()) {
    if (type.isNumberLiteral()) {
      return { type: "number", const: type.getLiteralValue() };
    }
    return { type: "number" };
  }

  if (type.isBoolean() || type.isBooleanLiteral()) {
    if (type.isBooleanLiteral()) {
      // `getLiteralValue()` is undefined for `true`/`false`; read the text instead
      return { type: "boolean", const: type.getText() === "true" };
    }
    return { type: "boolean" };
  }

  if (type.isNull()) {
    return { type: "null" };
  }

  // `undefined` isn't a JSON type. `JSON.stringify` writes it as `null` in an array;
  // object properties that can only be `undefined` are left out below.
  if (type.isUndefined()) {
    return { type: "null" };
  }

  // Template literals (`plr_${string}`) and string mappings (`Uppercase<string>`)
  if (isStringLike(type)) {
    const pattern = templateLiteralPattern(type);
    return pattern ? { type: "string", pattern } : { type: "string" };
  }

  // Handle arrays
  if (type.isArray()) {
    const elementType = type.getArrayElementType();
    if (elementType) {
      return {
        type: "array",
        items: typeToJsonSchema(elementType, visited, location),
      };
    }
    return { type: "array" };
  }

  // Handle unions (but not boolean which is true | false)
  if (type.isUnion() && !type.isBoolean()) {
    const unionTypes = type.getUnionTypes();
    // Filter out undefined for optional properties
    const nonUndefinedTypes = unionTypes.filter((t) => !t.isUndefined());
    if (nonUndefinedTypes.length === 1) {
      return typeToJsonSchema(nonUndefinedTypes[0], visited, location);
    }
    // `getUnionTypes()` lists members in TypeScript's internal type-ID order,
    // which depends on the order files were read. Sort so the output depends
    // only on the code.
    // Members that map to the same schema (two branded IDs, two template literals
    // without a pattern) are collapsed: under `oneOf`, a value that matches two
    // identical members matches neither.
    const members = new Map<string, JSONSchema>();
    for (const t of nonUndefinedTypes) {
      const member = typeToJsonSchema(t, visited, location);
      members.set(JSON.stringify(member), member);
    }
    if (members.size === 1) return [...members.values()][0];
    return { oneOf: [...members.values()].sort(compareUnionMembers) };
  }

  // Handle intersections. A branded primitive (`string & { readonly __brand: "Id" }`)
  // is that primitive on the wire, so describe it as the primitive. An intersection
  // of object types falls through to the object case below, which merges the
  // members' properties (ts-morph reports the combined property list; the object
  // case puts it in source order).
  if (type.isIntersection()) {
    const primitive = type
      .getIntersectionTypes()
      .find(
        (t) =>
          t.isString() ||
          t.isStringLiteral() ||
          t.isNumber() ||
          t.isNumberLiteral() ||
          t.isBoolean() ||
          t.isBooleanLiteral() ||
          isStringLike(t),
      );
    if (primitive) return typeToJsonSchema(primitive, visited, location);
  }

  // Handle objects/interfaces, and intersections of them
  if (type.isObject() || type.isIntersection()) {
    // Check if it's a Date
    if (type.getSymbol()?.getName() === "Date") {
      return { type: "string", description: "ISO 8601 date string" };
    }

    // Add to visited set to prevent recursion
    const newVisited = new Set(visited);
    newVisited.add(typeText);

    const properties: Record<string, JSONSchema> = {};
    const required: string[] = [];

    // `getProperties()` order follows TypeScript's internal type IDs for mapped types
    // and intersections of them, which vary between machines. Use source order.
    const typeProperties = propertiesInSourceOrder(type);
    for (const prop of typeProperties) {
      const propName = prop.getName();
      // Skip internal properties
      if (propName.startsWith("_")) continue;

      // Type the property through its declaration. Properties synthesized by a
      // mapped type (the keys of `Record<"a" | "b", T>`) have none, so fall back
      // to the node we are inferring from.
      const declaration =
        prop.getValueDeclaration() ?? prop.getDeclarations()[0] ?? location;
      if (!declaration) continue;
      const propType = prop.getTypeAtLocation(declaration);

      // Skip methods — they are not JSON-serializable data and would otherwise
      // leak into the response schema as empty objects (e.g. a `toJSON` helper).
      if (propType.getCallSignatures().length > 0) continue;

      // A property that is always `undefined` never appears in the JSON
      if (propType.isUndefined()) continue;

      properties[propName] = typeToJsonSchema(propType, newVisited, location);

      // Check if property is optional
      if (!prop.isOptional()) {
        required.push(propName);
      }
    }

    const schema: JSONSchema = {
      type: "object",
      properties,
    };

    if (required.length > 0) {
      schema.required = required;
    }

    // `Record<string, T>` and `{ [key: string]: T }` allow keys beyond the named ones
    const indexType = type.getStringIndexType();
    if (indexType) {
      schema.additionalProperties = typeToJsonSchema(
        indexType,
        newVisited,
        location,
      );
    }

    return schema;
  }

  // Handle any/unknown
  if (type.isAny() || type.isUnknown()) {
    return { type: "object", additionalProperties: true };
  }

  // Fallback for complex types
  return { type: "object", additionalProperties: true };
}

/**
 * Compute a SHA256 hash of all TypeScript action source files, plus the name and
 * version of every registered plugin that contributes actions. Used to detect when
 * actions have changed and the cache needs regeneration — upgrading a plugin can
 * change its actions' return types without touching the app's `actions/` folder.
 *
 * @param rootDir - The application root directory containing the `actions/` folder
 * @param plugins - Registered plugins. Defaults to `config.plugins`, which is only
 *   populated once the app's config has been loaded (`api.loadConfig()` or
 *   `api.initialize()`). Pass the same list the server will run with, or the hash
 *   won't match at boot and the cache will be regenerated.
 * @returns Hex-encoded SHA256 hash string
 */
export async function computeActionsHash(
  rootDir: string,
  plugins: KeryxPlugin[] = config.plugins,
): Promise<string> {
  const actionsDirs = [path.join(rootDir, "actions")];
  const glob = new Bun.Glob("**/*.ts");
  const hasher = new Bun.CryptoHasher("sha256");
  for (const actionsDir of actionsDirs) {
    try {
      const actionFiles = Array.from(glob.scanSync(actionsDir)).sort();
      for (const file of actionFiles) {
        const content = await Bun.file(path.join(actionsDir, file)).text();
        hasher.update(content);
      }
    } catch {
      // Directory may not exist
    }
  }
  for (const plugin of plugins) {
    if (plugin.actions?.length) {
      hasher.update(`plugin:${plugin.name}@${plugin.version}`);
    }
  }
  return hasher.digest("hex") as string;
}

/**
 * Find the package directory of each registered plugin that contributes actions,
 * so the generator can read the plugin's action sources. A plugin's `name` is
 * resolved as a module specifier from `rootDir` (first-party plugins use their npm
 * package name, e.g. `@keryxjs/csrf`), then we walk up to the nearest
 * `package.json`. Plugins whose name doesn't resolve to a package are skipped —
 * their actions will have an empty response schema.
 *
 * @param rootDir - The application root directory, used as the resolution base
 * @param plugins - Registered plugins
 * @returns Absolute package directories, deduplicated, in plugin order
 */
export function resolvePluginDirs(
  rootDir: string,
  plugins: KeryxPlugin[],
): string[] {
  const dirs: string[] = [];
  for (const plugin of plugins) {
    if (!plugin.actions?.length) continue;

    let entry: string;
    try {
      entry = Bun.resolveSync(plugin.name, rootDir);
    } catch {
      continue;
    }

    let dir = path.dirname(entry);
    while (!fs.existsSync(path.join(dir, "package.json"))) {
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    if (!fs.existsSync(path.join(dir, "package.json"))) continue;

    const realDir = fs.realpathSync(dir);
    if (!dirs.includes(realDir)) dirs.push(realDir);
  }
  return dirs;
}

/**
 * Load cached swagger schemas from disk.
 *
 * @param rootDir - The application root directory containing the `.cache/` folder
 * @returns The cached data (hash + responseSchemas) or null if cache is missing/corrupted
 */
export async function loadCachedSchemas(rootDir: string): Promise<{
  hash: string;
  responseSchemas: Record<string, JSONSchema>;
} | null> {
  const cacheFile = path.join(rootDir, SCHEMA_CACHE_DIR, SCHEMA_CACHE_FILE);
  const cacheFileHandle = Bun.file(cacheFile);
  if (await cacheFileHandle.exists()) {
    try {
      const cached = await cacheFileHandle.json();
      if (cached.hash && cached.responseSchemas) {
        return cached;
      }
    } catch {
      // Cache file corrupted
    }
  }
  return null;
}

type ClassLike = ClassDeclaration | ClassExpression;

/**
 * Find the action name a class declares, in either of the two styles Keryx supports:
 * a `name = "..."` property, or a `super({ name: "..." })` call in the constructor
 * (for classes that extend `Action`). In the constructor style only a string literal
 * counts — a base class that forwards its args (`super({ ...args })`) has no name
 * of its own and is skipped.
 *
 * @param classDecl - The class to inspect
 * @param kinds - ts-morph's `SyntaxKind` enum (passed in because ts-morph is loaded lazily)
 * @returns The action name, or `undefined` if the class doesn't declare one
 */
function getActionName(
  classDecl: ClassLike,
  kinds: typeof SyntaxKind,
): string | undefined {
  const nameInitializer = classDecl.getProperty("name")?.getInitializer();
  if (nameInitializer) {
    // Remove quotes from string literal
    return nameInitializer.getText().replace(/^["'`]|["'`]$/g, "");
  }

  for (const ctor of classDecl.getConstructors()) {
    for (const call of ctor.getDescendantsOfKind(kinds.CallExpression)) {
      if (call.getExpression().getKind() !== kinds.SuperKeyword) continue;

      const value = call
        .getArguments()[0]
        ?.asKind(kinds.ObjectLiteralExpression)
        ?.getProperty("name")
        ?.asKind(kinds.PropertyAssignment)
        ?.getInitializer();
      const literal =
        value?.asKind(kinds.StringLiteral) ??
        value?.asKind(kinds.NoSubstitutionTemplateLiteral);
      if (literal) return literal.getLiteralText();
    }
  }

  return undefined;
}

/**
 * Find the return type of a class's `run`: its own method, its own arrow-function
 * property, or — failing both — one it inherits from a base class. An inherited
 * `run` that is only declared `abstract` (as on `Action` itself) doesn't count.
 *
 * @param classDecl - The class to inspect
 * @param kinds - ts-morph's `SyntaxKind` enum (passed in because ts-morph is loaded lazily)
 * @returns The (possibly `Promise`-wrapped) return type, or `undefined` if there is no usable `run`
 */
function getRunReturnType(
  classDecl: ClassLike,
  kinds: typeof SyntaxKind,
): Type | undefined {
  const method = classDecl.getMethod("run");
  if (method) return method.getReturnType();

  const prop = classDecl.getProperty("run");
  if (prop) return prop.getType().getCallSignatures()[0]?.getReturnType();

  // Inherited. A class declaration's type is its instance type; a class
  // expression's is its constructor type, so step through to the instance.
  const classType = classDecl.getType();
  const instanceType =
    classType.getConstructSignatures()[0]?.getReturnType() ?? classType;
  const runSymbol = instanceType.getProperty("run");
  if (!runSymbol) return undefined;

  const declarations = runSymbol.getDeclarations();
  const isAbstractOnly = declarations.every(
    (d) =>
      (
        d.asKind(kinds.MethodDeclaration) ?? d.asKind(kinds.PropertyDeclaration)
      )?.isAbstract() ?? false,
  );
  if (declarations.length === 0 || isAbstractOnly) return undefined;

  return runSymbol
    .getTypeAtLocation(classDecl)
    .getCallSignatures()[0]
    ?.getReturnType();
}

/**
 * Run the full ts-morph analysis to generate JSON Schema representations
 * of all Action return types.
 *
 * Sources are read from three places, in increasing order of precedence:
 * the framework (`packageDir`), each registered plugin's package, and the app
 * (`rootDir`, excluding `node_modules`). When two classes declare the same action
 * name, the higher-precedence one wins, so an app action that shadows a built-in
 * (e.g. its own `status`) gets the schema of the class the server actually runs.
 *
 * @param opts - Source locations for discovery
 * @param opts.rootDir - The application root directory
 * @param opts.packageDir - The keryx framework package directory
 * @param opts.plugins - Registered plugins whose packages should be scanned for
 *   action classes. Defaults to `config.plugins` (populated once the app's config
 *   is loaded). See {@link resolvePluginDirs} for how packages are located.
 * @returns Hash of action files and generated response schemas
 */
export async function generateSwaggerSchemas(opts: {
  rootDir: string;
  packageDir: string;
  plugins?: KeryxPlugin[];
}): Promise<{ hash: string; responseSchemas: Record<string, JSONSchema> }> {
  const { rootDir, packageDir, plugins = config.plugins } = opts;
  const hash = await computeActionsHash(rootDir, plugins);
  const responseSchemas: Record<string, JSONSchema> = {};

  // Dynamic import so ts-morph is only loaded when actually generating
  const { Project, ts } = await import("ts-morph");

  const tsConfigPath = path.join(rootDir, "tsconfig.json");
  const hasTsConfig = await Bun.file(tsConfigPath).exists();

  const project = new Project({
    ...(hasTsConfig ? { tsConfigFilePath: tsConfigPath } : {}),
    skipAddingFilesFromTsConfig: true,
    compilerOptions: {
      strict: true,
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
    },
  });

  // Add all source files so types can be resolved across the codebase. Each
  // group skips its own `node_modules` and tests. Precedence is recorded per
  // file; a file reachable from more than one group keeps the highest.
  const precedence = new Map<SourceFile, number>();
  const addGroup = (dir: string, level: number) => {
    const files = project.addSourceFilesAtPaths([
      path.join(dir, "**/*.ts"),
      `!${path.join(dir, "**/node_modules/**")}`,
      `!${path.join(dir, "**/__tests__/**")}`,
    ]);
    for (const file of files) {
      precedence.set(file, Math.max(level, precedence.get(file) ?? level));
    }
  };

  addGroup(packageDir, 0);
  for (const pluginDir of resolvePluginDirs(rootDir, plugins)) {
    addGroup(pluginDir, 1);
  }
  addGroup(rootDir, 2);

  // Lowest precedence first, so higher-precedence classes overwrite on collision.
  // Array.prototype.sort is stable, so files at the same level keep their order.
  const orderedFiles = [...precedence.keys()].sort(
    (a, b) => (precedence.get(a) ?? 0) - (precedence.get(b) ?? 0),
  );

  for (const sourceFile of orderedFiles) {
    // Include class expressions as well as declarations: plugins often build
    // their action classes in a factory (`return class MyAction { ... }`).
    const classes = [
      ...sourceFile.getDescendantsOfKind(ts.SyntaxKind.ClassDeclaration),
      ...sourceFile.getDescendantsOfKind(ts.SyntaxKind.ClassExpression),
    ];

    for (const classDecl of classes) {
      const actionName = getActionName(classDecl, ts.SyntaxKind);
      if (!actionName) continue;

      const returnType = getRunReturnType(classDecl, ts.SyntaxKind);
      if (returnType) {
        responseSchemas[actionName] = typeToJsonSchema(
          returnType,
          undefined,
          classDecl,
        );
      }
    }
  }

  return { hash, responseSchemas };
}

/**
 * Write swagger schema cache to disk.
 *
 * @param rootDir - The application root directory where `.cache/` will be created
 * @param data - The hash and response schemas to cache
 */
export async function writeSchemasCache(
  rootDir: string,
  data: { hash: string; responseSchemas: Record<string, JSONSchema> },
): Promise<void> {
  const cacheDir = path.join(rootDir, SCHEMA_CACHE_DIR);
  await mkdir(cacheDir, { recursive: true });
  await Bun.write(
    path.join(cacheDir, SCHEMA_CACHE_FILE),
    JSON.stringify(data, null, 2),
  );
}
