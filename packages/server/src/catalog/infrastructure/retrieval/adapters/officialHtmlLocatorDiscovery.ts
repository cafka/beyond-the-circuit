import { normalizeSafeHttpsLocator } from "../../../ports/resourceRetriever";

export const OFFICIAL_LOCATOR_KINDS = [
  "schematic",
  "pinout",
  "component",
  "bom",
  "mechanical",
  "cad",
  "image",
  "revision_note",
] as const;

export type OfficialLocatorKind = typeof OFFICIAL_LOCATOR_KINDS[number];

export interface OfficialHtmlLocatorFinding {
  readonly exact_locator: string;
  readonly kinds: readonly OfficialLocatorKind[];
  readonly source_pointer: string;
  readonly link_text: string;
  readonly media_type_hint: string | null;
}

const ATTRIBUTE_PATTERN = /\b(?:href|src|data-src)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/giu;
const SOURCE_SET_PATTERN = /\b(?:srcset|data-srcset)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/giu;
const TAG_PATTERN = /<(a|link|img|source)\b([^>]*?)(?:>([\s\S]*?)<\/a\s*>|\s*\/?>)/giu;

function decodeHtml(value: string): string {
  return value
    .replace(/&amp;/giu, "&")
    .replace(/&quot;/giu, "\"")
    .replace(/&#39;|&apos;/giu, "'")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">");
}

function plainText(value: string): string {
  return decodeHtml(value.replace(/<[^>]*>/gu, " "))
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 500);
}

function mediaTypeHint(locator: string, tagName: string): string | null {
  const pathname = new URL(locator).pathname.toLowerCase();
  if (tagName === "img" || /\.(?:avif|gif|jpe?g|png|svg|webp)$/u.test(pathname)) return "image/*";
  if (pathname.endsWith(".pdf")) return "application/pdf";
  if (pathname.endsWith(".zip")) return "application/zip";
  if (/\.(?:step|stp)$/u.test(pathname)) return "model/step";
  if (pathname.endsWith(".dxf")) return "image/vnd.dxf";
  if (pathname.endsWith(".dwg")) return "image/vnd.dwg";
  return null;
}

function classify(locator: string, context: string, tagName: string): OfficialLocatorKind[] {
  const haystack = `${locator} ${context}`.normalize("NFKC").toLowerCase();
  const kinds = new Set<OfficialLocatorKind>();
  if (/schematic|circuit[\s_-]*diagram/u.test(haystack)) kinds.add("schematic");
  if (/pinout|gpio|pin[\s_-]*(?:header|assignment)|40[\s_-]*pin/u.test(haystack)) kinds.add("pinout");
  if (/\bbom\b|bill[\s_-]*of[\s_-]*materials/u.test(haystack)) kinds.add("bom");
  if (/\bcomponent(?:s)?\b|bcm2712|2712zpk|\brp1\b|power[\s_-]*management|\bpmic\b/u.test(haystack)) kinds.add("component");
  if (/mechanical|dimension(?:s|al)?|outline|mounting[\s_-]*hole|drawing|footprint|\.dxf\b|\.dwg\b/u.test(haystack)) kinds.add("mechanical");
  if (/\bcad\b|\bstep\b|\.stp\b|\.step\b|3d[\s_-]*model|design[\s_-]*files?/u.test(haystack)) kinds.add("cad");
  if (/revision|errata|product[\s_-]*change|change[\s_-]*notice|\bpcn\b/u.test(haystack)) kinds.add("revision_note");
  if (tagName === "img" || /\.(?:avif|gif|jpe?g|png|svg|webp)(?:$|[?#])/u.test(haystack)) kinds.add("image");
  return [...kinds];
}

function officialHostname(hostname: string, publisherDomains: readonly string[]): boolean {
  const normalized = hostname.toLowerCase();
  return publisherDomains.some((domain) => {
    const publisher = domain.toLowerCase();
    return normalized === publisher || normalized.endsWith(`.${publisher.replace(/^www\./u, "")}`);
  });
}

function sourceSetUrls(value: string): string[] {
  return value.split(",").map((item) => item.trim().split(/\s+/u, 1)[0] ?? "").filter(Boolean);
}

/** Extracts exact official locators from already retrieved HTML. It performs no network access. */
export function extractOfficialHtmlLocators(input: {
  readonly html: string | Uint8Array;
  readonly baseLocator: string;
  readonly publisherDomains: readonly string[];
}): OfficialHtmlLocatorFinding[] {
  const html = typeof input.html === "string" ? input.html : new TextDecoder("utf-8", { fatal: false }).decode(input.html);
  const findings = new Map<string, { locator: string; kinds: Set<OfficialLocatorKind>; pointers: Set<string>; texts: Set<string>; media: string | null }>();
  let tagMatch: RegExpExecArray | null;
  let tagIndex = 0;
  while ((tagMatch = TAG_PATTERN.exec(html)) !== null) {
    tagIndex += 1;
    const tagName = tagMatch[1]!.toLowerCase();
    const attributes = tagMatch[2] ?? "";
    const context = plainText(`${attributes} ${tagMatch[3] ?? ""}`);
    const rawUrls: string[] = [];
    ATTRIBUTE_PATTERN.lastIndex = 0;
    let attribute: RegExpExecArray | null;
    while ((attribute = ATTRIBUTE_PATTERN.exec(attributes)) !== null) {
      rawUrls.push(attribute[1] ?? attribute[2] ?? attribute[3] ?? "");
    }
    SOURCE_SET_PATTERN.lastIndex = 0;
    while ((attribute = SOURCE_SET_PATTERN.exec(attributes)) !== null) {
      rawUrls.push(...sourceSetUrls(attribute[1] ?? attribute[2] ?? attribute[3] ?? ""));
    }
    for (const raw of rawUrls) {
      if (raw.length === 0 || raw.startsWith("data:") || raw.startsWith("javascript:")) continue;
      let locator: string;
      try {
        locator = normalizeSafeHttpsLocator(new URL(decodeHtml(raw), input.baseLocator).toString());
      } catch {
        continue;
      }
      const url = new URL(locator);
      if (!officialHostname(url.hostname, input.publisherDomains)) continue;
      const kinds = classify(locator, context, tagName);
      if (kinds.length === 0) continue;
      const current = findings.get(locator) ?? {
        locator,
        kinds: new Set<OfficialLocatorKind>(),
        pointers: new Set<string>(),
        texts: new Set<string>(),
        media: mediaTypeHint(locator, tagName),
      };
      for (const kind of kinds) current.kinds.add(kind);
      current.pointers.add(`${tagName}[${tagIndex}]`);
      if (context.length > 0) current.texts.add(context);
      current.media ??= mediaTypeHint(locator, tagName);
      findings.set(locator, current);
    }
  }
  return [...findings.values()]
    .map((finding) => ({
      exact_locator: finding.locator,
      kinds: [...finding.kinds].sort(),
      source_pointer: [...finding.pointers].sort().join(","),
      link_text: [...finding.texts].join(" | ").slice(0, 1_000),
      media_type_hint: finding.media,
    }))
    .sort((left, right) => left.exact_locator.localeCompare(right.exact_locator));
}
