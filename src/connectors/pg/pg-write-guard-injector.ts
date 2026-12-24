import { UnsupportedCapabilityError } from "../../core/errors/unsupported-capability-error.ts";
import { stripTrailingSemicolon } from "./pg-parameter-rewriter.ts";
import { scanTopLevelKeywords, splitTopLevelItems } from "./pg-sql-scanner.ts";
import type { TopLevelKeywordToken } from "./types/top-level-keyword-token.ts";

function unwrapParens(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("(") && trimmed.endsWith(")")) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function injectIntoUpdateOrDelete(
  cleanSql: string,
  tokens: readonly TopLevelKeywordToken[],
  guardPredicateSql: string,
): string {
  const whereToken = tokens.find((tok) => tok.word === "WHERE");
  const returningToken = tokens.find((tok) => tok.word === "RETURNING");

  if (whereToken) {
    const condStart = whereToken.end;
    const condEnd = returningToken ? returningToken.start : cleanSql.length;
    const existingCond = cleanSql.slice(condStart, condEnd).trim();
    const prefix = cleanSql.slice(0, whereToken.start);
    const suffix = returningToken ? ` ${cleanSql.slice(returningToken.start)}` : "";
    return `${prefix}WHERE (${existingCond}) AND ${guardPredicateSql}${suffix}`;
  }

  if (returningToken) {
    const prefix = cleanSql.slice(0, returningToken.start).trimEnd();
    const suffix = cleanSql.slice(returningToken.start);
    return `${prefix} WHERE ${guardPredicateSql} ${suffix}`;
  }

  return `${cleanSql} WHERE ${guardPredicateSql}`;
}

// A UNION of untyped bind parameters resolves to text before the INSERT can
// infer uuid, integer, etc. For a fully quoted, parameter-only bulk statement,
// supply target types with a dummy VALUES tuple and always filter it out.
// The composite type requires no schema query and reads no table rows.
function guardedBulkValues(
  header: string,
  tuples: readonly (readonly string[])[],
  predicate: string,
): string | undefined {
  if (tuples.length < 2) {
    return undefined;
  }
  const parsed =
    /^INSERT INTO ("(?:[^"]|"")+"(?:\."(?:[^"]|"")+")?) \(([\s\S]+)\)$/u.exec(header);
  const source = parsed?.[1];
  if (!source || !parsed[2]) {
    return undefined;
  }
  const names = splitTopLevelItems(parsed[2]);
  if (
    names.some((name) => !/^"(?:[^"]|"")+"$/u.test(name)) ||
    tuples.some(
      (row) =>
        row.length !== names.length || row.some((field) => !/^\$\d+$/u.test(field)),
    )
  ) {
    return undefined;
  }
  const markers = names.map((name) => `(NULL::${source}).${name}`);
  const projection = names.map((_, i) => "column" + String(2 + i));
  const values = tuples.map((row) => "(TRUE, " + row.join(", ") + ")");
  return `${header} SELECT ${projection.join(", ")} FROM (VALUES (FALSE, ${markers.join(", ")}), ${values.join(", ")}) AS "_st_values" WHERE column1 AND (${predicate})`;
}

