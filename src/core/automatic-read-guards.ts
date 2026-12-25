import type { ContextGuards } from "./context-guards.ts";
import type { CompiledQueryPayload } from "./types/compiled-query-payload.ts";
import type { MutationGuardSpec } from "./types/mutation-guard-spec.ts";
import type { PendingReadEntry } from "./types/pending-read-entry.ts";

function sameCheck(left: CompiledQueryPayload, right: CompiledQueryPayload) {
  if (left.sql !== right.sql || left.params.length !== right.params.length) {
    return false;
  }
  for (let i = 0; i < left.params.length; i++) {
    if (
      !Object.hasOwn(left.params, i) ||
      !Object.hasOwn(right.params, i) ||
      !Object.is(left.params[i], right.params[i])
    ) {
      return false;
    }
  }
  return true;
}

/**
 * An explicit guard check can share a batch with ordinary reads. Use its
 * normalized query once as a SQL gate and resolve its internal boolean from
 * that gate. Never trust a label or SQL fingerprint as proof of ownership.
 */
export function automaticReadGuards(
  batch: readonly PendingReadEntry[],
  context: ContextGuards,
) {
  // A standalone verification owns its snapshot of registrations. New
  // checks cannot retroactively change it or be marked verified by it.
  const first = batch[0]?.guardCheck
    ? batch.find((entry) => !entry.guardCheck)
    : batch[0];
  if (!first) {
    return;
  }
  context.assertCurrent(first.guardVersion);
  if (!context.hasPending) {
    return;
  }

  const checks = new Map<string, MutationGuardSpec>();
  const covered: PendingReadEntry[] = [];
  let hasDirect = false;
  let conflict = false;
  for (const entry of batch) {
    const guard = entry.guardCheck;
    if (guard) {
      if (context.isPendingCheck(guard)) {
        const previous = checks.get(guard.name);
        // Use the parameter list captured when the explicit check was queued.
        const query = entry.item.payload;
        if (previous && !sameCheck(previous.query, query)) {
          conflict = true;
        }
        checks.set(guard.name, { name: guard.name, query });
        covered.push(entry);
      }
    } else if (!entry.inGuardedLoad) {
      hasDirect = true;
    }
  }
  const guards = context.collectForBatch(first.guardVersion, checks);
  // Preserve the explicit outcome path and guard-from-read optimization
  // only when the checks really travel with the loader in this dispatch.
  if (!hasDirect && guards.length === checks.size) {
    return;
  }
  if (conflict) {
    throw new Error(
      "Context guards changed between reads. Use stable guard queries and parameters.",
    );
  }
  const reads = covered.length
    ? batch.filter(
        (entry) => !entry.guardCheck || !context.isPendingCheck(entry.guardCheck),
      )
    : batch;
  return { guards, reads, covered };
}
