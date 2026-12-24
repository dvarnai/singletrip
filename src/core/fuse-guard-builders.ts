import { extractCteStepId, isCteColumnToken } from "./symbolic-cte-proxy.ts";
import type { FuseComparisonOperator } from "./types/fuse-comparison-operator.ts";
import type { FuseGuardAst } from "./types/fuse-guard-ast.ts";
import type { FuseOperand } from "./types/fuse-operand.ts";

function toOperand(value: unknown): FuseOperand {
  if (isCteColumnToken(value)) {
    return { kind: "column", token: value };
  }
  return { kind: "value", value };
}

function evalJsComparison(
  left: unknown,
  operator: FuseComparisonOperator,
  right: unknown,
): boolean {
  switch (operator) {
    case "=":
      return left === right;
    case "<>":
      return left !== right;
    case "<":
      return (left as number) < (right as number);
    case "<=":
      return (left as number) <= (right as number);
    case ">":
      return (left as number) > (right as number);
    case ">=":
      return (left as number) >= (right as number);
  }
}

export const fuseGuard = {
  exists(target: unknown): FuseGuardAst {
    if (isCteColumnToken(target)) {
      return { kind: "isNotNull", token: target };
    }
    const stepId = extractCteStepId(target);
    if (stepId) {
      return { kind: "exists", stepId };
    }
    return { kind: "constant", value: Boolean(target) };
  },

  notExists(target: unknown): FuseGuardAst {
    if (isCteColumnToken(target)) {
      return { kind: "isNull", token: target };
    }
    const stepId = extractCteStepId(target);
    if (stepId) {
      return { kind: "notExists", stepId };
    }
    return { kind: "constant", value: !target };
  },

  isTrue(target: unknown): FuseGuardAst {
    if (isCteColumnToken(target)) {
      return { kind: "isTrue", token: target };
    }
    const stepId = extractCteStepId(target);
    if (stepId) {
      return { kind: "exists", stepId };
    }
    return { kind: "constant", value: Boolean(target) };
  },

  isNotTrue(target: unknown): FuseGuardAst {
    if (isCteColumnToken(target)) {
      return { kind: "isNotTrue", token: target };
    }
    const stepId = extractCteStepId(target);
    if (stepId) {
      return { kind: "notExists", stepId };
    }
    return { kind: "constant", value: !target };
  },

  isNull(target: unknown): FuseGuardAst {
    if (isCteColumnToken(target)) {
      return { kind: "isNull", token: target };
    }
    const stepId = extractCteStepId(target);
    if (stepId) {
      return { kind: "notExists", stepId };
    }
    return { kind: "constant", value: target === null || target === undefined };
  },

  isNotNull(target: unknown): FuseGuardAst {
    if (isCteColumnToken(target)) {
      return { kind: "isNotNull", token: target };
    }
    const stepId = extractCteStepId(target);
    if (stepId) {
      return { kind: "exists", stepId };
    }
    return { kind: "constant", value: target !== null && target !== undefined };
  },

  compare(left: unknown, operator: FuseComparisonOperator, right: unknown): FuseGuardAst {
    if ((right === null || right === undefined) && operator === "=") {
      return fuseGuard.isNull(left);
    }
    if ((right === null || right === undefined) && operator === "<>") {
      return fuseGuard.isNotNull(left);
    }
    if ((left === null || left === undefined) && operator === "=") {
      return fuseGuard.isNull(right);
    }
    if ((left === null || left === undefined) && operator === "<>") {
      return fuseGuard.isNotNull(right);
    }

    const leftStep = extractCteStepId(left);
    const rightStep = extractCteStepId(right);
    if (!isCteColumnToken(left) && !isCteColumnToken(right)) {
      if (leftStep && !rightStep) {
        return right === null || right === undefined
          ? operator === "="
            ? { kind: "notExists", stepId: leftStep }
            : { kind: "exists", stepId: leftStep }
          : { kind: "exists", stepId: leftStep };
      }
      return {
        kind: "constant",
        value: evalJsComparison(left, operator, right),
      };
    }

    return {
      kind: "compare",
      left: toOperand(left),
      operator,
      right: toOperand(right),
    };
  },

  inList(candidate: unknown, values: readonly unknown[], negated = false): FuseGuardAst {
    if (isCteColumnToken(candidate)) {
      return {
        kind: "inList",
        token: candidate,
        values,
        ...(negated ? { negated: true } : {}),
      };
    }
    const included = values.includes(candidate);
    return { kind: "constant", value: negated ? !included : included };
  },

  and(items: readonly FuseGuardAst[]): FuseGuardAst {
    if (items.length === 0) {
      return { kind: "constant", value: true };
    }
    if (items.length === 1 && items[0]) {
      return items[0];
    }
    return { kind: "and", items };
  },

  or(items: readonly FuseGuardAst[]): FuseGuardAst {
    if (items.length === 0) {
      return { kind: "constant", value: false };
    }
    if (items.length === 1 && items[0]) {
      return items[0];
    }
    return { kind: "or", items };
  },

  not(item: FuseGuardAst): FuseGuardAst {
    return { kind: "not", item };
  },
};