function injectIntoInsertValues(
  cleanSql: string,
  valuesToken: TopLevelKeywordToken,
  tokens: readonly TopLevelKeywordToken[],
  guardPredicateSql: string,
): string {
  const afterValuesToken = tokens.find(
    (tok) =>
      tok.start > valuesToken.start && (tok.word === "ON" || tok.word === "RETURNING"),
  );
  const valuesEnd = afterValuesToken ? afterValuesToken.start : cleanSql.length;
  const headerPart = cleanSql.slice(0, valuesToken.start).trimEnd();
  const valuesSegment = cleanSql.slice(valuesToken.end, valuesEnd).trim();
  const tailPart = afterValuesToken ? ` ${cleanSql.slice(afterValuesToken.start)}` : "";

  const rawRowTuples = splitTopLevelItems(valuesSegment).map((tuple) =>
    splitTopLevelItems(unwrapParens(tuple)),
  );
  if (rawRowTuples.length === 0) {
    throw new UnsupportedCapabilityError(
      "postgresql",
      "guarded INSERT with empty VALUES",
    );
  }

  const bulk = guardedBulkValues(headerPart, rawRowTuples, guardPredicateSql);
  if (bulk) {
    return bulk + tailPart;
  }
  let insertTarget = headerPart;
  let columnNames: readonly string[] | undefined;
  const lastParenClose = headerPart.lastIndexOf(")");
  if (lastParenClose === headerPart.length - 1) {
    let depth = 0;
    for (let idx = lastParenClose; idx >= 0; idx -= 1) {
      if (headerPart[idx] === ")") {
        depth += 1;
      } else if (headerPart[idx] === "(") {
        depth -= 1;
        if (depth === 0) {
          insertTarget = headerPart.slice(0, idx).trimEnd();
          columnNames = splitTopLevelItems(headerPart.slice(idx + 1, lastParenClose));
          break;
        }
      }
    }
  }

  const firstTuple = rawRowTuples[0] ?? [];
  const keptIndices: number[] = [];
  for (let colIdx = 0; colIdx < firstTuple.length; colIdx += 1) {
    const defaultCount = rawRowTuples.filter((tuple) =>
      /^default$/iu.test((tuple[colIdx] ?? "").trim()),
    ).length;
    if (defaultCount === rawRowTuples.length) {
      continue;
    }
    if (defaultCount > 0) {
      throw new UnsupportedCapabilityError(
        "postgresql",
        "guarded multi-row INSERT mixing DEFAULT and explicit values in the same column",
      );
    }
    keptIndices.push(colIdx);
  }

  if (keptIndices.length === 0) {
    const selectAllDefault = rawRowTuples
      .map(() => `SELECT WHERE ${guardPredicateSql}`)
      .join(" UNION ALL ");
    return `${insertTarget} ${selectAllDefault}${tailPart}`;
  }

  const filteredHeader = columnNames
    ? `${insertTarget} (${keptIndices.map((idx) => columnNames[idx] ?? "").join(", ")})`
    : headerPart;

  const selectBranches = rawRowTuples.map((tuple) => {
    const exprs = keptIndices.map((idx) => (tuple[idx] ?? "NULL").trim());
    return `SELECT ${exprs.join(", ")} WHERE ${guardPredicateSql}`;
  });

  return `${filteredHeader} ${selectBranches.join(" UNION ALL ")}${tailPart}`;
}

function injectIntoInsertSelect(
  cleanSql: string,
  selectToken: TopLevelKeywordToken,
  tokens: readonly TopLevelKeywordToken[],
  guardPredicateSql: string,
): string {
  const afterSelectToken = tokens.find((tok, idx) => {
    if (tok.start <= selectToken.start) {
      return false;
    }
    if (tok.word === "RETURNING") {
      return true;
    }
    return tok.word === "ON" && tokens[idx + 1]?.word === "CONFLICT";
  });
  const selectEnd = afterSelectToken ? afterSelectToken.start : cleanSql.length;
  const selectCore = cleanSql.slice(selectToken.start, selectEnd).trim();
  const tailPart = afterSelectToken ? ` ${cleanSql.slice(afterSelectToken.start)}` : "";
  return (
    cleanSql.slice(0, selectToken.start) +
    `SELECT * FROM (${selectCore}) AS "_st_ins_src" WHERE ${guardPredicateSql}${tailPart}`
  );
}

export function injectPgWriteGuardPredicate(
  sqlText: string,
  guardPredicateSql: string,
): string {
  const cleanSql = stripTrailingSemicolon(sqlText);
  const tokens = scanTopLevelKeywords(cleanSql);
  const firstVerb = tokens[0]?.word;

  if (firstVerb === "UPDATE" || firstVerb === "DELETE") {
    return injectIntoUpdateOrDelete(cleanSql, tokens, guardPredicateSql);
  }

  if (firstVerb === "INSERT") {
    const valuesIdx = tokens.findIndex((tok) => tok.word === "VALUES");
    const valuesToken = valuesIdx >= 0 ? tokens[valuesIdx] : undefined;
    if (valuesToken) {
      if (valuesIdx > 0 && tokens[valuesIdx - 1]?.word === "DEFAULT") {
        const defaultTok = tokens[valuesIdx - 1];
        const prefix = cleanSql
          .slice(0, defaultTok?.start ?? valuesToken.start)
          .trimEnd();
        const afterValues = cleanSql.slice(valuesToken.end).trim();
        const suffix = afterValues.length > 0 ? ` ${afterValues}` : "";
        return `${prefix} SELECT WHERE ${guardPredicateSql}${suffix}`;
      }
      return injectIntoInsertValues(cleanSql, valuesToken, tokens, guardPredicateSql);
    }
    const selectToken = tokens.find((tok) => tok.word === "SELECT");
    if (selectToken) {
      return injectIntoInsertSelect(cleanSql, selectToken, tokens, guardPredicateSql);
    }
  }

  throw new UnsupportedCapabilityError(
    "postgresql",
    "automatic guard injection for this write statement",
  );
}
