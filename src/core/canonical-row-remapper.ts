import { setColumn } from "./set-column.ts";
import type { CanonicalReadAst } from "./types/canonical-read-ast.ts";

export function adaptCanonicalAstRows(options: {
  readonly leaderRows: readonly unknown[];
  readonly leaderAst: CanonicalReadAst | null;
  readonly leaderMode: "array" | "object";
  readonly followerAst: CanonicalReadAst | null;
  readonly followerMode: "array" | "object";
}): readonly unknown[] {
  const { leaderRows, leaderAst, leaderMode, followerAst, followerMode } = options;
  if (
    !leaderAst ||
    !followerAst ||
    leaderAst.selectAll ||
    followerAst.selectAll ||
    leaderAst.columns.length === 0 ||
    followerAst.columns.length === 0
  ) {
    return leaderRows;
  }

  if (
    leaderMode === followerMode &&
    leaderAst.columns.length === followerAst.columns.length &&
    leaderAst.columns.every(
      (col, idx) =>
        col.columnName === followerAst.columns[idx]?.columnName &&
        col.outputAlias === followerAst.columns[idx].outputAlias,
    )
  ) {
    return leaderRows;
  }

  if (leaderMode === "array") {
    const indexByCol = new Map<string, number>(
      leaderAst.columns.map((col, idx) => [col.columnName, idx]),
    );
    return leaderRows.map((rawRow) => {
      const arr = Array.isArray(rawRow) ? (rawRow as readonly unknown[]) : [];
      if (followerMode === "array") {
        return followerAst.columns.map((fc) => arr[indexByCol.get(fc.columnName) ?? 0]);
      }
      const obj: Record<string, unknown> = {};
      for (const fc of followerAst.columns) {
        setColumn(obj, fc.outputAlias, arr[indexByCol.get(fc.columnName) ?? 0]);
      }
      return obj;
    });
  }

  const aliasByCol = new Map<string, string>(
    leaderAst.columns.map((col) => [col.columnName, col.outputAlias]),
  );
  return leaderRows.map((rawRow) => {
    const rec =
      typeof rawRow === "object" && rawRow !== null
        ? (rawRow as Record<string, unknown>)
        : {};
    if (followerMode === "array") {
      return followerAst.columns.map(
        (fc) => rec[aliasByCol.get(fc.columnName) ?? fc.columnName],
      );
    }
    const obj: Record<string, unknown> = {};
    for (const fc of followerAst.columns) {
      setColumn(obj, fc.outputAlias, rec[aliasByCol.get(fc.columnName) ?? fc.columnName]);
    }
    return obj;
  });
}
