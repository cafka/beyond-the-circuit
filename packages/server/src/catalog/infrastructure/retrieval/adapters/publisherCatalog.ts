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
    for (const [index, template] of publisher.entry_urls.entries()) {
      const locator = template
        .replaceAll("{query}", encodeURIComponent(scope.commercial_model))
        .replaceAll("{model_slug}", slug(scope.commercial_model))
        .replaceAll("{model_short_slug}", slug(modelTokens(scope.manufacturer, scope.commercial_model).join(" ")));
      try {
        const url = new URL(locator);
        if (url.protocol !== "https:" || !publisher.domains.some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`))) continue;
      } catch {
        continue;
      }
      candidates.push(SourceCandidateSchema.parse({
        schema_version: input.identity_scope.schema_version,
        id: `${this.id}:${slug(publisher.name)}:entry-${index + 1}`,
        publisher: publisher.name,
        official: true,
        locator,
        resource_kind: "product_page",
        publication_date: null,
        applicability: scope,
        discovery_basis: ["registered official publisher entry page; availability and board relevance not verified"],
      }));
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
