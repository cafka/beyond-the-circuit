import type { ApplicabilityScope } from "@btc/shared";
import type { SqliteExecutorPort } from "../ports";
import { identityComparisonKey, normalizeIdentityForComparison } from "./identityVerifier";

export const ENTRY_ALIAS_TABLE = "catalog_entry_aliases" as const;

type IdentityScope = Pick<ApplicabilityScope, "manufacturer" | "commercial_model" | "physical_variant" | "sku" | "pcb_revision">;

const norm = (value: string | null): string | null => (value === null ? null : normalizeIdentityForComparison(value));

/** Manufacturer + model comparison key. The model is equivalent with or without a leading manufacturer name. */
export function identityKey(scope: Pick<IdentityScope, "manufacturer" | "commercial_model">): string | null {
  if (scope.manufacturer === null || scope.commercial_model === null) return null;
  const manufacturer = normalizeIdentityForComparison(scope.manufacturer);
  const model = identityComparisonKey("commercial_model", scope.commercial_model, {}, [scope.manufacturer]);
  return model === "" ? null : `${manufacturer}\u0000${model}`;
}

/** Variant, SKU and revision conflict only when both are known and differ; unknown never forks an entry. */
export function discriminatorsCompatible(a: IdentityScope, b: IdentityScope): boolean {
  return (["physical_variant", "sku", "pcb_revision"] as const).every((key) => {
    const left = norm(a[key]);
    const right = norm(b[key]);
    return left === null || right === null || left === right;
  });
}

function knownDiscriminators(a: IdentityScope, b: IdentityScope): number {
  return (["physical_variant", "sku", "pcb_revision"] as const)
    .filter((key) => norm(a[key]) !== null && norm(a[key]) === norm(b[key])).length;
}

function aliasTableExists(executor: SqliteExecutorPort): boolean {
  return executor.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get([ENTRY_ALIAS_TABLE]) !== undefined;
}

export function aliasedEntryIds(executor: SqliteExecutorPort): Set<string> {
  if (!aliasTableExists(executor)) return new Set();
  return new Set(executor.prepare(`SELECT entry_id FROM ${ENTRY_ALIAS_TABLE}`).all()
    .map((row) => row.entry_id).filter((id): id is string => typeof id === "string"));
}

/**
 * Existing catalog entry for the same board identity (manufacturer + model key; variant/SKU/revision
 * only when both sides are known). Prefers the entry sharing most known discriminators, then the oldest.
 */
export function findEntryForIdentity(executor: SqliteExecutorPort, scope: IdentityScope): { entryId: string; activeVersionId: string | null } | null {
  const key = identityKey(scope);
  if (key === null) return null;
  const hidden = aliasedEntryIds(executor);
  let best: { entryId: string; activeVersionId: string | null; shared: number; createdAt: string } | null = null;
  for (const row of executor.prepare("SELECT id, applicability_json, active_analysis_version_id, created_at FROM catalog_entries").all()) {
    if (typeof row.id !== "string" || typeof row.applicability_json !== "string" || hidden.has(row.id)) continue;
    let candidate: IdentityScope;
    try { candidate = JSON.parse(row.applicability_json) as IdentityScope; } catch { continue; }
    if (identityKey(candidate) !== key || !discriminatorsCompatible(scope, candidate)) continue;
    const shared = knownDiscriminators(scope, candidate);
    const createdAt = typeof row.created_at === "string" ? row.created_at : "";
    if (best === null || shared > best.shared || (shared === best.shared && createdAt < best.createdAt)) {
      best = {
        entryId: row.id,
        activeVersionId: typeof row.active_analysis_version_id === "string" ? row.active_analysis_version_id : null,
        shared,
        createdAt,
      };
    }
  }
  return best === null ? null : { entryId: best.entryId, activeVersionId: best.activeVersionId };
}

/** Entry id under which a new analysis of `scope` must be published: the existing one, or `proposedId`. */
export function resolveEntryId(executor: SqliteExecutorPort, scope: IdentityScope, proposedId: string): string {
  return findEntryForIdentity(executor, scope)?.entryId ?? proposedId;
}
