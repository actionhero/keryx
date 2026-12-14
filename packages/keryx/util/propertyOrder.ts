// Only type imports: `docs/scripts/generate-docs-data.ts` imports this file directly,
// without loading the framework.
import type { Symbol as TsSymbol, Type } from "ts-morph";

/** Where a property comes from, as read by {@link comparePropertyOrder}. */
export type PropertyOrderKey = {
  /** The property name. */
  name: string;
  /** Index of the first intersection member that has the property; 0 for other types. */
  member: number;
  /** Path of the file the property is declared in; absent when it has no declaration. */
  file?: string;
  /** Start position of the declaration in `file`. */
  pos?: number;
};

/** Compare by UTF-16 code units, not locale, so the order is the same on every machine. */
function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Order two object properties by where they are written: intersection member first,
 * then declaration file and position. Properties with no declaration (the keys of
 * `Record<"a" | "b", T>`) come after the member's declared ones, by name. The name is
 * also the final tiebreak, so this is a total order.
 *
 * @param a - A property's key
 * @param b - Another property's key
 * @returns A negative number if `a` sorts first, positive if `b` does, else 0
 */
export function comparePropertyOrder(
  a: PropertyOrderKey,
  b: PropertyOrderKey,
): number {
  if (a.member !== b.member) return a.member - b.member;

  const aDeclared = a.file !== undefined;
  const bDeclared = b.file !== undefined;
  if (aDeclared !== bDeclared) return aDeclared ? -1 : 1;

  if (aDeclared && bDeclared) {
    const byFile = compareStrings(a.file ?? "", b.file ?? "");
    if (byFile !== 0) return byFile;
    const byPos = (a.pos ?? 0) - (b.pos ?? 0);
    if (byPos !== 0) return byPos;
  }

  return compareStrings(a.name, b.name);
}

/** The earliest declaration of a property symbol, by file path then position. */
function firstDeclaration(
  prop: TsSymbol,
): Pick<PropertyOrderKey, "file" | "pos"> {
  let first: Pick<PropertyOrderKey, "file" | "pos"> = {};
  for (const declaration of prop.getDeclarations()) {
    const candidate = {
      file: declaration.getSourceFile().getFilePath(),
      pos: declaration.getStart(),
    };
    if (
      first.file === undefined ||
      comparePropertyOrder(
        { name: "", member: 0, ...candidate },
        { name: "", member: 0, ...first },
      ) < 0
    ) {
      first = candidate;
    }
  }
  return first;
}

/**
 * A type's properties in source order, independent of TypeScript's internal type IDs.
 *
 * `Type.getProperties()` lists a mapped type's keys (`Pick`, `Omit`, Drizzle's
 * `$inferSelect`, ...) in the order the checker first met each key, which depends on
 * which files were read first. An intersection lists its members' properties in turn,
 * so it inherits that order. Sorting with {@link comparePropertyOrder} makes the result
 * depend only on the code: the intersection's members in the order written, then each
 * member's properties in declaration order.
 *
 * @param type - An object or intersection type
 * @returns The type's properties, sorted
 */
export function propertiesInSourceOrder(type: Type): TsSymbol[] {
  const members = type.isIntersection() ? type.getIntersectionTypes() : [type];
  const keyed = type.getProperties().map((prop) => {
    const name = prop.getName();
    const member = Math.max(
      0,
      members.findIndex((m) => m.getProperty(name) !== undefined),
    );
    const source = members[member]?.getProperty(name) ?? prop;
    const key: PropertyOrderKey = { name, member, ...firstDeclaration(source) };
    return { prop, key };
  });
  return keyed
    .sort((a, b) => comparePropertyOrder(a.key, b.key))
    .map(({ prop }) => prop);
}
