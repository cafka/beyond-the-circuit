import {
  OfficialPublisherDescriptorSchema,
  SourceCandidateSchema,
  SourceFindingsSchema,
  UnverifiedSourceFindingSchema,
  type AdapterInspectionContract,
  type ApplicabilityScope,
  type InspectionSelector,
  type OfficialPublisherBoardScopeDescriptor,
  type OfficialPublisherDescriptor,
  type PublicHtmlRequestHeaderProfile,
  type ResourceKind,
  type SourceCandidate,
  type SourceFindings,
  type TechnicalAttributeValue,
} from "@btc/shared";
import type {
  DiscoveryInput,
  InspectionInput,
  SourceAdapter,
} from "../../../ports/sourceAdapter";
import { validatePublicHtmlRequestHeaderProfile } from "../requestHeaderProfile";

export interface DescriptorSelectorMatch {
  readonly selector_id: string;
  readonly value: TechnicalAttributeValue;
  readonly source_pointer?: string | null;
}

export interface DescriptorInspectionParserInput {
  readonly parser: string;
  readonly selectors: readonly InspectionSelector[];
  readonly source: InspectionInput["source"];
  readonly artifact: InspectionInput["artifact"];
}

/** Parser seam. Implementations may read only the already stored artifact. */
export interface DescriptorInspectionParser {
  parse(
    input: DescriptorInspectionParserInput,
    signal: AbortSignal,
  ): Promise<readonly DescriptorSelectorMatch[]>;
}

export class UnsupportedDescriptorInspectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedDescriptorInspectionError";
  }
}

/** Deterministic parser for descriptor selectors that target artifact metadata. */
export class ArtifactMetadataInspectionParser implements DescriptorInspectionParser {
  async parse(
    input: DescriptorInspectionParserInput,
    signal: AbortSignal,
  ): Promise<readonly DescriptorSelectorMatch[]> {
    signal.throwIfAborted();
    return input.selectors.map((selector) => {
      let value: TechnicalAttributeValue;
      switch (selector.value_source) {
        case "media_type": value = input.artifact.media_type; break;
        case "checksum": value = input.artifact.sha256; break;
        case "byte_size": value = input.artifact.byte_size; break;
        case "text":
        case "attribute":
          throw new UnsupportedDescriptorInspectionError(
            `Parser ${input.parser} requires stored-content selector support`,
          );
      }
      return {
        selector_id: selector.id,
        value,
        source_pointer: selector.expression,
      };
    });
  }
}

export interface ConfigurableOfficialPublisherAdapterOptions {
  readonly now?: () => string;
  readonly inspectionParser?: DescriptorInspectionParser;
}

function normalizedIdentity(value: string): string {
  return value.normalize("NFKC").trim().toLocaleLowerCase("en").replace(/[-_\s]+/gu, " ");
}

function scopeMatches(
  requested: ApplicabilityScope,
  descriptor: OfficialPublisherBoardScopeDescriptor,
): boolean {
  return descriptor.match_dimensions.every((dimension) => {
    const requestedValue = requested[dimension];
    const configuredValue = descriptor.applicability[dimension];
    return requestedValue !== null
      && configuredValue !== null
      && normalizedIdentity(requestedValue) === normalizedIdentity(configuredValue);
  });
}

function sameScope(left: ApplicabilityScope, right: ApplicabilityScope): boolean {
  return Object.keys(left).every((key) =>
    left[key as keyof ApplicabilityScope] === right[key as keyof ApplicabilityScope]
  );
}

function normalizedMediaType(mediaType: string): string {
  return mediaType.split(";", 1)[0]!.trim().toLowerCase();
}

function warningMessage(error: unknown): string {
  return error instanceof Error && error.message.length > 0
    ? error.message
    : "Descriptor inspection failed";
}

function validatePublisherLocators(descriptor: OfficialPublisherDescriptor): void {
  const domains = new Set(descriptor.publisher.domains.map((domain) => domain.toLowerCase()));
  for (const domain of domains) {
    if (domain.includes(":" ) || domain.includes("/") || domain.trim() !== domain) {
      throw new Error(`Publisher domain must be a bare hostname: ${domain}`);
    }
  }
  for (const scope of descriptor.board_scopes) {
    for (const resource of scope.resources) {
      const locator = new URL(resource.locator);
      if (locator.protocol !== "https:") {
        throw new Error(`Official descriptor locator must use HTTPS: ${resource.locator}`);
      }
      if (!domains.has(locator.hostname.toLowerCase())) {
        throw new Error(
          `Locator host ${locator.hostname} is outside publisher domains for ${resource.id}`,
        );
      }
    }
  }
}

function inspectionArtifact(input: InspectionInput): SourceFindings["artifact"] {
  return {
    id: input.artifact.id,
    sha256: input.artifact.sha256,
    byte_size: input.artifact.byte_size,
    media_type: input.artifact.media_type,
  };
}

/**
 * One generic adapter for official publishers. Board identity, locators, kinds,
 * domains, media types, and selectors all come from the versioned descriptor.
 * It performs no network access and never promotes discovery to verification.
 */
export class ConfigurableOfficialPublisherAdapter implements SourceAdapter {
  readonly id: string;
  readonly version: string;
  readonly official = true;
  readonly resource_kinds: readonly ResourceKind[];
  readonly request_header_profile: PublicHtmlRequestHeaderProfile | null;

