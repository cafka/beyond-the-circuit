import { readdir, readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { z } from "zod";
import {
  OfficialPublisherDescriptorSchema,
  SourceCandidateSchema,
  SourceFindingsSchema,
  type OfficialPublisherDescriptor,
  type ResourceKind,
  type SourceCandidate,
  type SourceFindings,
} from "@btc/shared";
import type { DiscoveryInput, InspectionInput, SourceAdapter } from "../../../ports/sourceAdapter";
import { normalizeIdentityForComparison } from "../../../application/identityVerifier";
import { ConfigurableOfficialPublisherAdapter } from "./officialPublisherAdapter";
import { DEFAULT_DISCOVERY_POLICY, DiscoveryPolicySchema, modelTokens, type DiscoveryPolicy } from "./officialDiscovery";

/** Data-driven registry of official publishers. No board names live in code. */
export const PublisherRegistrySchema = z.strictObject({
  schema_version: z.literal("btc-official-publisher-registry/1.0"),
  publishers: z.array(z.strictObject({
    name: z.string().trim().min(1),
    aliases: z.array(z.string().trim().min(1)),
    domains: z.array(z.string().trim().min(1).regex(/^[a-z0-9.-]+$/)).min(1),
    /** Official entry pages. {query} = URL-encoded commercial model, {model_slug} = hyphenated lowercase model, {model_short_slug} = same without the manufacturer words. */
    entry_urls: z.array(z.string().trim().min(1)),
    /**
     * Official design repositories of the publisher (https://github.com/<owner>/<repo>). They are listed like a
     * repository linked from an official page; files still need to name the board (or sit in a folder that does).
     */
    repositories: z.array(z.string().trim().url().regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/?$/u)).optional(),
  })),
});
export type PublisherRegistry = z.infer<typeof PublisherRegistrySchema>;
export type PublisherRegistryEntry = PublisherRegistry["publishers"][number];

export interface LoadedPublisherCatalog {
  readonly descriptors: readonly OfficialPublisherDescriptor[];
  readonly descriptorAdapters: readonly ConfigurableOfficialPublisherAdapter[];
  readonly registry: PublisherRegistry;
  readonly discoveryPolicy: DiscoveryPolicy;
  readonly warnings: readonly string[];
}

/** Reads every versioned descriptor JSON in a directory plus the publisher registry. Invalid files are reported, not trusted. */
export async function loadPublisherCatalog(directory: string): Promise<LoadedPublisherCatalog> {
  const warnings: string[] = [];
  const descriptors: OfficialPublisherDescriptor[] = [];
  const adapters: ConfigurableOfficialPublisherAdapter[] = [];
  let registry: PublisherRegistry = { schema_version: "btc-official-publisher-registry/1.0", publishers: [] };
  let discoveryPolicy: DiscoveryPolicy = DEFAULT_DISCOVERY_POLICY;
  let names: string[] = [];
  try {
    names = (await readdir(directory)).filter((name) => extname(name) === ".json").sort();
  } catch {
    warnings.push("publisher_catalog_directory_missing");
  }
  for (const name of names) {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(resolve(directory, name), "utf8")) as unknown;
    } catch {
      warnings.push(`publisher_catalog_unreadable:${name}`);
      continue;
    }
    const asRegistry = PublisherRegistrySchema.safeParse(raw);
    if (asRegistry.success) {
      registry = { ...registry, publishers: [...registry.publishers, ...asRegistry.data.publishers] };
      continue;
    }
    const asPolicy = DiscoveryPolicySchema.safeParse(raw);
    if (asPolicy.success) {
      discoveryPolicy = asPolicy.data;
      continue;
    }
    const asDescriptor = OfficialPublisherDescriptorSchema.safeParse(raw);
    if (!asDescriptor.success) {
      warnings.push(`publisher_catalog_invalid:${name}`);
      continue;
    }
    try {
      adapters.push(new ConfigurableOfficialPublisherAdapter(asDescriptor.data));
      descriptors.push(asDescriptor.data);
    } catch (error) {
      warnings.push(`publisher_descriptor_rejected:${name}:${error instanceof Error ? error.message : "invalid"}`);
    }
  }
  return { descriptors, descriptorAdapters: adapters, registry, discoveryPolicy, warnings };
}

function norm(value: string): string {
  return normalizeIdentityForComparison(value);
}

export function findRegistryPublisher(
  registry: PublisherRegistry,
  manufacturer: string | null,
): PublisherRegistryEntry | null {
  if (manufacturer === null) return null;
  const wanted = norm(manufacturer);
  return registry.publishers.find((entry) =>
    [entry.name, ...entry.aliases].some((candidate) => norm(candidate) === wanted)) ?? null;
}

function slug(value: string): string {
  return value.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "");
}

/**
 * Model words without the manufacturer and registered publisher-name words, keeping the original spelling
 * ("Arduino Uno Rev3" -> "uno-rev3"; "Coral Dev Board Micro" from publisher "Google Coral" -> "dev-board-micro").
 */
