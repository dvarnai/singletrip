import type { MutationStepSpec } from "../../core/types/mutation-step-spec.ts";
import type { ReadBatchItem } from "../../core/types/read-batch-item.ts";
import { PgWriteTokens, rejectIndependentWrite } from "./pg-write-tokens.ts";

const parameterTypes = new Set([
  "uuid",
  "text",
  "int",
  "integer",
  "int4",
  "bigint",
  "int8",
  "bool",
  "boolean",
  "numeric",
]);
const comparisons = new Set(["=", "<>", "!=", ">", "<", ">=", "<="]);
const writeKinds = new Set(["insert", "update", "delete"]);

function targetName(tokens: PgWriteTokens) {
  const first = tokens.identifier();
  return tokens.take(".")
    ? { schema: first, table: tokens.identifier() }
    : { schema: "", table: first };
}

function reference(tokens: PgWriteTokens, allowStar = false) {
  const field = () => (allowStar && tokens.take("*") ? null : tokens.identifier());
  const first = field();
  if (first === null || !tokens.take(".")) {
    return { schema: "", table: "", name: first };
  }
  const second = field();
  if (second === null || !tokens.take(".")) {
    return { schema: "", table: first, name: second };
  }
  return { schema: first, table: second, name: field() };
}

function checkQualifier(
  qualifier: ReturnType<typeof targetName>,
  target: ReturnType<typeof targetName>,
) {
  if (
    (qualifier.table && qualifier.table !== target.table) ||
    (qualifier.schema && qualifier.schema !== target.schema)
  ) {
    rejectIndependentWrite("column must belong to the target table");
  }
}

function column(tokens: PgWriteTokens, target: ReturnType<typeof targetName>) {
  const ref = reference(tokens);
  checkQualifier(ref, target);
  return ref.name;
}

function scalar(tokens: PgWriteTokens, numeric = false): boolean {
  const token = tokens.current;
  if (token.startsWith("$")) {
    tokens.take(token);
    if (tokens.take("::")) {
      if (!parameterTypes.has(tokens.current)) {
        rejectIndependentWrite("unsupported parameter cast");
      }
      tokens.take(tokens.current);
    }
    return true;
  }
  if (/^[0-9]/u.test(token)) {
    return tokens.take(token);
  }
  if (tokens.take("-")) {
    if (!/^[0-9]/u.test(tokens.current)) {
      rejectIndependentWrite("expected a negative number");
    }
    return tokens.take(tokens.current);
  }
  return (
    !numeric &&
    ((token.startsWith("'") && tokens.take(token)) ||
      tokens.take("true") ||
      tokens.take("false") ||
      tokens.take("null"))
  );
}

function distinctColumn(tokens: PgWriteTokens, seen: Set<string>) {
  const name = tokens.identifier();
  if (seen.has(name)) {
    rejectIndependentWrite("duplicate write column");
  }
  seen.add(name);
  return name;
}

function insertValues(tokens: PgWriteTokens) {
  const columns = new Set<string>();
  tokens.require("(");
  do {
    distinctColumn(tokens, columns);
  } while (tokens.take(","));
  tokens.require(")");
  tokens.require("values");
  do {
    tokens.require("(");
    let count = 0;
    do {
      if (!tokens.take("default") && !scalar(tokens)) {
        rejectIndependentWrite("VALUES requires parameters, literals or DEFAULT");
      }
      count++;
    } while (tokens.take(","));
    tokens.require(")");
    if (count !== columns.size) {
      rejectIndependentWrite("each VALUES row must match the column count");
    }
  } while (tokens.take(","));
}

function assignments(tokens: PgWriteTokens, target: ReturnType<typeof targetName>) {
  const seen = new Set<string>();
  tokens.require("set");
  do {
    const name = distinctColumn(tokens, seen);
    tokens.require("=");
    if (!tokens.take("default") && !scalar(tokens)) {
      if (
        column(tokens, target) !== name ||
        !(tokens.take("+") || tokens.take("-")) ||
        !scalar(tokens, true)
      ) {
        rejectIndependentWrite("expected a simple assignment or increment");
      }
    }
  } while (tokens.take(","));
}

function conditions(
  tokens: PgWriteTokens,
  target: ReturnType<typeof targetName>,
  depth = 0,
) {
  if (depth > 16) {
    rejectIndependentWrite("use at most 16 nested WHERE groups");
  }
  do {
    if (tokens.take("(")) {
      conditions(tokens, target, depth + 1);
      tokens.require(")");
    } else {
      column(tokens, target);
      if (tokens.take("is")) {
        tokens.take("not");
        tokens.require("null");
      } else {
        if (!comparisons.has(tokens.current)) {
          rejectIndependentWrite("expected a simple WHERE comparison");
        }
        tokens.take(tokens.current);
        if (!scalar(tokens)) {
          rejectIndependentWrite("compare a target column to a parameter or literal");
        }
      }
    }
  } while (tokens.take("and"));
}