  private readonly descriptor: OfficialPublisherDescriptor;
  private readonly now: () => string;
  private readonly inspectionParser: DescriptorInspectionParser;

  constructor(
    descriptor: unknown,
    options: ConfigurableOfficialPublisherAdapterOptions = {},
  ) {
    this.descriptor = OfficialPublisherDescriptorSchema.parse(descriptor);
    validatePublisherLocators(this.descriptor);
    this.id = this.descriptor.adapter.id;
    this.version = this.descriptor.adapter.version;
    this.request_header_profile = this.descriptor.request_header_profile === undefined
      ? null
      : validatePublicHtmlRequestHeaderProfile(this.descriptor.request_header_profile);
    this.resource_kinds = [...new Set(
      this.descriptor.board_scopes.flatMap((scope) =>
        scope.resources.map((resource) => resource.resource_kind)
      ),
    )];
    this.now = options.now ?? (() => new Date().toISOString());
    this.inspectionParser = options.inspectionParser ?? new ArtifactMetadataInspectionParser();
  }

  async discover(
    input: DiscoveryInput,
    signal: AbortSignal,
  ): Promise<readonly SourceCandidate[]> {
    signal.throwIfAborted();
    if (input.phase !== "official") return [];

    const candidates: SourceCandidate[] = [];
    for (const scope of this.descriptor.board_scopes) {
      if (!scopeMatches(input.identity_scope.applicability, scope)) continue;
      for (const resource of scope.resources) {
        if (resource.resource_kind !== input.resource_kind) continue;
        candidates.push(SourceCandidateSchema.parse({
          schema_version: this.descriptor.schema_version,
          id: `${this.id}:${scope.id}:${resource.id}`,
          publisher: this.descriptor.publisher.name,
          official: true,
          locator: resource.locator,
          resource_kind: resource.resource_kind,
          publication_date: resource.publication_date,
          applicability: scope.applicability,
          discovery_basis: [
            ...resource.discovery_basis,
            `descriptor:${this.descriptor.descriptor_version}`,
          ],
        }));
      }
    }
    return candidates;
  }

  async inspect(input: InspectionInput, signal: AbortSignal): Promise<SourceFindings> {
    signal.throwIfAborted();
    const matched = this.findInspectionContract(input);
    if (matched === null) {
      return this.inspectionResult(input, "unsupported", [], [
        "No descriptor resource matches the persisted source and exact applicability",
      ]);
    }

    const accepted = matched.contract.accepted_media_types.map(normalizedMediaType);
    if (!accepted.includes(normalizedMediaType(input.artifact.media_type))) {
      return this.inspectionResult(input, "invalid_content", [], [
        `Artifact media type ${input.artifact.media_type} is not accepted by the descriptor`,
      ]);
    }

    try {
      const matches = await this.inspectionParser.parse({
        parser: matched.contract.parser,
        selectors: matched.contract.selectors,
        source: input.source,
        artifact: input.artifact,
      }, signal);
      const selectorById = new Map(
        matched.contract.selectors.map((selector) => [selector.id, selector] as const),
      );
      const seen = new Set<string>();
      const findings = matches.map((match) => {
        if (seen.has(match.selector_id)) {
          throw new Error(`Parser returned duplicate selector ${match.selector_id}`);
        }
        seen.add(match.selector_id);
        const selector = selectorById.get(match.selector_id);
        if (selector === undefined) {
          throw new Error(`Parser returned unknown selector ${match.selector_id}`);
        }
        return UnverifiedSourceFindingSchema.parse({
          id: `${input.source.id}:${selector.id}`,
          entity_id: selector.target.entity_ref === "board"
            ? input.identity_scope.board_entity_id
            : input.source.id,
          path: selector.target.path,
          observed_value: match.value,
          source_unit: selector.target.source_unit,
          polarity: selector.target.polarity,
          source_pointer: match.source_pointer ?? selector.expression,
          applicability: input.source.applicability,
        });
      });
      return this.inspectionResult(input, "ok", findings, []);
    } catch (error) {
      if (error instanceof UnsupportedDescriptorInspectionError) {
        return this.inspectionResult(input, "unsupported", [], [warningMessage(error)]);
      }
      return this.inspectionResult(input, "invalid_content", [], [warningMessage(error)]);
    }
  }

  private findInspectionContract(
    input: InspectionInput,
  ): { contract: AdapterInspectionContract } | null {
    if (!input.source.official || input.source.publisher !== this.descriptor.publisher.name) {
      return null;
    }
    for (const scope of this.descriptor.board_scopes) {
      if (!sameScope(scope.applicability, input.source.applicability)) continue;
      const resource = scope.resources.find((item) =>
        item.locator === input.source.locator
        && item.resource_kind === input.source.resource_kind
      );
      if (resource !== undefined) return { contract: resource.inspection };
    }
    return null;
  }

  private inspectionResult(
    input: InspectionInput,
    result: SourceFindings["result"],
    unverifiedFindings: SourceFindings["unverified_findings"],
    warnings: readonly string[],
  ): SourceFindings {
    return SourceFindingsSchema.parse({
      schema_version: this.descriptor.schema_version,
      source_id: input.source.id,
      adapter: { id: this.id, version: this.version },
      artifact: inspectionArtifact(input),
      inspected_at: this.now(),
      result,
      verification: "not_performed",
      unverified_findings: unverifiedFindings,
      warnings,
    });
  }
}
