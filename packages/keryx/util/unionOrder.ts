// Deliberately import-free: `docs/scripts/generate-docs-data.ts` imports this
// file directly, without loading the framework.

/** The parts of a JSON Schema union member that {@link compareUnionMembers} reads. */
export type UnionMember = { type?: string; const?: unknown };

/** Sort rank of each JSON Schema `type` among a union's members; unknown types sort last. */
const UNION_TYPE_ORDER = [
  "string",
  "number",
  "boolean",
  "object",
  "array",
  "null",
];

function unionTypeRank(schema: UnionMember): number {
  const rank = UNION_TYPE_ORDER.indexOf(schema.type ?? "");
  return rank === -1 ? UNION_TYPE_ORDER.length : rank;
}

/** Compare by UTF-16 code units, not locale, so the order is the same on every machine. */
function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Order two members of a union's `oneOf` so the result doesn't depend on
 * TypeScript's internal type IDs. Members are grouped by JSON type (string,
 * number, boolean, object, array, null); within a type, the wide type comes
 * before its literals (`string` before `"a"`), literals are ordered by value,
 * and anything else (objects, arrays) by its serialized schema.
 *
 * @param a - A member schema
 * @param b - Another member schema
 * @returns A negative number if `a` sorts first, positive if `b` does, else 0
 */
export function compareUnionMembers(a: UnionMember, b: UnionMember): number {
  const byType = unionTypeRank(a) - unionTypeRank(b);
  if (byType !== 0) return byType;

  const aIsLiteral = "const" in a;
  const bIsLiteral = "const" in b;
  if (aIsLiteral !== bIsLiteral) return aIsLiteral ? 1 : -1;

  if (aIsLiteral && bIsLiteral) {
    if (typeof a.const === "number" && typeof b.const === "number") {
      return a.const - b.const;
    }
    return compareStrings(String(a.const), String(b.const));
  }

  return compareStrings(JSON.stringify(a), JSON.stringify(b));
}
