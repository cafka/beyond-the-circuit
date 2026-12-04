/**
 * Diagnosis only: rebuilds the native ECAD GLB of one stored design archive with the server's EcadBuilder and keeps
 * the working folder. Reads the stored artifact; writes nothing to the catalog. Usage:
 *   tsx packages/server/scripts/diag-ecad-build.ts <artifact-id>
 */
import { resolve } from "node:path";
import { writeFileSync } from "node:fs";
import { LocalArtifactStore } from "../src/catalog/infrastructure/artifacts/localArtifactStore";
import { EcadBuilder, detectEcadRuntime, ecadMemberNames, extractZipMembers, listZipMembers, selectEcadDesigns } from "../src/catalog/infrastructure/ecad";
import { openMigratedCatalogDatabase } from "../src/catalog/infrastructure/sqlite";

process.env.BTC_ECAD_KEEP_WORK = "1";
const ROOT = resolve(import.meta.dirname, "../../..");
const artifactId = process.argv[2]!;
const db = resolve(ROOT, "data/catalog/catalog.sqlite");
const connection = openMigratedCatalogDatabase({ filename: db, busyTimeoutMs: 5_000 });
const row = connection.prepare("SELECT store_key FROM artifacts WHERE id = ?").get([artifactId]) as { store_key: string };
connection.close();
const store = await LocalArtifactStore.create({ root: resolve(ROOT, "data/catalog-artifacts"), webRoot: resolve(ROOT, "packages/web"), sqlitePath: db, maxArtifactBytes: 512 * 1024 * 1024 });
const chunks: Uint8Array[] = [];
for await (const chunk of (await store.open(row.store_key)).bytes) chunks.push(chunk);
const archive = new Uint8Array(Buffer.concat(chunks));
const limits = { maxArchiveBytes: 512 * 1024 * 1024, maxTotalBytes: 512 * 1024 * 1024, maxEntries: 2_000 };
const plan = selectEcadDesigns(ecadMemberNames(listZipMembers(archive, limits)).map((name) => ({ name })))[0]!;
const files = extractZipMembers(archive, limits, new Set(plan.members)).map((member) => ({ name: member.name, bytes: member.bytes }));
const runtime = await detectEcadRuntime({
  requirementsPath: resolve(ROOT, "packages/server/scripts/requirements-ecad.txt"),
  vendorRoot: resolve(ROOT, "packages/server/vendor/inside-the-circuit"), cwd: ROOT,
});
const started = Date.now();
const built = await new EcadBuilder(runtime, { workRoot: resolve(ROOT, "data/catalog-workspaces") }).build({ format: plan.format, files, mainFile: plan.mainFile });
writeFileSync(resolve(ROOT, "tmp-scratch/diag-ecad-build.json"), JSON.stringify(built.ok
  ? { ok: true, ms: Date.now() - started, plan, notes: built.notes, geometry: built.model.geometry, mapped: built.model.components.filter((c) => c.node_name !== null).length }
  : built, null, 1));
