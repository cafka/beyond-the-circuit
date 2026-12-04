import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { FastifyInstance } from "fastify";

/*
 * Interactive electronics library (cafka/interactive-electronics-books), integrated as Inside the Circuit does
 * (config/library.json, config/library-lock.json, scripts/sync-library.mjs, patches/library-entry-cover).
 * `npm run library:sync` downloads the pinned commit into .local/library/<commit> (git-ignored, never
 * redistributed). This route serves only files listed in the lock, after checking their Git blob hash, and applies
 * the cover-entry patch in memory after checking the base and patched blobs. The downloaded originals stay intact.
 */

interface LibraryBook {
  readonly id: string;
  readonly manufacturer: string;
  readonly manufacturerAliases?: readonly string[];
  readonly model: string;
  readonly chapters: number;
  readonly compatibility: string;
}
interface LibraryConfig {
  readonly url: string;
  readonly repository: string;
  readonly verifiedCommit: string;
  readonly license: string;
  readonly externalUrl?: string;
  readonly localPatch?: string;
  readonly books: readonly LibraryBook[];
}
interface LibraryLock { readonly commit: string; readonly files: ReadonlyArray<{ readonly path: string; readonly sha: string; readonly size: number }> }
interface LibraryPatch {
  readonly baseCommit: string;
  readonly variant: string;
  readonly path: string;
  readonly baseBlob: string;
  readonly patchedBlob: string;
  readonly replacements: ReadonlyArray<{ readonly before: string; readonly after: string }>;
}

const gitBlob = (bytes: Uint8Array): string => createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");

const MEDIA: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".bin": "application/octet-stream",
  ".txt": "text/plain; charset=utf-8", ".py": "text/plain; charset=utf-8", ".ino": "text/plain; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".svg": "image/svg+xml", ".webp": "image/webp",
};

function readJson<T>(file: string): T | null {
  try { return JSON.parse(readFileSync(file, "utf8")) as T; } catch { return null; }
}

export async function registerLibraryRoutes(app: FastifyInstance, root: string): Promise<void> {
  const config = readJson<LibraryConfig>(join(root, "config/library.json"));
  const lock = readJson<LibraryLock>(join(root, "config/library-lock.json"));
  const patch = config?.localPatch === undefined ? null : readJson<LibraryPatch>(join(root, config.localPatch));
  const dest = lock === null ? null : resolve(root, ".local/library", lock.commit);
  const variant = patch !== null && lock !== null && patch.baseCommit === lock.commit ? patch.variant : lock?.commit ?? null;
  const byPath = new Map((lock?.files ?? []).map((file) => [file.path, file] as const));
  const verified = new Map<string, Buffer>();

  app.get("/api/library", async () => ({
    available: dest !== null && existsSync(join(dest, "index.html")),
    url: config?.url ?? null,
    repository: config?.repository ?? null,
    commit: lock?.commit ?? null,
    license: config?.license ?? null,
    external_url: config?.externalUrl ?? null,
    books: (config?.books ?? []).map((book) => ({
      id: book.id, manufacturer: book.manufacturer, manufacturer_aliases: book.manufacturerAliases ?? [],
      model: book.model, chapters: book.chapters, compatibility: book.compatibility,
    })),
    sync_command: "npm run library:sync",
  }));

  app.get("/library-assets/*", async (req, reply) => {
    if (dest === null || variant === null) return reply.code(404).send({ error: { codigo: "biblioteca_no_configurada" } });
    const rest = (req.params as { "*": string })["*"] ?? "";
    const [requestedVariant, ...parts] = rest.split("?")[0]!.split("/");
    if (requestedVariant !== variant) return reply.code(404).send({ error: { codigo: "no_encontrado" } });
    let relative: string;
    try { relative = decodeURIComponent(parts.join("/")) || "index.html"; } catch { return reply.code(400).send({ error: { codigo: "solicitud_invalida" } }); }
    const entry = byPath.get(relative);
    const target = resolve(dest, relative);
    if (entry === undefined || !target.startsWith(dest + sep)) return reply.code(404).send({ error: { codigo: "no_encontrado" } });
    let bytes = verified.get(relative);
    if (bytes === undefined) {
      let original: Buffer;
      try { original = await readFile(target); } catch {
        return reply.code(503).send({ error: { codigo: "biblioteca_no_sincronizada", accion: "npm run library:sync" } });
      }
      if (gitBlob(original) !== entry.sha || original.byteLength !== entry.size) return reply.code(409).send({ error: { codigo: "biblioteca_modificada" } });
      bytes = original;
      if (patch !== null && patch.path === relative && patch.baseCommit === lock!.commit) {
        if (gitBlob(original) !== patch.baseBlob) return reply.code(409).send({ error: { codigo: "parche_base_distinta" } });
        let text = original.toString("utf8");
        for (const replacement of patch.replacements) {
          if (text.split(replacement.before).length !== 2) return reply.code(409).send({ error: { codigo: "parche_no_aplicable" } });
          text = text.replace(replacement.before, () => replacement.after);
        }
        const patched = Buffer.from(text, "utf8");
        if (gitBlob(patched) !== patch.patchedBlob) return reply.code(409).send({ error: { codigo: "parche_resultado_distinto" } });
        bytes = patched;
      }
      verified.set(relative, bytes);
    }
    const extension = relative.slice(relative.lastIndexOf(".")).toLowerCase();
    return reply
      .header("cache-control", "no-cache")
      .header("x-content-type-options", "nosniff")
      .type(MEDIA[extension] ?? "application/octet-stream")
      .send(bytes);
  });
}
