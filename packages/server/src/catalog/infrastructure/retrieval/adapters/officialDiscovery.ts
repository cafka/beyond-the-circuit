import { z } from "zod";
import { normalizeSafeHttpsLocator } from "../../../ports/resourceRetriever";
import { ECAD_DESIGN_FILE_PATTERN } from "../../ecad/ecadFormats";

/** Versioned limits for bounded official discovery. Loaded from data; this default mirrors the shipped policy file. */
export const DiscoveryPolicySchema = z.strictObject({
  schema_version: z.literal("btc-official-discovery-policy/1.0"),
  version: z.string().trim().min(1),
  maxDepth: z.number().int().min(1).max(6),
  maxCandidatePages: z.number().int().min(0),
  maxDocumentPages: z.number().int().min(0),
  maxRepositoryTrees: z.number().int().min(0),
  maxCadAssetFetches: z.number().int().min(0),
  maxAssets: z.number().int().min(0),
  maxRequests: z.number().int().min(1),
  maxTotalBytes: z.number().int().min(1),
  requestTimeoutMs: z.number().int().min(1_000),
  assetTimeoutMs: z.number().int().min(1_000),
  maxRunMs: z.number().int().min(1_000),
  minimumNameCoverage: z.number().min(0).max(1),
});
export type DiscoveryPolicy = z.infer<typeof DiscoveryPolicySchema>;

export const DEFAULT_DISCOVERY_POLICY: DiscoveryPolicy = {
  schema_version: "btc-official-discovery-policy/1.0",
  version: "official-discovery/1",
  maxDepth: 3,
  maxCandidatePages: 12,
  maxDocumentPages: 6,
  maxRepositoryTrees: 4,
  maxCadAssetFetches: 3,
  maxAssets: 24,
  maxRequests: 90,
  maxTotalBytes: 200 * 1024 * 1024,
  requestTimeoutMs: 20_000,
  assetTimeoutMs: 120_000,
  maxRunMs: 240_000,
  minimumNameCoverage: 0.7,
};

// ------------------------------------------------------------------ names and variants

const REVISION_WORDS = new Set(["rev", "revision", "r"]);

/**
 * Lowercase alphanumeric tokens. Revision designators are canonical: "R3", "Rev3", "Rev. 3" and "Revision 3" all
 * become `r 3`, so commercial names, URLs and file names that spell the same revision differently still match.
 */
export function alnumTokens(value: string): string[] {
  // CamelCase file and folder names ("CoralDevBoardMicro.step") split into words, as in ITC discovery.
  const tokens = value.normalize("NFKC").replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2").toLowerCase()
    .replace(/(\d)([a-z])/gu, "$1 $2").replace(/([a-z])(\d)/gu, "$1 $2")
    .split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return tokens.map((token, index) => REVISION_WORDS.has(token) && /^\d+$/u.test(tokens[index + 1] ?? "") ? "r" : token);
}

