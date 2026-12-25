import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const script = resolve(import.meta.dirname, "../../scripts/quality/audit-complexity.mjs");

function audit(cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8" });
}

async function fixture(action: (directory: string) => void) {
  const directory = await mkdtemp(join(tmpdir(), "complexity-audit-"));
  try {
    await mkdir(join(directory, "src/nested"), { recursive: true });
    await mkdir(join(directory, "tests"));
    // Neither test files nor other extensions in src belong to the production audit.
    await writeFile(join(directory, "tests/example.ts"), "invalid input!");
    await writeFile(join(directory, "src/example.js"), "invalid input!");
    const choose = [
      "// full-line comments are ignored",
      "/* multiple",
      "   lines */",
      "export function choose(input?: { enabled: boolean }, allow = false) {",
      "  // ignored inside the body too",
      "",
      "  if (input?.enabled && allow) {",
      "    return 3;",
      "  }",
      "  return input ? 1 : 0;",
      "}",
      "throw new Error('an audit must never execute input');",
    ].join("\r\n");
    await writeFile(join(directory, "src/nested/z.ts"), choose);
    await writeFile(join(directory, "src/a.ts"), choose);
    await writeFile(
      join(directory, "src/b.ts"),
      [
        "export class Demo {",
        "  active = true;",
        "  public read() { return this.active; }",
        "}",
        "const value = (enabled: boolean) => (",
        "  enabled ? 1 : 0",
        ");",
        "export { value };",
      ].join("\n"),
    );
    action(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe("Production complexity audit", () => {
  it("counts ESLint branches and architecture body lines and ranks tied files by path", async () => {
    await fixture((directory) => {
      const result = audit(directory, "--json", "--top", "3");
      expect(result.status, result.stderr).toBe(0);
      const report: unknown = JSON.parse(result.stdout);
      expect(report).toEqual({
        moduleCount: 3,
        functionCount: 5,
        modules: [
          { file: "src/b.ts", lines: 8, functionCount: 3, maxComplexity: 2 },
          { file: "src/a.ts", lines: 7, functionCount: 1, maxComplexity: 6 },
          { file: "src/nested/z.ts", lines: 7, functionCount: 1, maxComplexity: 6 },
        ],
        functions: [
          ...["src/a.ts", "src/nested/z.ts"].map((file) => ({
            file,
            name: "Function 'choose'",
            complexity: 6,
            lines: 6,
            line: 4,
            column: 8,
          })),
          {
            file: "src/b.ts",
            name: "Arrow function",
            complexity: 2,
            lines: 3,
            line: 5,
            column: 34,
          },
        ],
      });
    });
  });

  it("limits both human-readable rankings without changing the totals", async () => {
    await fixture((directory) => {
      const result = audit(directory, "--top", "1");
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("3 production modules and 5 functions");
      expect(result.stdout).toContain("src/b.ts");
      expect(result.stdout).toContain("Function 'choose' (src/a.ts:4:8)");
      expect(result.stdout).not.toContain("src/nested/z.ts");
    });
  });

  it("reports invalid source instead of emitting a partial ranking", async () => {
    const directory = await mkdtemp(join(tmpdir(), "complexity-audit-"));
    try {
      await mkdir(join(directory, "src"));
      await writeFile(join(directory, "src/broken.ts"), "export function broken(");
      const result = audit(directory, "--json");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("src/broken.ts:1:");
      expect(result.stdout).toBe("");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
