import ts from "typescript";
import {
  databaseOperation,
  isPromiseAll,
  unwrapExpression,
} from "./database-operation.ts";
import { directExpression, isTrustedReturn } from "./replay-annotations.ts";
import { scalarSubstitution } from "./scalar-bindings.ts";
import type { StagePartition } from "./types/stage-partition.ts";

function opaqueCall(raw: ts.Expression): boolean {
  const expr = unwrapExpression(raw);
  if (!ts.isCallExpression(expr)) {
    return true;
  }
  const list = expr.arguments[0];
  if (isPromiseAll(expr) && list && ts.isArrayLiteralExpression(list)) {
    return list.elements.some(opaqueCall);
  }
  return !databaseOperation(expr);
}

function hasOpaqueStep(stmt: ts.Statement, source: ts.SourceFile): boolean {
  const raw = directExpression(stmt);
  if (!raw) {
    return false;
  }
  const expr = unwrapExpression(raw);
  if (ts.isAwaitExpression(expr)) {
    return opaqueCall(expr.expression);
  }
  return ts.isReturnStatement(stmt) && isTrustedReturn(stmt, source) && opaqueCall(expr);
}

function usesSqlParameter(node: ts.Node): boolean {
  return !!scalarSubstitution(node) || !!ts.forEachChild(node, usesSqlParameter);
}

const explanations = {
  "before-write": "JavaScript must evaluate a guard before the write.",
  "after-write": "A guard runs after the write returns.",
  external: "An external barrier runs once outside capture.",
};

export function describeFusionPlan(
  partitions: readonly StagePartition[],
  source: ts.SourceFile,
) {
  let estimatedRoundTrips = 0;
  let opaque = false;
  let scalars = false;
  const details: string[] = [];
  for (const [index, part] of partitions.entries()) {
    let detail: string | undefined;
    if (part.kind === "fused-stage") {
      estimatedRoundTrips += 1;
      scalars ||= part.statements.some(usesSqlParameter);
      opaque ||= part.statements.some((stmt) => hasOpaqueStep(stmt, source));
      if (partitions[index - 1]?.kind === "fused-stage") {
        detail = "A read after a write needs a fresh snapshot.";
      }
    } else if (part.reason !== "local") {
      detail = explanations[part.reason];
    }
    const first = part.statements[0];
    if (first && detail) {
      const line = source.getLineAndCharacterOfPosition(first.getStart(source)).line + 1;
      details.push("Line " + String(line) + " — " + detail);
    }
  }
  const summary =
    estimatedRoundTrips === 0
      ? "No database stages required."
      : estimatedRoundTrips === 1
        ? "One database stage planned."
        : String(estimatedRoundTrips) + " database stages planned.";
  if (scalars) {
    details.push("SQL computes a bound parameter from earlier rows in the same trip.");
  }
  if (opaque) {
    details.push(
      "A replayable helper may issue no SQL. Verify the actual count with session metrics.",
    );
  }
  return { estimatedRoundTrips, reason: [summary, ...details].join(" ") };
}