// A SELECT projection precedes its table. Retain one common qualifier and
// verify it against FROM once known. RETURNING uses the same grammar.
function projection(tokens: PgWriteTokens) {
  const qualifier = { schema: "", table: "" };
  let count = 0;
  let literal = true;
  do {
    count++;
    if (!tokens.take("1")) {
      literal = false;
      const ref = reference(tokens, true);
      qualifier.table ||= ref.table;
      qualifier.schema ||= ref.schema;
      checkQualifier(ref, qualifier);
      if (ref.name === null) {
        if (count > 1) {
          rejectIndependentWrite("use the wildcard projection on its own");
        }
        break;
      }
    }
    if (tokens.take("as")) {
      tokens.identifier();
    }
  } while (tokens.take(","));
  return { qualifier, singleLiteral: literal && count === 1 };
}

function parseStep(step: MutationStepSpec) {
  const tokens = new PgWriteTokens(step.unguardedQuery);
  if (!writeKinds.has(tokens.current) || !tokens.take(step.kind)) {
    rejectIndependentWrite("expected a matching INSERT, UPDATE or DELETE");
  }
  if (step.kind === "insert") {
    tokens.require("into");
  } else if (step.kind === "delete") {
    tokens.require("from");
  }
  const target = targetName(tokens);
  if (step.kind === "insert") {
    insertValues(tokens);
  } else {
    if (step.kind === "update") {
      assignments(tokens, target);
    }
    tokens.require("where");
    conditions(tokens, target);
  }
  const returning = tokens.take("returning");
  if (returning !== step.hasReturning) {
    rejectIndependentWrite("RETURNING must match the result mode");
  }
  if (returning) {
    checkQualifier(projection(tokens).qualifier, target);
  }
  tokens.finish();
  return target;
}

function addParameters(total: number, params: readonly unknown[]): number {
  const count = total + params.length;
  if (count > 65_535) {
    rejectIndependentWrite("at most 65535 parameters across all statements");
  }
  for (let i = 0; i < params.length; i++) {
    if (!Object.hasOwn(params, i)) {
      rejectIndependentWrite("supply a dense list of parameters");
    }
  }
  return count;
}

function parseSnapshotRead(read: ReadBatchItem): void {
  const tokens = new PgWriteTokens(read.payload);
  tokens.require("select");
  const selected = projection(tokens);
  if (tokens.take("from")) {
    const target = targetName(tokens);
    checkQualifier(selected.qualifier, target);
    if (tokens.take("where")) {
      conditions(tokens, target);
    }
  } else if (!selected.singleLiteral) {
    rejectIndependentWrite("only SELECT 1 can omit the target table");
  }
  if (tokens.take("limit")) {
    if (!/^(?:[0-9]+|\$[1-9][0-9]*)$/u.test(tokens.current)) {
      rejectIndependentWrite("LIMIT requires an integer or parameter");
    }
    tokens.take(tokens.current);
  }
  tokens.finish();
}

/** Call alongside assertIndependentPgWrites. These reads explicitly observe
 * the pre-write snapshot, so reading a table that is being changed is valid. */
export function assertPgSnapshotReads(
  reads: readonly ReadBatchItem[],
  steps: readonly MutationStepSpec[],
): void {
  let count = 0;
  for (const step of steps) {
    count = addParameters(count, step.unguardedQuery.params);
  }
  for (const read of reads) {
    count = addParameters(count, read.payload.params);
    parseSnapshotRead(read);
  }
}

/** Validate direct unguarded driver writes only. The caller still owns schema
 * effects such as triggers, defaults, partitions and foreign keys. */
export function assertIndependentPgWrites(steps: readonly MutationStepSpec[]): void {
  const targets = new Map<
    string,
    { allInserts: boolean; schemas: Map<string, boolean> }
  >();
  let count = 0;
  for (const step of steps) {
    count = addParameters(count, step.unguardedQuery.params);
    const target = parseStep(step);
    // search_path can bind an unqualified reference to any schema. pg_temp
    // is an alias for the connection's actual temporary schema.
    const schema = target.schema === "pg_temp" ? "" : target.schema;
    const insert = step.kind === "insert";
    const previous = targets.get(target.table);
    if (!previous) {
      targets.set(target.table, {
        allInserts: insert,
        schemas: new Map([[schema, insert]]),
      });
      continue;
    }
    const overlaps = !schema || previous.schemas.has("") || previous.schemas.has(schema);
    const onlyInserts = schema
      ? previous.schemas.get("") !== false && previous.schemas.get(schema) !== false
      : previous.allInserts;
    if (overlaps && (!insert || !onlyInserts)) {
      rejectIndependentWrite("only plain inserts may share a target table");
    }
    previous.schemas.set(schema, insert);
    previous.allInserts &&= insert;
  }
}
