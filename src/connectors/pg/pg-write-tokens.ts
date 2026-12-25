import { UnsupportedCapabilityError } from "../../core/errors/unsupported-capability-error.ts";
import type { CompiledQueryPayload } from "../../core/types/compiled-query-payload.ts";
import { scanQuotedOrCommentToken } from "./pg-sql-scanner.ts";

export function rejectIndependentWrite(reason: string): never {
  throw new UnsupportedCapabilityError(
    "postgresql",
    "automatic context guards, independent writes and snapshot reads — " + reason,
  );
}

// Reject special SQL values and syntax in identifier positions. Quoted versions
// are actual identifiers. Other expressions never enter the grammar.
const keywords = new Set(
  (
    "all and any array as between by call case cast check collate conflict constraint " +
    "default delete distinct do else end except exists false fetch for from " +
    "group having in insert intersect into is join lateral limit localtime localtimestamp " +
    "merge new not null offset old on only or order over overriding recursive returning " +
    "select session_user set some system_user table then true union update user using values when where with"
  ).split(" "),
);
const utf8 = new TextEncoder();

function quotedToken(raw: string): string {
  const quote = raw.charAt(0);
  if (
    (quote !== '"' && quote !== "'") ||
    raw.length < 2 ||
    !raw.endsWith(quote) ||
    raw
      .slice(1, -1)
      .replaceAll(quote + quote, "")
      .includes(quote) ||
    (quote === "'" && raw.includes("\\"))
  ) {
    rejectIndependentWrite("use double-quoted identifiers and plain string literals");
  }
  return raw;
}

/** One-token lookahead. Consume every character, including a possible final
 * semicolon. Never strip comments or skip unrecognized syntax. */
export class PgWriteTokens {
  private readonly sql: string;
  private readonly count: number;
  private readonly references = new Set<number>();
  private readonly token =
    /[a-zA-Z_][a-zA-Z_0-9]*|\$[1-9][0-9]*|[0-9]+(?:\.[0-9]+)?|<=|>=|<>|!=|::|[(),.;*+=<>-]/uy;
  private readonly readExpressions: boolean;
  private index = 0;
  private start = 0;
  private next: string;

  public constructor(payload: CompiledQueryPayload, mode?: "guarded-select") {
    this.sql = payload.sql;
    this.count = payload.params.length;
    this.readExpressions = mode === "guarded-select";
    if (this.sql.includes("\0") || /[\uD800-\uDFFF]/u.test(this.sql)) {
      rejectIndependentWrite("invalid PostgreSQL text");
    }
    this.next = this.scan();
  }

  private expressionToken(): string {
    // Keep write and snapshot grammars unchanged. In ordinary SELECTs,
    // consume operators one character at a time so they cannot hide a
    // comment. A bare ampersand could introduce U& Unicode escapes.
    const ch = this.sql.charAt(this.index++);
    if (ch === "&" && this.sql.charAt(this.index) === "&") {
      this.index++;
      return "&&";
    }
    if ("[]/%|^@?#~!".includes(ch)) {
      return ch;
    }
    rejectIndependentWrite("unsupported SELECT token");
  }

  private scan(): string {
    while (/[ \t\r\n\f]/u.test(this.sql.charAt(this.index))) {
      this.index++;
    }
    const start = this.index;
    this.start = start;
    if (start === this.sql.length) {
      return "";
    }
    const quoted = scanQuotedOrCommentToken(this.sql, start);
    if (quoted) {
      if (quoted.kind === "comment") {
        rejectIndependentWrite("comments are unsupported");
      }
      this.index = quoted.end;
      return quotedToken(this.sql.slice(start, this.index));
    }
    this.token.lastIndex = start;
    const raw = this.token.exec(this.sql)?.[0];
    if (!raw) {
      if (this.readExpressions) {
        return this.expressionToken();
      }
      rejectIndependentWrite("unsupported SQL token");
    }
    this.index = this.token.lastIndex;
    if (
      this.readExpressions &&
      /^[bBxXnN]$/u.test(raw) &&
      this.sql.charAt(this.index) === "'"
    ) {
      rejectIndependentWrite("use plain string literals");
    }
    if (/^[a-zA-Z_$0-9]/u.test(raw) && /[a-zA-Z_$]/u.test(this.sql.charAt(this.index))) {
      rejectIndependentWrite("ambiguous token or placeholder");
    }
    if (raw.startsWith("$")) {
      const position = Number(raw.slice(1));
      if (position > this.count) {
        rejectIndependentWrite("placeholder has no corresponding parameter");
      }
      this.references.add(position);
    }
    return raw.toLowerCase();
  }

  public get current(): string {
    return this.next;
  }

  public get position(): number {
    return this.start;
  }

  public take(token: string): boolean {
    if (this.next !== token) {
      return false;
    }
    this.next = this.scan();
    return true;
  }

  public require(token: string): void {
    if (!this.take(token)) {
      rejectIndependentWrite("expected " + token);
    }
  }

  public identifier(): string {
    const token = this.next;
    const quoted = token.startsWith('"');
    if (
      !quoted &&
      (!/^[a-z_]/u.test(token) || token.startsWith("current_") || keywords.has(token))
    ) {
      rejectIndependentWrite("expected a simple identifier");
    }
    const name = quoted ? token.slice(1, -1).replaceAll('""', '"') : token;
    if (!name.length || utf8.encode(name).length > 63 || name.startsWith("_st_")) {
      rejectIndependentWrite(
        "identifiers must be 1–63 UTF-8 bytes and avoid the _st_ prefix",
      );
    }
    this.next = this.scan();
    return name;
  }

  public finish(): void {
    this.take(";");
    if (this.next !== "") {
      rejectIndependentWrite("expected one statement without extra clauses");
    }
    if (this.references.size !== this.count) {
      rejectIndependentWrite("placeholder numbering must cover all parameters");
    }
  }
}
