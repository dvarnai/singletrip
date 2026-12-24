# Cloudflare Workers & Hyperdrive Guide

## Infrastructure Checklist

Pairing `singletrip` with **Cloudflare Hyperdrive** and **Worker Placement** removes both connection-setup round trips and cross-region ping-pong:

1. **Bind Hyperdrive in `wrangler.jsonc`:** Eliminates the ~7-RTT TCP + TLS + Postgres Auth handshake by maintaining warm connection pools adjacent to your PlanetScale Postgres region.
2. **Pin Worker Placement to Your PlanetScale Region:** Set `"placement": { "region": "aws:eu-central-1" }` (or `"gcp:us-east4"`, `"aws:us-east-1"`, etc. matching your database) or `"mode": "smart"` in `wrangler.jsonc`.

```jsonc
{
  "name": "my-api-worker",
  "compatibility_date": "2026-09-18",
  "compatibility_flags": ["nodejs_compat"],
  "placement": { "region": "aws:eu-central-1" },
  "hyperdrive": [
    {
      "binding": "DATABASE",
      "id": "<your-hyperdrive-config-id>",
    },
  ],
}
```

---

## Per-Invocation Lifecycle (`withHyperdriveSession`)

Cloudflare Workers forbid sharing open TCP sockets (`pg.Pool` / `pg.Client`) across distinct request invocations. `withHyperdriveSession` manages a strictly request-scoped pool and closes it in `finally`:

- **Default `poolMax: 1`:** Because `singletrip` fuses concurrent reads into one SQL envelope and compiles multi-step writes into one CTE, each Worker request only needs **1 active connection** from Hyperdrive—doubling or quadrupling effective upstream connection capacity under concurrency spikes.
  For long-lived Node.js servers, background workers, or Testcontainers suites where you manage your own `pg.Pool` outside Cloudflare, import from `singletrip/pg` (`createPgSession({ client: adaptNodePgPool(pool) })` or `withPgPoolSession`) or `singletrip/drizzle` (`createDrizzlePgSession` / `withDrizzlePgPoolSession`) without pulling in `singletrip/cloudflare`.

```ts
import { openHyperdriveSession, withHyperdriveSession } from "singletrip/cloudflare";
import { withDrizzle } from "singletrip/drizzle";

// ORM-agnostic raw pg / Kysely on Hyperdrive:
export async function handleRawPgRequest(env: {
  DATABASE: { connectionString: string };
}): Promise<Response> {
  return withHyperdriveSession({
    binding: env.DATABASE,
    action: async (pgSession) => {
      const res = await pgSession.db.query("SELECT id, name FROM organizations");
      return Response.json({
        rows: res.rows,
        dbRoundTrips: pgSession.metrics().roundTripsUsed,
      });
    },
  });
}

// First-party Drizzle + Hyperdrive composition:
export function openAppSession(env: { DATABASE: { connectionString: string } }) {
  return withDrizzle(openHyperdriveSession({ binding: env.DATABASE }), { schema });
}
```

---

## Handling Legitimate 2-RTT Workflows (`withAdditionalBudget`)

Every session starts with `maxRoundTrips: 1`. Any accidental second sequential DB call throws `RoundTripBudgetExceededError` with a diagnostic trace of which earlier operation consumed the budget.

When an endpoint genuinely requires a second round trip—for example:

1. Read payment intent details from Postgres (`RTT 1`),
2. Call an external Stripe HTTP API (never hold a DB transaction across external HTTP!),
3. Record the external provider receipt in Postgres (`RTT 2`),

explicitly declare and document the extra budget:

```ts
const intent = await paymentRepo.findById(intentId); // Uses RTT #1

const providerReceipt = await chargeStripeOutsideDb(intent);

await session.withAdditionalBudget(1, "persist-stripe-charge-receipt", async () => {
  await session.mutate({
    steps: {
      markPaid: paymentRepo.markPaidStep(intentId, providerReceipt.id),
    },
  }); // Uses authorized RTT #2
});
```

`session.metrics().history` records `allowanceReason: "persist-stripe-charge-receipt"` on the second round trip for observability and auditing.