function shortSlug(publisherNames: readonly (string | null)[], model: string): string {
  const drop = new Set(publisherNames.flatMap((name) => name === null ? [] : slug(name).split("-")));
  const words = slug(model).split("-").filter((word) => word.length > 0);
  const kept = words.filter((word) => !drop.has(word));
  return (kept.length > 0 ? kept : words).join("-");
}

const REVISION_PATTERN = /(?<![\p{L}\p{N}])(?:rev(?:ision)?\.?|r)[\s_-]*(\d+(?:\.\d+)?)(?![\p{L}\p{N}])/iu;

/**
 * Equivalent spellings of the identified model that publishers use in URLs and titles. Only the revision designator
 * changes ("R3", "Rev3"); when the identity has a PCB revision that the model name omits, the revision is appended.
 * The identity itself is never changed, and every spelling is verified later against the page identity.
 */
export function modelSpellings(model: string, pcbRevision: string | null): string[] {
  const out = [model];
  const add = (value: string): void => { const trimmed = value.replace(/\s+/gu, " ").trim(); if (!out.includes(trimmed)) out.push(trimmed); };
  const spell = (value: string): void => {
    const match = REVISION_PATTERN.exec(value);
    if (match === null) return;
    const number = match[1]!;
    for (const form of [`R${number}`, `Rev${number}`, `Rev ${number}`]) add(value.replace(REVISION_PATTERN, form));
  };
  spell(model);
  const revision = pcbRevision === null ? null : REVISION_PATTERN.exec(pcbRevision);
  if (revision !== null && REVISION_PATTERN.exec(model) === null) {
    const extended = `${model} R${revision[1]}`;
    add(extended);
    spell(extended);
  }
  return out.slice(0, 6);
}

/**
 * Generic official-publisher discovery for boards with no versioned descriptor: emits only the
 * publisher's registered entry pages. Linked documents are discovered after retrieval from stored HTML.
 * It performs no network access and never claims the entry page documents the board.
 */
export class RegistryEntryPageAdapter implements SourceAdapter {
  readonly id = "official-publisher-registry";
  readonly version = "1.0.0";
  readonly official = true;
  readonly resource_kinds: readonly ResourceKind[] = ["product_page"];

  constructor(private readonly registry: PublisherRegistry) {}

  async discover(input: DiscoveryInput, signal: AbortSignal): Promise<readonly SourceCandidate[]> {
    signal.throwIfAborted();
    if (input.phase !== "official" || input.resource_kind !== "product_page") return [];
    const scope = input.identity_scope.applicability;
    const publisher = findRegistryPublisher(this.registry, scope.manufacturer);
    if (publisher === null || scope.commercial_model === null) return [];
    const candidates: SourceCandidate[] = [];
    const seen = new Set<string>();
    const spellings = modelSpellings(scope.commercial_model, scope.pcb_revision);
    for (const [index, template] of publisher.entry_urls.entries()) {
      // The tokenized short slug (previous behaviour) stays first; the spelling-preserving one follows.
      const forms = spellings.flatMap((model, variantIndex) => [
        { model, variantIndex, short: slug(modelTokens(scope.manufacturer, model).join(" ")) },
        { model, variantIndex, short: shortSlug([scope.manufacturer], model) },
        { model, variantIndex, short: shortSlug([scope.manufacturer, publisher.name, ...publisher.aliases], model) },
      ]);
      let emitted = 0;
      for (const { model, variantIndex, short } of forms) {
        if (emitted >= 4) break;
        const locator = template
          .replaceAll("{query}", encodeURIComponent(model))
          .replaceAll("{model_slug}", slug(model))
          .replaceAll("{model_short_slug}", short);
        if (seen.has(locator)) continue;
        try {
          const url = new URL(locator);
          if (url.protocol !== "https:" || !publisher.domains.some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`))) continue;
        } catch {
          continue;
        }
        seen.add(locator);
        const ordinal = emitted;
        emitted += 1;
        candidates.push(SourceCandidateSchema.parse({
          schema_version: input.identity_scope.schema_version,
          // The first locator of each template keeps its previous id.
          id: `${this.id}:${slug(publisher.name)}:entry-${index + 1}${ordinal === 0 ? "" : `-alt-${ordinal}`}`,
          publisher: publisher.name,
          official: true,
          locator,
          resource_kind: "product_page",
          publication_date: null,
          applicability: scope,
          discovery_basis: [
            "registered official publisher entry page; availability and board relevance not verified",
            ...(variantIndex === 0 ? [] : [`equivalent revision spelling of the identified model: "${model}"`]),
          ],
        }));
      }
    }
    return candidates;
  }

  async inspect(input: InspectionInput, signal: AbortSignal): Promise<SourceFindings> {
    signal.throwIfAborted();
    return SourceFindingsSchema.parse({
      schema_version: input.source.schema_version,
      source_id: input.source.id,
      adapter: { id: this.id, version: this.version },
      artifact: { id: input.artifact.id, sha256: input.artifact.sha256, byte_size: input.artifact.byte_size, media_type: input.artifact.media_type },
      inspected_at: new Date().toISOString(),
      result: "unsupported",
      verification: "not_performed",
      unverified_findings: [],
      warnings: ["Registry entry pages are inspected through stored-text evidence, not adapter selectors"],
    });
  }
}
