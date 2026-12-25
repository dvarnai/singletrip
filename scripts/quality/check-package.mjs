import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const consumer = mkdtempSync(join(tmpdir(), "singletrip-consumer-"));
const npm = process.env.npm_execpath;

function run(args, cwd = consumer) {
  execFileSync(process.execPath, args, { cwd, stdio: "inherit" });
}

function installPackage() {
  run([npm, "pack", "--silent", "--pack-destination", consumer], root);
  const archive = readdirSync(consumer).find((name) => name.endsWith(".tgz"));
  if (!archive) {
    throw new Error("npm pack did not produce an archive.");
  }

  // Seed the consumer with only the locked production dependencies. This keeps
  // npm install offline without relying on a populated cache or symlink support.
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  for (const [location, pkg] of Object.entries(lock.packages)) {
    if (!location || pkg.dev || pkg.devOptional) {
      continue;
    }
    if (pkg.optional && !existsSync(join(root, location))) {
      continue;
    }
    cpSync(join(root, location), join(consumer, location), { recursive: true });
  }
  // Keep the tarball relative to package.json. An absolute file URL can leave
  // escaped characters such as %23 in npm's path to the temporary directory.
  const dependencies = { singletrip: `file:./${archive}` };
  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({ private: true, type: "module", dependencies }),
  );
  run([npm, "install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"]);
}

function example(doc, marker) {
  const file = join(consumer, "node_modules", "singletrip", doc);
  const markdown = readFileSync(file, "utf8").replaceAll("\r\n", "\n");
  const matches = [...markdown.matchAll(/^```ts\n([\s\S]*?)^```$/gmu)]
    .map((match) => match[1])
    .filter((code) => code.includes(marker));
  if (matches.length !== 1) {
    throw new Error(`Expected one TypeScript example containing "${marker}" in ${doc}.`);
  }
  return matches[0];
}

function prepareExamples() {
  // Compile the packaged snippets. Supply just the surrounding application
  // bindings for examples that assume an existing database or schema.
  const modules = {
    inputChoice: example("docs/cross-await-fusion.md", "function listTasks("),
    inputBatch: example("docs/cross-await-fusion.md", "function byId("),
    readChoice: example("docs/cross-await-fusion.md", "function taskList("),
    relations: example("docs/cross-await-fusion.md", "export const newestTasks ="),
    insertTasks: example("docs/mutations-and-guarded-ctes.md", "function insertTasks("),
    guardedReads: example("docs/auth-and-middleware.md", "function loadWorkspace("),
    automaticGuard: example(
      "docs/mutations-and-guarded-ctes.md",
      "function renameOrganization(",
    ),
    snapshot: example("docs/eliminating-waterfalls.md", "function adjustStock("),
    dealPage: example("docs/eliminating-waterfalls.md", "function loadDealPage("),
    dealTitles: example("docs/eliminating-waterfalls.md", "function dealTitles("),
    closeDeal: example("docs/eliminating-waterfalls.md", "function closeDeal("),
    reviewDeal: example("docs/eliminating-waterfalls.md", "function reviewDeal("),
    independentWrites: example(
      "docs/eliminating-waterfalls.md",
      "function recordEvents(",
    ),
    repository: example("docs/semantic-contract.md", "function findInvoice("),
    inspector: example("docs/debugging-and-sourcemaps.md", "function inspectProjects("),
    quickstart: example("README.md", "export async function summary("),
    raw: example("docs/cross-await-fusion.md", "export async function loadProjectTeam("),
    reserve: example(
      ".agents/skills/singletrip-fusion/SKILL.md",
      "function reserveStock(",
    ),
    allowance: [
      'declare const session: import("singletrip/pg").PgSingleTripSession;',
      "declare const id: string;",
      example("docs/semantic-contract.md", "const [approved, unrelated]"),
    ].join("\n"),
    auth: example("docs/auth-and-middleware.md", "export function guardFailureResponse("),
    projects: example("docs/client-side-ids.md", "export const projects ="),
    worker: [
      'import { projects } from "./projects.mjs";',
      "const schema = { projects };",
      example("docs/cloudflare-hyperdrive.md", "export function openAppSession("),
    ].join("\n"),
    debit: [
      'declare const pool: import("pg").Pool;',
      "declare const orgId: string;",
      example("docs/batch-query-optimizer.md", "const schemaMetadata ="),
      example(
        "docs/mutations-and-guarded-ctes.md",
        "const outcome = await pgSession.mutate(",
      ),
      "if (outcome.ok) {",
      "  const rows: readonly { id: string; credits: number }[] = outcome.results.debit;",
      "}",
    ].join("\n"),
  };
  assert.equal(
    example("README.md", "function renameOrganization("),
    modules.automaticGuard,
    "Keep the README guarded write aligned with the tested mutation guide example.",
  );
  const tested = readFileSync(
    join(root, "tests/integration/fusion-examples.test.ts"),
    "utf8",
  ).replaceAll("\r\n", "\n");
  for (const source of [modules.raw, modules.reserve]) {
    const body = source.slice(source.indexOf("export async function")).trim();
    assert.ok(
      tested.includes(body),
      "Keep the packaged raw SQL examples aligned with their PostgreSQL tests.",
    );
  }
  for (const [name, code] of Object.entries(modules)) {
    writeFileSync(join(consumer, `${name}.mts`), code);
  }
}