/** Compact form of an identifier (SKU, part number) for containment checks: "A000066" matches "A000066-cad-files.zip". */
export function compactIdentifier(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** True when a distinctive identifier (at least 5 characters with letters and digits) appears in the text. */
export function identifierMentioned(identifiers: readonly string[], text: string): boolean {
  const haystack = compactIdentifier(text);
  return identifiers.some((identifier) => {
    const compact = compactIdentifier(identifier);
    return compact.length >= 5 && /\p{L}/u.test(compact) && /\p{N}/u.test(compact) && haystack.includes(compact);
  });
}

/** Distinctive model tokens: model words not already in the manufacturer name. */
export function modelTokens(manufacturer: string | null, model: string): string[] {
  const drop = new Set(manufacturer === null ? [] : alnumTokens(manufacturer));
  const tokens = alnumTokens(model).filter((token) => !drop.has(token));
  return tokens.length > 0 ? tokens : alnumTokens(model);
}

/** Fraction of the model tokens present in the text (0..1). */
export function nameCoverage(tokens: readonly string[], text: string): number {
  if (tokens.length === 0) return 0;
  const have = new Set(alnumTokens(text));
  return tokens.filter((token) => have.has(token)).length / tokens.length;
}

const WITH_WORDS = new Set(["with", "con"]);
const WITHOUT_WORDS = new Set(["without", "no", "sin"]);

function singular(word: string): string {
  return word.length > 3 && word.endsWith("s") ? word.slice(0, -1) : word;
}

function variantFeatures(text: string): Map<string, boolean> {
  const tokens = alnumTokens(text);
  const features = new Map<string, boolean>();
  for (let index = 0; index + 1 < tokens.length; index += 1) {
    const word = tokens[index]!;
    const present = WITH_WORDS.has(word) ? true : WITHOUT_WORDS.has(word) ? false : null;
    if (present === null) continue;
    features.set(singular(tokens[index + 1]!), present);
  }
  return features;
}

/** Compares "with/without <feature>" statements. No statement on either side means no conflict and no match. */
export function variantCompatibility(variant: string | null, text: string): { readonly conflict: boolean; readonly matches: number } {
  if (variant === null) return { conflict: false, matches: 0 };
  const wanted = variantFeatures(variant);
  if (wanted.size === 0) return { conflict: false, matches: 0 };
  const actual = variantFeatures(text);
  let matches = 0;
  let conflict = false;
  for (const [feature, present] of wanted) {
    const other = actual.get(feature);
    if (other === undefined) continue;
    if (other === present) matches += 1; else conflict = true;
  }
  return { conflict, matches };
}

// ------------------------------------------------------------------ link extraction

/** `data_payload`: the page's own JSON data (preloaded fetch payload of a static-site framework), never another page. */
export type DiscoveryLinkSource = "anchor" | "attribute" | "srcset" | "meta_refresh" | "js_redirect" | "embedded_json" | "data_payload";

export interface DiscoveryLink {
  readonly url: string;
  readonly text: string;
  readonly source: DiscoveryLinkSource;
}

const MAX_HTML_CHARS = 3_000_000;
const MAX_LINKS = 4_000;
const URL_ATTRIBUTES = ["href", "src", "data-src", "data-href", "data-url", "data-download", "data-file", "data-link"];

function decodeHtml(value: string): string {
  return value
    .replace(/&amp;/giu, "&").replace(/&quot;/giu, "\"").replace(/&#0*39;|&apos;/giu, "'")
    .replace(/&lt;/giu, "<").replace(/&gt;/giu, ">").replace(/&#x2F;/giu, "/");
}

function plainText(value: string): string {
  return decodeHtml(value.replace(/<[^>]*>/gu, " ")).replace(/\s+/gu, " ").trim().slice(0, 300);
}

/** Resolves a raw reference to a safe absolute HTTPS URL, or null when it is not a followable link. */
export function resolveDiscoveryUrl(raw: string, base: string): string | null {
  const value = decodeHtml(raw).trim().replace(/^["']+|["']+$/gu, "");
  if (value.length === 0 || value.length > 2_000) return null;
  if (/^(?:data|javascript|mailto|tel|blob|about):/iu.test(value) || value.startsWith("#")) return null;
  if (/[\s"'<>{}\\^`|]/u.test(value)) return null;
  try {
    return normalizeSafeHttpsLocator(new URL(value, base).toString());
  } catch {
    return null;
  }
}

function srcsetUrls(value: string): string[] {
  return value.split(/,\s+/u).map((item) => item.trim().split(/\s+/u, 1)[0] ?? "").filter((item) => item.length > 0);
}

function unescapeJson(value: string): string {
  // Also one level of nested escaping (JS/MDX source stored as a JSON string): \" and \\/ become " and /.
  return value.replace(/\\+\//gu, "/").replace(/\\u0026/giu, "&").replace(/\\u002f/giu, "/").replace(/\\u0022/giu, "\"").replace(/\\+"/gu, "\"");
}

const JSON_ASSET_EXTENSIONS = "step|stp|zip|pdf|dxf|iges|igs|glb|stl|kicad_pcb|brd|pcbdoc|png|jpe?g|webp";

/** URLs inside JSON text: absolute HTTPS, and quoted root-relative or relative paths that end in a document/CAD extension. */
function jsonLinks(json: string, add: (raw: string, text: string, source: DiscoveryLinkSource) => void): void {
  const text = unescapeJson(json);
  for (const match of text.matchAll(/https:\/\/[^\s"'\\<>()]+/giu)) add(match[0].replace(/[.,;]+$/u, ""), "", "embedded_json");
  const quoted = new RegExp(`["'(]((?:\\.{0,2}\\/)?[^"'\\s<>()]+\\.(?:${JSON_ASSET_EXTENSIONS}))(?:[?#][^"'\\s<>()]*)?["')]`, "giu");
  for (const match of text.matchAll(quoted)) if (!/^[a-z][a-z0-9+.-]*:/iu.test(match[1]!)) add(match[1]!, "", "embedded_json");
}

function looksLikeJson(text: string): boolean {
  const head = text.trimStart().slice(0, 1);
  return head === "{" || head === "[";
}

/**
 * Extracts candidate links from static HTML without executing scripts: anchors and URL-bearing attributes,
 * srcset, meta refresh, literal JS redirects, and URLs embedded in JSON-LD / JSON script blocks.
 */
export function extractDiscoveryLinks(htmlInput: string | Uint8Array, baseLocator: string): DiscoveryLink[] {
  const full = typeof htmlInput === "string" ? htmlInput : new TextDecoder("utf-8", { fatal: false }).decode(htmlInput);
  const html = full.length > MAX_HTML_CHARS ? full.slice(0, MAX_HTML_CHARS) : full;
  const found = new Map<string, DiscoveryLink>();
  const add = (raw: string, text: string, source: DiscoveryLinkSource): void => {
    if (found.size >= MAX_LINKS) return;
    const url = resolveDiscoveryUrl(raw, baseLocator);
    if (url === null) return;
    const previous = found.get(url);
    if (previous === undefined || (previous.text.length === 0 && text.length > 0)) found.set(url, { url, text, source });
  };

  // A JSON document (a page's data payload or an API listing): only URLs and asset paths it names.
  if (looksLikeJson(html)) {
    jsonLinks(html, add);
    return [...found.values()];
  }

  // Static-site frameworks that load the page content as JSON after the HTML shell. The payload is the same page's
  // data, so it inherits the page identity. Gatsby: <div id="___gatsby"> + /page-data/<path>/page-data.json.
  if (/\bid\s*=\s*["']___gatsby["']/u.test(html)) {
    try {
      const path = new URL(baseLocator).pathname.replace(/\/+$/u, "");
      add(`/page-data${path.length === 0 ? "/index" : path}/page-data.json`, "", "data_payload");
    } catch { /* invalid base: no payload */ }
  }
  for (const link of html.matchAll(/<link\b[^>]*>/giu)) {
    const tag = link[0];
    if (!/\bas\s*=\s*["']?fetch\b/iu.test(tag) || !/\brel\s*=\s*["']?(?:preload|prefetch)\b/iu.test(tag)) continue;
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/iu.exec(tag);
    const raw = href?.[1] ?? href?.[2];
    if (raw !== undefined && /\.json(?:[?#]|$)/iu.test(raw)) add(raw, "", "data_payload");
  }

  // Script bodies: literal redirects and embedded JSON. Never evaluated.
  const scriptPattern = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/giu;
  for (let script = scriptPattern.exec(html); script !== null; script = scriptPattern.exec(html)) {
    const attributes = script[1] ?? "";
    const body = script[2] ?? "";
    if (/type\s*=\s*["']?application\/(?:ld\+)?json/iu.test(attributes) || /id\s*=\s*["']?__NEXT_DATA__/iu.test(attributes)) {
      jsonLinks(body, add);
      continue;
    }
    for (const match of body.matchAll(/\b(?:window\.|document\.|top\.|self\.)?location(?:\.href)?\s*=\s*["']([^"'\s]+)["']/giu)) add(match[1]!, "", "js_redirect");
    for (const match of body.matchAll(/\blocation\.(?:replace|assign)\(\s*["']([^"'\s]+)["']\s*\)/giu)) add(match[1]!, "", "js_redirect");
  }

  const withoutScripts = html.replace(/<script\b[\s\S]*?<\/script\s*>/giu, " ").replace(/<style\b[\s\S]*?<\/style\s*>/giu, " ");
  for (const meta of withoutScripts.matchAll(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/giu)) {
    const content = /content\s*=\s*(?:"([^"]*)"|'([^']*)')/iu.exec(meta[0]);
    const target = /url\s*=\s*['"]?([^'";]+)/iu.exec(decodeHtml(content?.[1] ?? content?.[2] ?? ""));
    if (target?.[1] !== undefined) add(target[1], "", "meta_refresh");
  }

  const tagPattern = /<([a-z][a-z0-9-]*)\b([^>]*)>/giu;
  for (let tag = tagPattern.exec(withoutScripts); tag !== null; tag = tagPattern.exec(withoutScripts)) {
    const name = tag[1]!.toLowerCase();
    const attributes = tag[2] ?? "";
    let text = "";
    if (name === "a") {
      const start = tag.index + tag[0].length;
      const close = withoutScripts.slice(start, start + 2_000).search(/<\/a\s*>/iu);
      text = plainText(withoutScripts.slice(start, close >= 0 ? start + close : start + 300));
      const title = /\b(?:title|aria-label|download)\s*=\s*(?:"([^"]*)"|'([^']*)')/iu.exec(attributes);
      if (text.length === 0 && title !== null) text = plainText(title[1] ?? title[2] ?? "");
    } else {
      const alt = /\b(?:alt|title|aria-label)\s*=\s*(?:"([^"]*)"|'([^']*)')/iu.exec(attributes);
      text = plainText(alt?.[1] ?? alt?.[2] ?? "");
    }
    for (const attribute of URL_ATTRIBUTES) {
      const match = new RegExp(`(?:^|\\s)${attribute}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "iu").exec(attributes);
      const raw = match?.[1] ?? match?.[2] ?? match?.[3];
      if (raw !== undefined) add(raw, text, name === "a" && attribute === "href" ? "anchor" : "attribute");
    }
    for (const attribute of ["srcset", "data-srcset"]) {
      const match = new RegExp(`(?:^|\\s)${attribute}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "iu").exec(attributes);
      for (const raw of srcsetUrls(match?.[1] ?? match?.[2] ?? "")) add(raw, text, "srcset");
    }
  }
  return [...found.values()];
}

/** Page identity text: title, headings, canonical link, social title, JSON-LD names and the URL. Not the whole body. */
export function pageIdentityText(htmlInput: string | Uint8Array, locator: string): string {
  const full = typeof htmlInput === "string" ? htmlInput : new TextDecoder("utf-8", { fatal: false }).decode(htmlInput);
  const html = full.length > MAX_HTML_CHARS ? full.slice(0, MAX_HTML_CHARS) : full;
  const parts: string[] = [decodeURIComponent(safePath(locator))];
  const title = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/iu.exec(html);
  if (title?.[1] !== undefined) parts.push(plainText(title[1]));
  for (const heading of html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/giu)) parts.push(plainText(heading[1] ?? ""));
  const og = /<meta\b[^>]*property\s*=\s*["']og:title["'][^>]*content\s*=\s*"([^"]*)"/iu.exec(html);
  if (og?.[1] !== undefined) parts.push(decodeHtml(og[1]));
  const canonical = /<link\b[^>]*rel\s*=\s*["']canonical["'][^>]*href\s*=\s*"([^"]*)"/iu.exec(html);
  if (canonical?.[1] !== undefined) parts.push(safePathOf(canonical[1]));
  for (const ld of html.matchAll(/<script\b[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script\s*>/giu)) {
    for (const name of (ld[1] ?? "").matchAll(/"(?:name|alternateName)"\s*:\s*"([^"]{1,160})"/giu)) parts.push(name[1]!);
  }
  return parts.join(" ");
}

function safePath(locator: string): string {
  try { return new URL(locator).pathname; } catch { return ""; }
}
function safePathOf(value: string): string {
  try { return decodeURIComponent(new URL(value, "https://x.invalid").pathname); } catch { return ""; }
}

// ------------------------------------------------------------------ asset classification

/** `ecad` is a native electronic design file (KiCad, EAGLE or Altium PCB). Design archives arrive as `zip`. */
export type AssetKind = "step" | "ecad" | "cad" | "zip" | "schematic" | "pinout" | "datasheet" | "image" | "page";

const OTHER_CAD = /\.(?:dxf|iges|igs|stl|obj|glb|gltf|sldprt|sldasm|x_t|f3d|3mf|brep|fcstd)$/iu;
const ARCHIVE = /\.(?:zip|7z|rar|tar|tgz|gz|bz2|xz)$/iu;
const IMAGE = /\.(?:png|jpe?g|webp|svg|gif|avif)$/iu;
/** Documentation links of a product page (ITC discovery.mjs related-document crawl). */
const RELATED_DOCUMENT_WORDS = /\b(?:docs?|documentation|datasheet|spec(?:s|ifications?)?|design|downloads?|schematics?|mechanical|hardware|electricals?|get[\s_-]*started)\b/iu;

/** Maximum official product photos fetched per run. */
export const MAX_OFFICIAL_IMAGES = 4;
const OFFICIAL_PHOTO_HINT = /\b(?:front|back|rear|top|bottom|reverse|obverse|board|product|hero|anverso|reverso)\b/iu;
export const CAD_WORDS = /\b(?:step|stp|cad|3d|mechanical|dxf|enclosure|design[\s_-]*files?)\b/iu;

function decodedPath(url: string): string {
  try { return decodeURIComponent(new URL(url).pathname); } catch { return ""; }
}

export function classifyAsset(url: string, label = ""): AssetKind {
  const path = decodedPath(url);
  const context = `${path} ${label}`.toLowerCase();
  if (/\.(?:step|stp)$/iu.test(path)) return "step";
  if (ECAD_DESIGN_FILE_PATTERN.test(path)) return "ecad";
  if (OTHER_CAD.test(path)) return "cad";
  if (ARCHIVE.test(path)) return "zip";
  if (/\.pdf$/iu.test(path)) {
    if (/schematic|(?:^|[\s_/.-])sch(?:$|[\s_.-])/u.test(context)) return "schematic";
    if (/pinout/u.test(context)) return "pinout";
    return "datasheet";
  }
  if (IMAGE.test(path)) return /pinout/u.test(context) ? "pinout" : "image";
  if (/\.[a-z0-9]{1,5}$/iu.test(path) && !/\.(?:html?|php|aspx?|jsp)$/iu.test(path)) return "page";
  // Extension-less download endpoints are CAD only when their own label says STEP.
  if (/\b(?:step|stp)\b/iu.test(label) && /download|file|asset|static|cad/iu.test(`${url} ${label}`)) return "cad";
  return "page";
}

export type DiscoveryResourceKind = "cad" | "schematic" | "pinout" | "other";
export function assetResourceKind(kind: AssetKind): DiscoveryResourceKind | null {
  switch (kind) {
    case "step": case "ecad": case "cad": case "zip": return "cad";
    case "schematic": return "schematic";
    case "pinout": return "pinout";
    case "datasheet": case "image": return "other";
    default: return null;
  }
}

/** Route priority of a CAD candidate: STEP, then STEP archive (unfetched archives rank here), then native ECAD, then the rest. */
function formatRank(asset: Pick<CrawlAsset, "kind" | "stepMembers" | "ecadMembers">): number {
  if (asset.kind === "step") return 0;
  if (asset.stepMembers !== null && asset.stepMembers.length > 0) return 1;
  if (asset.kind === "zip" && asset.stepMembers === null) return 1;
  if (asset.kind === "ecad" || (asset.ecadMembers !== null && asset.ecadMembers.length > 0)) return 2;
  return 3;
}

/** Orders CAD candidates: non-conflicting variant, STEP over other formats, model coverage, variant matches. */
export function compareCadCandidates(a: CrawlAsset, b: CrawlAsset): number {
  return Number(a.variantConflict) - Number(b.variantConflict)
    || Number(a.accessory === true) - Number(b.accessory === true)
    || Number(!a.usable) - Number(!b.usable)
    || formatRank(a) - formatRank(b)
    || b.coverage - a.coverage
    || (a.extraWords ?? 0) - (b.extraWords ?? 0)
    || b.variantMatches - a.variantMatches
    || a.locator.localeCompare(b.locator);
}

// ------------------------------------------------------------------ GitHub

export interface GithubRepoRef { readonly owner: string; readonly repo: string }

/** Recognizes github.com repo links. `blob` links become raw URLs; other links yield a repo reference. */
/**
 * Recognizes github.com repo links. `blob` links become raw URLs; other links yield a repository reference. A `tree`
 * link names the folder the publisher pointed to; files inside it are in scope without repeating the board name.
 */
export function parseGithubLink(url: string): { readonly repo: GithubRepoRef; readonly raw: string | null; readonly folder: string | null } | null {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.hostname !== "github.com" && parsed.hostname !== "www.github.com") return null;
  const [owner, repo, mode, ref, ...rest] = parsed.pathname.split("/").filter(Boolean);
  if (owner === undefined || repo === undefined || !/^[\w.-]+$/u.test(owner) || !/^[\w.-]+$/u.test(repo)) return null;
  const raw = (mode === "blob" || mode === "raw") && ref !== undefined && rest.length > 0
    ? `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${rest.join("/")}`
    : null;
  let folder: string | null = null;
  if (mode === "tree" && ref !== undefined && rest.length > 0) {
    try {
      const decoded = rest.map((part) => decodeURIComponent(part));
      if (!decoded.some((part) => part === "." || part === ".." || part.length === 0)) folder = decoded.join("/");
    } catch { folder = null; }
  }
  return { repo: { owner, repo: repo.replace(/\.git$/u, "") }, raw, folder };
}

export function githubTreeLocator(repo: GithubRepoRef): string {
  return `https://api.github.com/repos/${repo.owner}/${repo.repo}/git/trees/HEAD?recursive=1`;
}

export function parseGithubTree(json: string): { readonly paths: string[]; readonly truncated: boolean; readonly licensePaths: string[] } {
  try {
    const parsed = JSON.parse(json) as { tree?: Array<{ path?: unknown; type?: unknown }>; truncated?: unknown };
    const blobs = (parsed.tree ?? [])
      .filter((entry) => entry.type === "blob" && typeof entry.path === "string")
      .map((entry) => entry.path as string);
    const paths = blobs.filter((path) => /\.(?:step|stp|zip|pdf|kicad_pcb|brd|pcbdoc)$/iu.test(path)).slice(0, 2_000);
    // Top-level license files are recorded as references only; they are never fetched or redistributed.
    const licensePaths = blobs.filter((path) => /^(?:licen[cs]e|copying)(?:[._-][^/]*)?$/iu.test(path)).slice(0, 4);
    return { paths, truncated: parsed.truncated === true, licensePaths };
  } catch {
    return { paths: [], truncated: false, licensePaths: [] };
  }
}

function rawGithubLocator(repo: GithubRepoRef, path: string): string {
  return `https://raw.githubusercontent.com/${repo.owner}/${repo.repo}/HEAD/${path.split("/").map(encodeURIComponent).join("/")}`;
}

// ------------------------------------------------------------------ crawl

export interface CrawlPage {
  readonly locator: string;
  readonly mediaType: string;
  readonly byteSize: number;
  bytes(): Promise<Uint8Array>;
}

export interface CrawlFetchRequest {
  readonly locator: string;
  readonly role: "page" | "json" | "asset";
  readonly resourceKind: DiscoveryResourceKind | "product_page";
  readonly parent: string;
  readonly linkText: string;
  readonly basis: readonly string[];
  /** Non-registered host that this request needs approved (justification is already in `basis`). */
  readonly approveHost: string | null;
}

export interface CrawlPorts {
  fetchPage(request: CrawlFetchRequest): Promise<CrawlPage | null>;
  /** STEP member names of a ZIP, or an empty list when it has none or cannot be read. */
  zipStepMembers(bytes: Uint8Array): readonly string[];
  /** Native ECAD member names of a ZIP (KiCad, EAGLE, Altium, Gerber/Excellon). Optional; absent means ECAD archives are not evaluated. */
  zipEcadMembers?(bytes: Uint8Array): readonly string[];
  now(): number;
}

export interface CrawlInput {
  readonly manufacturer: string | null;
  readonly model: string;
  readonly variant: string | null;
  readonly publisherDomains: readonly string[];
  /** Normalized names the publisher uses for its GitHub organization (publisher name tokens, domain labels). */
  readonly ownerHints: readonly string[];
  readonly seeds: readonly CrawlPage[];
  /** Distinctive identifiers of the identity (SKU, part number). A page, link or file that names one matches fully. */
  readonly identifiers?: readonly string[];
  /** Official design repositories declared in the publisher registry; listed as if an official page linked them. */
  readonly officialRepositories?: readonly string[];
  readonly policy: DiscoveryPolicy;
  readonly initialRequests?: number;
  readonly initialBytes?: number;
}

export interface CrawlAsset {
  readonly locator: string;
  readonly kind: AssetKind;
  readonly resourceKind: DiscoveryResourceKind;
  readonly parent: string;
  readonly label: string;
  readonly justification: string;
  readonly approveHost: string | null;
  coverage: number;
  variantConflict: boolean;
  variantMatches: number;
  fetched: boolean;
  usable: boolean;
  stepMembers: readonly string[] | null;
  /** Native ECAD files inside a fetched archive, or the file itself for a single design file. */
  ecadMembers: readonly string[] | null;
  /** Locator of the license file of the official repository the asset came from. Reference only; never fetched. */
  licenseLocator: string | null;
  /** The file names an accessory (case, enclosure, add-on board...) that the identified model does not name. Never base geometry. */
  accessory?: boolean;
  /** File-name words beyond the model, manufacturer and format words; fewer means a more specific match. */
  extraWords?: number;
}

/** Accessory words (ITC accessoryLink): a file that names one of them documents something other than the board itself. */
const ACCESSORY_WORDS = new Set(["case", "enclosure", "housing", "shell", "cover", "lid", "bumper", "stand", "mount", "bracket", "holder", "printable", "addon", "accessory", "accessories", "shield", "shields", "hat", "cape", "carrier"]);
/** Format and packaging words that do not change what a file documents. */
const FORMAT_WORDS = new Set([
  "altium", "kicad", "eagle", "allegro", "orcad", "gerber", "gerbers", "pcb", "pcbdoc", "brd", "sch", "schematic", "schematics",
  "layout", "step", "stp", "zip", "cad", "files", "file", "design", "designs", "model", "models", "mechanical", "drawing",
  "3d", "d", "assembly", "board", "boards", "pdf", "r", "v", "rev", "revision", "hw", "hardware", "source", "sources", "electrical", "electricals",
  "downloads", "download", "content", "docs", "files", "assets", "static", "resources", "mechanicals", "products", "product",
]);
/** Component-library folders inside design repositories (ITC: parts, components, 3dmodels, footprints, packages3d, templates). */
export const LIBRARY_FOLDER = /(?:^|\/)(?:parts|components|3d[\s_-]?models|footprints|packages3d|templates|libraries|libs?|[^/]*\.pretty)\//iu;

/** True when a file or member name names an accessory (case, enclosure, add-on...) that the identity text does not name. */
export function isAccessoryName(name: string, identityText: string): boolean {
  const identity = new Set(alnumTokens(identityText));
  return fileNameWords(`https://member.invalid/${encodeURIComponent(name.split("/").pop() ?? name)}`).some((word) => ACCESSORY_WORDS.has(word) && !identity.has(word));
}

/** Words of the file name, with "add on" joined so it is recognized as one accessory word. */
function fileNameWords(locator: string): string[] {
  const name = decodedPath(locator).split("/").pop() ?? "";
  const words = alnumTokens(name.replace(/\.[a-z0-9_]{1,10}$/iu, ""));
  const joined: string[] = [];
  for (let index = 0; index < words.length; index += 1) {
    if (words[index] === "add" && words[index + 1] === "on") { joined.push("addon"); index += 1; continue; }
    joined.push(words[index]!);
  }
  return joined;
}

export interface CrawlResult {
  /** CAD candidates, best first. Fetched and usable candidates precede unfetched ones. */
  readonly cad: readonly CrawlAsset[];
  readonly documents: readonly CrawlAsset[];
  readonly stats: {
    readonly pagesFetched: number;
    readonly repositoryTrees: number;
    readonly requests: number;
    readonly bytes: number;
    readonly assetsFound: number;
    readonly stoppedBy: string | null;
  };
  readonly approvedHosts: ReadonlyMap<string, string>;
  readonly trace: readonly string[];
}

interface FrontierPage { locator: string; coverage: number; stub: boolean; depth: number; parent: string; label: string; basis: string; inherited: number }

function isHtmlMedia(mediaType: string): boolean {
  const media = mediaType.toLowerCase();
  return media.includes("html") || media.includes("xml");
}

function isJsonMedia(mediaType: string): boolean {
  return mediaType.toLowerCase().includes("json");
}

function officialHost(hostname: string, domains: readonly string[]): boolean {
  const host = hostname.toLowerCase();
  return domains.some((domain) => {
    const bare = domain.toLowerCase().replace(/^www\./u, "");
    return host === domain.toLowerCase() || host === bare || host.endsWith(`.${bare}`);
  });
}

function assetText(locator: string, label: string): string {
  const segments = decodedPath(locator).split("/").slice(-3).join(" ");
  return `${segments} ${label}`;
}

/**
 * Bounded breadth-first discovery over official pages. It never executes scripts, stays inside the publisher's
 * registered domains (plus asset hosts linked from verified official pages, or the publisher's GitHub organization),
 * and stops at the first exhausted limit of the policy. Network access is delegated to `ports`.
 */
export async function crawlOfficialDiscovery(input: CrawlInput, ports: CrawlPorts, signal: AbortSignal): Promise<CrawlResult> {
  const policy = input.policy;
  const tokens = modelTokens(input.manufacturer, input.model);
  const started = ports.now();
  const trace: string[] = [];
  let requests = input.initialRequests ?? 0;
  let bytes = input.initialBytes ?? 0;
  let stoppedBy: string | null = null;
  let pagesFetched = 0;
  let treesFetched = 0;
  const visited = new Set(input.seeds.map((seed) => seed.locator));
  const assets = new Map<string, CrawlAsset>();
  const repos = new Map<string, { repo: GithubRepoRef; parent: string; folders: Set<string> }>();
  const approvedHosts = new Map<string, string>();
  const ownerHints = new Set(input.ownerHints.map((hint) => hint.toLowerCase().replace(/[^a-z0-9]/gu, "")).filter(Boolean));

  const withinBudget = (): boolean => {
    if (ports.now() - started > policy.maxRunMs) { stoppedBy ??= "maxRunMs"; return false; }
    if (requests >= policy.maxRequests) { stoppedBy ??= "maxRequests"; return false; }
    if (bytes >= policy.maxTotalBytes) { stoppedBy ??= "maxTotalBytes"; return false; }
    return true;
  };
  const fetchCounted = async (request: CrawlFetchRequest): Promise<CrawlPage | null> => {
    signal.throwIfAborted();
    requests += 1;
    const page = await ports.fetchPage(request);
    if (page !== null) bytes += page.byteSize;
    trace.push(`${page === null ? "FAIL" : "ok  "} ${request.role} ${request.locator}`);
    return page;
  };
  const addAsset = (asset: CrawlAsset): void => {
    const previous = assets.get(asset.locator);
    if (previous === undefined) { assets.set(asset.locator, asset); return; }
    if (asset.coverage > previous.coverage) previous.coverage = asset.coverage;
  };

  const identifiers = (input.identifiers ?? []).filter((value) => value.trim().length > 0);
  /** Words of the identity (model, manufacturer, variant, identifiers); they are never "extra" or "accessory" words. */
  const identityWords = new Set([
    ...alnumTokens(input.model), ...alnumTokens(input.manufacturer ?? ""), ...alnumTokens(input.variant ?? ""),
    ...identifiers.flatMap((value) => alnumTokens(value)), ...input.ownerHints.flatMap((hint) => alnumTokens(hint)),
  ]);
  /** Model-name coverage, or full coverage when the text names a distinctive identifier (SKU) of the identity. */
  const coverageOf = (text: string): number => identifierMentioned(identifiers, text) ? 1 : nameCoverage(tokens, text);

  /** `inherited`: identity coverage of the page whose own data payload this is (0 for ordinary pages). */
  const analyze = (page: CrawlPage, html: Uint8Array, depth: number, next: Map<string, FrontierPage>, inherited = 0): void => {
    const identity = pageIdentityText(html, page.locator);
    const pageCoverage = Math.max(coverageOf(identity), inherited);
    const verified = pageCoverage >= policy.minimumNameCoverage;
    const stub = html.byteLength < 4_000 && plainText(new TextDecoder("utf-8", { fatal: false }).decode(html)).length < 200;
    for (const link of extractDiscoveryLinks(html, page.locator)) {
      const url = new URL(link.url);
      const github = parseGithubLink(link.url);
      if (github !== null) {
        const owner = github.repo.owner.toLowerCase().replace(/[^a-z0-9]/gu, "");
        if (!ownerHints.has(owner)) continue;
        const rawKind = github.raw === null ? null : classifyAsset(github.raw, link.text);
        if (github.raw !== null && rawKind !== null && ["step", "ecad", "zip"].includes(rawKind)) {
          addAsset(makeAsset(github.raw, rawKind, page.locator, link.text, verified, pageCoverage, `official GitHub repository ${github.repo.owner}/${github.repo.repo} linked from ${page.locator}`, "raw.githubusercontent.com"));
        } else {
          const key = `${github.repo.owner}/${github.repo.repo}`.toLowerCase();
          const entry = repos.get(key) ?? { repo: github.repo, parent: page.locator, folders: new Set<string>() };
          // ITC repositoryFileScope: a linked folder whose own name documents the board scopes every file inside it.
          if (github.folder !== null && coverageOf(github.folder) >= policy.minimumNameCoverage) entry.folders.add(github.folder);
          repos.set(key, entry);
        }
        continue;
      }
      const official = officialHost(url.hostname, input.publisherDomains);
      const kind = classifyAsset(link.url, link.text);
      if (kind === "image") {
        // Official product photos (front/rear of the board) only from official hosts of a verified or name-matching page.
        const imageText = assetText(link.url, link.text);
        const named = coverageOf(imageText) >= policy.minimumNameCoverage;
        if (official && (named || (verified && OFFICIAL_PHOTO_HINT.test(imageText)))) {
          addAsset(makeAsset(link.url, "image", page.locator, link.text, verified, pageCoverage, `official photo linked from ${page.locator}`, null));
        }
        continue;
      }
      if (kind === "page") {
        if (!official || depth + 1 > policy.maxDepth) continue;
        // The page's own data payload carries the page identity; it is followed only from a verified page.
        const payload = link.source === "data_payload" && verified;
        const own = coverageOf(assetText(link.url, link.text));
        const coverage = payload ? Math.max(own, pageCoverage) : own;
        const redirect = link.source === "meta_refresh" || link.source === "js_redirect";
        // ITC related-document crawl: from a verified product page, same-host documentation links (datasheet,
        // design files, downloads) are followed even when they do not repeat the board name. They rank below
        // name-matching pages and their own identity is checked again when analyzed.
        const related = verified && url.hostname === new URL(page.locator).hostname && !payload
          && RELATED_DOCUMENT_WORDS.test(`${decodedPath(link.url)} ${link.text}`);
        if (coverage < policy.minimumNameCoverage && !(redirect && stub) && !related) continue;
        const previous = next.get(link.url);
        if (previous === undefined || coverage > previous.coverage) {
          next.set(link.url, {
            locator: link.url, coverage, stub, depth: depth + 1, parent: page.locator, label: link.text,
            basis: payload ? `data payload of verified page ${page.locator} (identity coverage ${pageCoverage.toFixed(2)})` : `${link.source} link, name coverage ${coverage.toFixed(2)}`,
            inherited: payload ? pageCoverage : 0,
          });
        }
        continue;
      }
      let approveHost: string | null = null;
      let justification = `linked from official page ${page.locator}`;
      if (!official) {
        if (!(verified && (kind === "step" || kind === "ecad" || kind === "zip" || kind === "cad"))) continue;
        approveHost = url.hostname.toLowerCase();
        justification = `asset host ${approveHost} linked from verified official page ${page.locator} (identity coverage ${pageCoverage.toFixed(2)})`;
      }
      const own = coverageOf(assetText(link.url, link.text));
      if (own < policy.minimumNameCoverage && !verified) continue;
      if (kind === "zip" && own < policy.minimumNameCoverage && !CAD_WORDS.test(`${link.text} ${decodedPath(link.url)}`)) continue;
      addAsset(makeAsset(link.url, kind, page.locator, link.text, verified, pageCoverage, justification, approveHost));
    }
  };

  const makeAsset = (locator: string, kind: AssetKind, parent: string, label: string, verified: boolean, pageCoverage: number, justification: string, approveHost: string | null): CrawlAsset => {
    const own = coverageOf(assetText(locator, label));
    const compat = variantCompatibility(input.variant, `${decodedPath(locator)} ${label}`);
    // Folder names describe the resource as much as file names ("uno-rev3-smd/…/A000073-cad-files.zip").
    const pathWords = [...alnumTokens(decodedPath(locator).split("/").slice(-4, -1).join(" ")), ...fileNameWords(locator)];
    const words = [...pathWords, ...alnumTokens(label).filter((word) => ACCESSORY_WORDS.has(word))];
    const accessory = words.some((word) => ACCESSORY_WORDS.has(word) && !identityWords.has(word));
    const extraWords = new Set(pathWords.filter((word) => !identityWords.has(word) && !FORMAT_WORDS.has(word) && !/^\d+$/u.test(word) && word.length > 1)).size;
    return {
      locator, kind, resourceKind: assetResourceKind(kind) ?? "other", parent, label, justification, approveHost,
      // A verified product page vouches for its own downloads, but a name-matching asset still outranks a nondescript one.
      coverage: own >= policy.minimumNameCoverage ? own : verified ? pageCoverage * 0.6 : own, variantConflict: compat.conflict, variantMatches: compat.matches,
      fetched: false, usable: false, stepMembers: null, ecadMembers: null, licenseLocator: null, accessory, extraWords,
    };
  };

  // Breadth-first over official pages; the seeds are the already retrieved entry pages.
  let level: Array<{ page: CrawlPage; depth: number; inherited: number }> = input.seeds.filter((seed) => isHtmlMedia(seed.mediaType)).map((page) => ({ page, depth: 0, inherited: 0 }));
  while (level.length > 0 && stoppedBy === null) {
    const next = new Map<string, FrontierPage>();
    for (const { page, depth, inherited } of level) {
      if (!withinBudget()) break;
      analyze(page, await page.bytes(), depth, next, inherited);
    }
    level = [];
    const ranked = [...next.values()].filter((entry) => !visited.has(entry.locator))
      .sort((a, b) => b.coverage - a.coverage || Number(b.stub) - Number(a.stub) || a.locator.localeCompare(b.locator));
    for (const entry of ranked) {
      if (pagesFetched >= policy.maxCandidatePages) { stoppedBy ??= "maxCandidatePages"; break; }
      if (!withinBudget()) break;
      visited.add(entry.locator);
      pagesFetched += 1;
      const fetched = await fetchCounted({
        locator: entry.locator, role: "page", resourceKind: "product_page", parent: entry.parent, linkText: entry.label,
        basis: [`official page reached at depth ${entry.depth}: ${entry.basis}`], approveHost: null,
      });
      if (fetched !== null && (isHtmlMedia(fetched.mediaType) || (entry.inherited > 0 && isJsonMedia(fetched.mediaType)))) {
        level.push({ page: fetched, depth: entry.depth, inherited: entry.inherited });
      }
    }
  }
  const pageStop = stoppedBy;

  // Registry-declared official repositories. The parent is the first retrieved entry page (its publisher's source).
  const declaredParent = input.seeds[0]?.locator ?? null;
  for (const declared of input.officialRepositories ?? []) {
    const github = parseGithubLink(declared);
    if (github === null || declaredParent === null) continue;
    const key = `${github.repo.owner}/${github.repo.repo}`.toLowerCase();
    if (!repos.has(key)) repos.set(key, { repo: github.repo, parent: declaredParent, folders: new Set<string>() });
  }

  // Official GitHub repositories linked from official pages: tree listing through the API, files through raw URLs.
  if (pageStop === null || pageStop === "maxCandidatePages") {
    for (const { repo, parent, folders } of repos.values()) {
      if (treesFetched >= policy.maxRepositoryTrees) break;
      if (!withinBudget()) break;
      treesFetched += 1;
      const justification = `official GitHub repository ${repo.owner}/${repo.repo} linked from ${parent}`;
      const tree = await fetchCounted({
        locator: githubTreeLocator(repo), role: "json", resourceKind: "other", parent, linkText: `${repo.owner}/${repo.repo}`,
        basis: [justification], approveHost: "api.github.com",
      });
      if (tree === null) continue;
      approvedHosts.set("api.github.com", justification);
      const listing = parseGithubTree(new TextDecoder().decode(await tree.bytes()));
      for (const path of listing.paths) {
        // Component-library models (connectors, packages) are not the board; ITC excludes them the same way.
        if (LIBRARY_FOLDER.test(path)) continue;
        const locator = rawGithubLocator(repo, path);
        const kind = classifyAsset(locator, path);
        if (assetResourceKind(kind) === null) continue;
        const inFolder = [...folders].some((folder) => path === folder || path.startsWith(`${folder}/`));
        const own = inFolder ? 1 : coverageOf(path);
        if (own < policy.minimumNameCoverage) continue;
        approvedHosts.set("raw.githubusercontent.com", justification);
        const asset = makeAsset(locator, kind, parent, path, false, 0, justification, "raw.githubusercontent.com");
        const licensePath = listing.licensePaths[0];
        asset.licenseLocator = licensePath === undefined ? null : rawGithubLocator(repo, licensePath);
        addAsset(asset);
      }
      if (listing.truncated) trace.push(`github tree truncated ${repo.owner}/${repo.repo}`);
    }
  }

  // Fetch the best CAD candidates; competitors of the winning format are compared by coverage and variant.
  const cadAssets = [...assets.values()].filter((asset) => asset.resourceKind === "cad").sort(compareCadCandidates);
  let cadFetches = 0;
  let totalFetches = 0;
  let winnerRank: number | null = null;

  /** Fetches one CAD candidate and records whether it holds STEP or native ECAD members. */
  const fetchCadAsset = async (asset: CrawlAsset, role: "base" | "complement"): Promise<void> => {
    totalFetches += 1;
    if (asset.approveHost !== null) approvedHosts.set(asset.approveHost, asset.justification);
    const page = await fetchCounted({
      locator: asset.locator, role: "asset", resourceKind: "cad", parent: asset.parent, linkText: asset.label,
      basis: [asset.justification, `${role === "base" ? "CAD candidate" : "complementary CAD/ECAD candidate"} ${asset.kind}, name coverage ${asset.coverage.toFixed(2)}`], approveHost: asset.approveHost,
    });
    if (page === null) return;
    asset.fetched = true;
    const data = page.byteSize > 0 && (asset.kind === "zip" || page.mediaType.toLowerCase().includes("zip")) ? await page.bytes() : null;
    if (data !== null) {
      const members = ports.zipStepMembers(data);
      asset.stepMembers = members;
      asset.usable = members.length > 0;
      if (!asset.usable && ports.zipEcadMembers !== undefined) {
        const ecad = ports.zipEcadMembers(data);
        asset.ecadMembers = ecad;
        asset.usable = ecad.length > 0;
      }
      if (asset.usable) {
        const names = asset.stepMembers !== null && asset.stepMembers.length > 0 ? members : (asset.ecadMembers ?? []);
        asset.coverage = Math.max(asset.coverage, ...names.map((member) => coverageOf(member)));
        const compat = variantCompatibility(input.variant, `${decodedPath(asset.locator)} ${asset.label} ${names.join(" ")}`);
        asset.variantConflict = compat.conflict;
        asset.variantMatches = compat.matches;
      }
    } else if (asset.kind === "ecad") {
      asset.ecadMembers = [decodedPath(asset.locator).split("/").pop() ?? asset.locator];
      asset.usable = !isHtmlMedia(page.mediaType);
    } else {
      asset.usable = asset.kind === "step" && !isHtmlMedia(page.mediaType);
    }
  };

  // Phase 1, base geometry: the best candidates of the winning format. Stops fetching competitors once one is usable.
  const baseFetched = new Set<CrawlAsset>();
  let winnerCoverage = 0;
  let winnerExtra = 0;
  for (const asset of cadAssets) {
    if (cadFetches >= policy.maxCadAssetFetches || totalFetches >= policy.maxAssets) break;
    if (!withinBudget()) break;
    // Accessories (cases, enclosures, add-on boards) are never the board's base geometry.
    if (asset.accessory === true) continue;
    if (winnerRank !== null && (formatRank(asset) > winnerRank || asset.variantConflict)) break;
    // Once a base is usable, a file whose name adds words the identity lacks ("-Wireless-", "-PoE-") documents another variant.
    if (winnerRank !== null && (asset.extraWords ?? 0) > winnerExtra) continue;
    cadFetches += 1;
    baseFetched.add(asset);
    await fetchCadAsset(asset, "base");
    if (asset.usable && winnerRank === null) { winnerRank = formatRank(asset); winnerCoverage = asset.coverage; winnerExtra = asset.extraWords ?? 0; }
  }

  // Phase 2, complementary resources: a usable base model does not end the search. Other STEP files (graphics),
  // native ECAD designs and their archives are fetched too, with their own budget. Variant conflicts stay excluded.
  let complementFetches = 0;
  for (const asset of cadAssets) {
    if (winnerRank === null) break;
    if (complementFetches >= policy.maxCadAssetFetches || totalFetches >= policy.maxAssets) break;
    if (!withinBudget()) break;
    if (baseFetched.has(asset) || asset.variantConflict || asset.kind === "cad" || asset.accessory === true) continue;
    // A complement documents the same board: it may not match the identity worse than the base model did.
    if (asset.coverage < winnerCoverage || (asset.extraWords ?? 0) > winnerExtra) continue;
    complementFetches += 1;
    await fetchCadAsset(asset, "complement");
  }

  // Supporting documents: schematic, pinout, datasheet (mechanical/dimension sheets), then official product photos.
  const documentOrder: Record<string, number> = { schematic: 0, pinout: 1, datasheet: 2, image: 3 };
  const documents = [...assets.values()].filter((asset) => asset.resourceKind !== "cad")
    .sort((a, b) => (documentOrder[a.kind] ?? 9) - (documentOrder[b.kind] ?? 9) || b.coverage - a.coverage || a.locator.localeCompare(b.locator));
  let documentFetches = 0;
  let imageFetches = 0;
  for (const asset of documents) {
    const isImage = asset.kind === "image";
    if (totalFetches >= policy.maxAssets) break;
    if (isImage ? imageFetches >= MAX_OFFICIAL_IMAGES : documentFetches >= policy.maxDocumentPages) continue;
    if (!withinBudget()) break;
    if (isImage) imageFetches += 1; else documentFetches += 1;
    totalFetches += 1;
    if (asset.approveHost !== null) approvedHosts.set(asset.approveHost, asset.justification);
    const page = await fetchCounted({
      locator: asset.locator, role: "asset", resourceKind: asset.resourceKind, parent: asset.parent, linkText: asset.label,
      basis: [asset.justification, `${asset.kind} document, name coverage ${asset.coverage.toFixed(2)}`], approveHost: asset.approveHost,
    });
    asset.fetched = page !== null;
    asset.usable = page !== null;
  }

  return {
    cad: cadAssets.sort(compareCadCandidates),
    documents: documents.filter((asset) => asset.fetched),
    stats: { pagesFetched, repositoryTrees: treesFetched, requests, bytes, assetsFound: assets.size, stoppedBy },
    approvedHosts,
    trace,
  };
}
