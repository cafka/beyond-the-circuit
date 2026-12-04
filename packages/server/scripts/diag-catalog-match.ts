/**
 * Read-only diagnosis: runs the catalog matcher of the generic pipeline for a stored analysis against one catalog
 * entry and prints the decision. No AI call, no network, no write.
 * Usage: npx tsx packages/server/scripts/diag-catalog-match.ts <analysis-id> <catalog-entry-id>
 */
import { resolve } from "node:path";
import { writeFileSync } from "node:fs";
import { CatalogMatcher, IdentityVerifier } from "../src/catalog/application";
import { LocalArtifactStore } from "../src/catalog/infrastructure/artifacts/localArtifactStore";
import {
  AnalysisRepository, CatalogPublicationSnapshotRepository, CatalogRepository, EvidenceRepository, openMigratedCatalogDatabase,
} from "../src/catalog/infrastructure/sqlite";

const ROOT = resolve(import.meta.dirname, "../../..");
const [analysisId, entryId] = process.argv.slice(2);
const connection = openMigratedCatalogDatabase({ filename: resolve(ROOT, "data/catalog/catalog.sqlite"), busyTimeoutMs: 5_000 });
const store = await LocalArtifactStore.create({ root: resolve(ROOT, "data/catalog-artifacts"), webRoot: resolve(ROOT, "packages/web"), sqlitePath: resolve(ROOT, "data/catalog/catalog.sqlite"), maxArtifactBytes: 512 * 1024 * 1024 });
const analysis = new AnalysisRepository(connection).getById(analysisId!);
const job = null;
const claims = new EvidenceRepository(connection).listClaims(analysisId!);
const scope = new IdentityVerifier().verify({ analysis, job, claims } as never, [], ["Raspberry Pi", "Arduino", "Google Coral", "Coral", "Google"]);
const entry = new CatalogRepository(connection).getEntry(entryId!)!;
const snapshot = new CatalogPublicationSnapshotRepository(connection).get(entryId!, entry.active_analysis_version_id!, "es")!;
const outcome = await new CatalogMatcher(connection, store).match({ requestedIdentity: scope, catalogEntryId: entryId!, viewerProjection: snapshot.viewer });
const report = { outcome: outcome.outcome, reasons: outcome.decision.reason_codes, compared: outcome.decision.compared_attributes, requested_rules: scope.rules_version };
writeFileSync(resolve(ROOT, "tmp-scratch/diag-match.json"), JSON.stringify(report, null, 1));
connection.close();