function checkFusedExamples() {
  const snippets = [
    example("docs/cross-await-fusion.md", "export async function loadProjectTeam("),
    example("docs/cross-await-fusion.md", "async function kyselyDebitWithDirective("),
    example("docs/mutations-and-guarded-ctes.md", "function insertTasks("),
    example(".agents/skills/singletrip-fusion/SKILL.md", "function reserveStock("),
    ...[
      "class DealCheckoutService",
      "class ReservationWorkflow",
      "function debitForRoute(",
      "function loadLabel(",
      "function countRows(",
      "function renameDeal(",
      "function listTasks(",
      "function byId(",
      "function taskList(",
    ].map((marker) => example("docs/cross-await-fusion.md", marker)),
  ];
  writeFileSync(join(consumer, "examples.json"), JSON.stringify(snippets));
  run([
    "--input-type=module",
    "--eval",
    [
      'import { readFileSync } from "node:fs";',
      'import { analyzeSingleTripFusion, transformSingleTripFused } from "singletrip/compiler";',
      'import assert from "node:assert/strict";',
      'for (const source of JSON.parse(readFileSync("examples.json", "utf8"))) {',
      "  const { code, transformed, report } = transformSingleTripFused(source);",
      "  assert.deepEqual(report, analyzeSingleTripFusion(source));",
      '  assert.ok(report.some(entry => entry.status === "fused" && entry.estimatedRoundTrips > 0));',
      '  if (!transformed || !code.includes("__stExecFuse(")) throw new Error("Missing documented fused plan");',
      "}",
    ].join("\n"),
  ]);
  return snippets.length;
}

function checkPackedSkills() {
  const installed = join(consumer, "node_modules", "singletrip");
  const skill = join(installed, ".agents", "skills", "singletrip-debug");
  const refactor = join(installed, ".agents", "skills", "singletrip-refactor");
  assert.ok(existsSync(join(refactor, "SKILL.md")));
  assert.ok(existsSync(join(refactor, "agents", "openai.yaml")));
  assert.ok(existsSync(join(installed, "compiler-contracts.json")));
  assert.match(readFileSync(join(skill, "SKILL.md"), "utf8"), /inspect-fused\.mjs/u);
  assert.match(
    readFileSync(join(skill, "references", "error-playbook.md"), "utf8"),
    /UnfusableBarrierError/u,
  );
  const inspector = join(skill, "scripts", "inspect-fused.mjs");
  const inspect = (statement) => {
    const source = [
      'import type { PgSingleTripSession } from "singletrip/pg";',
      "export async function load(session: PgSingleTripSession) {",
      '  "use singletrip";',
      "  " + statement,
      "}",
    ].join("\n");
    writeFileSync(join(consumer, "inspect.ts"), source);
    return spawnSync(process.execPath, [inspector, "inspect.ts"], {
      cwd: consumer,
      encoding: "utf8",
    });
  };
  const compiled = inspect('return session.db.query("SELECT 1");');
  assert.equal(compiled.status, 0, compiled.stderr);
  assert.match(compiled.stdout, /__stExecFuse\(/u);
  assert.match(compiled.stdout, /orig L4:\d+.*session\.db\.query/u);
  const rejected = inspect("return sendReceipt();");
  assert.equal(rejected.status, 2, rejected.stderr);
  assert.match(rejected.stderr, /UnfusableBarrierError: .*inspect\.ts:4/u);
}

function checkConsumer() {
  prepareExamples();
  for (const file of [
    "entrypoints.mts",
    "decorated-repository.mts",
    "decorated-workflow.mts",
    "pg-plans.mts",
    "application.mts",
    "routers.mts",
    "drizzle.mts",
  ]) {
    copyFileSync(join(import.meta.dirname, "consumer", file), join(consumer, file));
  }
  const tsc = [
    join(root, "node_modules/typescript/bin/tsc"),
    "--strict",
    "--noUncheckedIndexedAccess",
    "--exactOptionalPropertyTypes",
    "--noImplicitOverride",
    "--target",
    "ES2023",
    "--module",
    "NodeNext",
  ];
  // Check application code before installing either optional peer. The compiler
  // executable runs from the checkout, outside the consumer's resolution paths.
  run([
    ...tsc,
    "application.mts",
    "routers.mts",
    "dealPage.mts",
    "dealTitles.mts",
    "closeDeal.mts",
    "reviewDeal.mts",
    "debit.mts",
    "allowance.mts",
    "raw.mts",
    "reserve.mts",
    "inputChoice.mts",
    "inputBatch.mts",
    "readChoice.mts",
    "relations.mts",
    "insertTasks.mts",
  ]);
  run(["application.mjs"]);
  run(["routers.mjs"]);
  for (const peer of ["typescript", "drizzle-orm"]) {
    const location = join("node_modules", peer);
    cpSync(join(root, location), join(consumer, location), { recursive: true });
  }
  checkPackedSkills();
  const fusionExamples = checkFusedExamples();
  run([
    ...tsc,
    "--noEmit",
    "--allowImportingTsExtensions",
    "entrypoints.mts",
    "decorated-workflow.mts",
    "pg-plans.mts",
  ]);
  // Drizzle's declarations also reference unrelated optional database drivers.
  run([...tsc, "--skipLibCheck", "drizzle.mts"]);
  run(["--import", "singletrip/register", "entrypoints.mts"]);
  run(["--import", "singletrip/register", "decorated-workflow.mts"]);
  run(["--import", "singletrip/register", "pg-plans.mts"]);
  run(["drizzle.mjs"]);
  return { fusionExamples };
}

try {
  installPackage();
  const { fusionExamples } = checkConsumer();
  console.log(
    `Verified nine packed entrypoints, Stage 3 decorators across modules, PostgreSQL helpers, input branches and batches, the debug inspector, application contracts, packaged TypeScript examples and ${fusionExamples} fusion examples.`,
  );
} finally {
  rmSync(consumer, { recursive: true, force: true, maxRetries: 3 });
}
