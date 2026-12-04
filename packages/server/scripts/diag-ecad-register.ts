/**
 * Diagnosis only: registers a stored ECAD design archive onto the published GLB of a catalog entry with the server's
 * EcadBuilder.register (no conversion, no catalog write). Usage:
 *   tsx packages/server/scripts/diag-ecad-register.ts <design-artifact-id> <catalog-entry-id>
 */
import { resolve } from "node:path";
import { writeFileSync } from "node:fs";
import { LocalArtifactStore } from "../src/catalog/infrastructure/artifacts/localArtifactStore";
import {
  EcadBuilder, detectEcadRuntime, ecadMemberNames, extractZipMembers, glbNodeNameList, listZipMembers, selectEcadDesigns, selectRegistrationBindings,
} from "../src/catalog/infrastructure/ecad";
import { CatalogPublicationSnapshotRepository, CatalogRepository, openMigratedCatalogDatabase } from "../src/catalog/infrastructure/sqlite";

const ROOT = resolve(import.meta.dirname, "../../..");
const [designId, entryId] = process.argv.slice(2);
const db = resolve(ROOT, "data/catalog/catalog.sqlite");
const connection = openMigratedCatalogDatabase({ filename: db, busyTimeoutMs: 5_000 });
const key = (id: string) => (connection.prepare("SELECT store_key FROM artifacts WHERE id = ?").get([id]) as { store_key: string }).store_key;
const entry = new CatalogRepository(connection).getEntry(entryId!)!;
const viewer = new CatalogPublicationSnapshotRepository(connection).get(entryId!, entry.active_analysis_version_id!, "es")!.viewer;
const designKey = key(designId!);
const glbKey = key(viewer.glb_artifact!.id);
connection.close();
const store = await LocalArtifactStore.create({ root: resolve(ROOT, "data/catalog-artifacts"), webRoot: resolve(ROOT, "packages/web"), sqlitePath: db, maxArtifactBytes: 512 * 1024 * 1024 });
const read = async (storeKey: string): Promise<Uint8Array> => {
  const chunks: Uint8Array[] = [];
  for await (const chunk of (await store.open(storeKey)).bytes) chunks.push(chunk);
  return new Uint8Array(Buffer.concat(chunks));
};
const archive = await read(designKey);
const glb = await read(glbKey);
const limits = { maxArchiveBytes: 512 * 1024 * 1024, maxTotalBytes: 512 * 1024 * 1024, maxEntries: 2_000 };
const plans = selectEcadDesigns(ecadMemberNames(listZipMembers(archive, limits)).map((name) => ({ name })));
const plan = plans[0]!;
const files = extractZipMembers(archive, limits, new Set(plan.members)).map((member) => ({ name: member.name, bytes: member.bytes }));
const runtime = await detectEcadRuntime({ requirementsPath: resolve(ROOT, "packages/server/scripts/requirements-ecad.txt"), vendorRoot: resolve(ROOT, "packages/server/vendor/inside-the-circuit"), cwd: ROOT });
const started = Date.now();
const result = await new EcadBuilder(runtime, { workRoot: resolve(ROOT, "data/catalog-workspaces") }).register({ format: plan.format, files, mainFile: plan.mainFile }, glb);
const report = result.ok
  ? (() => {
    const selection = selectRegistrationBindings(result.registration, result.geometry, glbNodeNameList(glb));
    return {
      ok: true, ms: Date.now() - started, plan, glb: viewer.glb_artifact,
      registration: { status: result.registration.status, reason: result.registration.reason ?? null, policy: result.registration.policy ?? null, fit: result.registration.fit, heldout: result.registration.heldout, maxHeldoutErrorMm: result.registration.maxHeldoutErrorMm },
      components: result.geometry.components.length, bound: selection.bound.length, sample: selection.bound.slice(0, 8), skipped: selection.skipped.slice(0, 8),
    };
  })()
  : { ...result, ms: Date.now() - started, plans };
writeFileSync(resolve(ROOT, "tmp-scratch/diag-register.json"), JSON.stringify(report, null, 1));
