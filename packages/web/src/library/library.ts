/*
 * Interactive electronics library (cafka/interactive-electronics-books), integrated as Inside the Circuit does.
 * The server serves the pinned, hash-verified local copy under /library-assets/<variant>/ and the compatibility
 * registry from config/library.json. A book is offered only for the exact board the registry names.
 */

export interface LibraryBook {
  readonly id: string;
  readonly manufacturer: string;
  readonly manufacturer_aliases: readonly string[];
  readonly model: string;
  readonly chapters: number;
  readonly compatibility: string;
}

export interface LibraryInfo {
  readonly available: boolean;
  readonly url: string | null;
  readonly license: string | null;
  readonly external_url: string | null;
  readonly books: readonly LibraryBook[];
  readonly sync_command: string;
}

let cached: Promise<LibraryInfo | null> | null = null;

/** Library registry from the server (cached per page load). Null when the server does not expose it. */
export function loadLibrary(fetcher: typeof fetch = globalThis.fetch): Promise<LibraryInfo | null> {
  cached ??= fetcher("/api/library", { headers: { accept: "application/json" }, credentials: "same-origin" })
    .then(async (response) => (response.ok ? (await response.json()) as LibraryInfo : null))
    .catch(() => null);
  return cached;
}

const words = (value: string | null | undefined): string[] =>
  (value ?? "").normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/gu, " ").trim().split(" ").filter(Boolean);

function containsSequence(haystack: readonly string[], needle: readonly string[]): boolean {
  if (needle.length === 0) return false;
  for (let start = 0; start + needle.length <= haystack.length; start += 1) {
    if (needle.every((word, index) => haystack[start + index] === word)) return true;
  }
  return false;
}

/**
 * Book for an identified board, using the registry's manufacturer (and aliases) and exact model. Manufacturer words
 * are ignored when comparing models ("Raspberry Pi 5" from "Raspberry Pi Ltd"; "Coral Dev Board Micro" from
 * "Google"). Different models never match: an Arduino Nano ESP32 is not the ESP32-DevKitC V4 book.
 */
export function compatibleBook(
  books: readonly LibraryBook[],
  board: { readonly manufacturer: string | null; readonly commercial_model: string | null },
): LibraryBook | null {
  if (board.commercial_model === null) return null;
  const boardWords = [...words(board.manufacturer), ...words(board.commercial_model)];
  for (const book of books) {
    const brands = [book.manufacturer, ...book.manufacturer_aliases];
    if (!brands.some((brand) => containsSequence(boardWords, words(brand)))) continue;
    const drop = new Set([...brands.flatMap((brand) => words(brand)), ...words(board.manufacturer)]);
    const model = words(board.commercial_model).filter((word) => !drop.has(word));
    const expected = words(book.model).filter((word) => !drop.has(word));
    if (model.length > 0 && model.join(" ") === expected.join(" ")) return book;
  }
  return null;
}

/** Library page path: the general library, or one book opened on its closed cover (`entry=cover`). */
export function libraryHref(bookId: string | null, fromCatalogEntryId: string | null = null): string {
  const query = new URLSearchParams();
  if (bookId !== null) query.set("book", bookId);
  if (fromCatalogEntryId !== null) query.set("from", fromCatalogEntryId);
  const text = query.toString();
  return text.length === 0 ? "/library" : `/library?${text}`;
}

/** Engine URL: the engine's own catalog, or `?book=<id>&entry=cover` (closed cover, ITC patch contract). */
export function engineUrl(info: LibraryInfo, bookId: string | null): string | null {
  if (info.url === null || !info.url.startsWith("/library-assets/")) return null;
  if (bookId === null) return info.url;
  return `${info.url}?${new URLSearchParams({ book: bookId, entry: "cover" }).toString()}`;
}
