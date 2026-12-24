import { execFile } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

describe("singletrip/register zero-bundler Node --import loader hook", () => {
  it("transforms and executes @fused Stage-3 classes and 'use singletrip' functions directly under plain node --import", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const registerUrl = pathToFileURL(
      path.join(repoRoot, "src/compiler/register.ts"),
    ).href;
    const coreUrl = pathToFileURL(path.join(repoRoot, "src/index.ts")).href;

    const tempScript = path.join(
      os.tmpdir(),
      `singletrip-register-e2e-${String(Date.now())}.ts`,
    );

    const scriptSource = `
      import { SingleTripCoordinator, SingleTripSession, fused } from ${JSON.stringify(coreUrl)};

      class UnifiedFakeConnector {
        public readonly dialectName = "fake";
        public readonly capabilities = {
          supportsReadFusion: true,
          supportsAtomicMutationPlan: true,
          supportsReturning: true,
          supportsUnifiedFusePlan: true,
        };
        public unifiedCalls = 0;

        public executeReadBatch(items: readonly { decodeRows: (r: unknown[]) => unknown }[]) {
          return Promise.resolve(items.map((i) => i.decodeRows([])));
        }

        public executeMutationPlan() {
          return Promise.resolve({ ok: true, failedGuards: [], stepRows: {} });
        }

        public executeUnifiedPlan(plan: { readonly steps: readonly { readonly id: string }[] }) {
          this.unifiedCalls += 1;
          const stepRows: Record<string, readonly unknown[]> = {};
          for (const step of plan.steps) {
            stepRows[step.id] = [{ id: "org-1", credits: 10 }];
          }
          return Promise.resolve({ ok: true, failedGuards: [], stepRows });
        }
      }

      const connector = new UnifiedFakeConnector();
      const coordinator = new SingleTripCoordinator(connector, { maxRoundTrips: 1 });
      const session = new SingleTripSession({
        db: {
          fetchRow: (label: string, _param?: unknown) =>
            coordinator.enqueueRead({
              label,
              payload: { sql: "SELECT 1", params: [_param] },
              decodeRows: (rows) => rows[0] as { id: string; credits: number } | undefined,
            }),
        },
        step: {},
        coordinator,
      });

      class BillingService {
        private readonly injected = session;

        @fused
        public async runFusedLookup(): Promise<string> {
          const first = await this.injected.db.fetchRow("first", "a");
          if (!first) {
            throw new Error("missing");
          }
          const second = await this.injected.db.fetchRow("second", first.id);
          return \`\${first.id}:\${String(second?.credits ?? 0)}\`;
        }
      }

      const svc = new BillingService();
      const output = await svc.runFusedLookup();
      process.stdout.write(JSON.stringify({
        output,
        rtt: session.metrics().roundTripsUsed,
        unifiedCalls: connector.unifiedCalls,
      }));
    `;

    await writeFile(tempScript, scriptSource, "utf8");
    try {
      const { stdout } = await execFileAsync(
        process.execPath,
        ["--import", registerUrl, tempScript],
        { cwd: repoRoot },
      );
      const parsed = JSON.parse(stdout.trim()) as {
        readonly output: string;
        readonly rtt: number;
        readonly unifiedCalls: number;
      };
      expect(parsed).toEqual({
        output: "org-1:10",
        rtt: 1,
        unifiedCalls: 1,
      });
    } finally {
      await rm(tempScript, { force: true });
    }
  });
});
