import {
  EducationalCardProjectionSchema,
  GeometryRecordSchema,
  ViewerProjectionSchema,
  type BoardFace,
  type CoverageSummary,
  type EducationalCardLocale,
  type EducationalCardProjection,
  type GeometryPart,
  type GeometryRecord,
  type ViewerComponent,
  type ViewerProjection,
} from "@btc/shared";
import {
  AnalysisRepository,
  ArtifactMetadataRepository,
  CatalogRepository,
  EducationRepository,
  GeometryRepository,
} from "../infrastructure/sqlite";
import type { SqliteConnectionPort, SqliteExecutorPort } from "../ports";
import type { GlbValidationResult } from "./glbValidator";

export interface BuildViewerProjectionRequest {
  readonly catalogEntryId: string;
  readonly analysisVersionId: string;
  /** Full evidence/coverage record produced by the selected geometry path. */
  readonly geometryRecord: GeometryRecord;
  /** Successful validator result for rendered geometry; null only when all geometry is unavailable. */
  readonly glbValidation: GlbValidationResult | null;
  /** Stable manifest identifier also recorded by ComponentMeshMappingService validation. */
  readonly mappingManifestId: string | null;
  /** Projections returned by EducationalCardService for the requested locale. */
  readonly educationalCards: readonly EducationalCardProjection[];
  readonly locale: EducationalCardLocale;
}

export type ViewerProjectionErrorCode =
  | "catalog_not_found"
  | "analysis_not_found"
  | "projection_mismatch"
  | "geometry_not_active"
  | "artifact_not_active"
  | "glb_not_validated"
  | "invalid_mapping"
  | "invalid_card"
  | "unsafe_artifact_key";

export class ViewerProjectionError extends Error {
  constructor(
    readonly code: ViewerProjectionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ViewerProjectionError";
  }
}

const FACES: readonly BoardFace[] = ["front", "rear"];
const OPAQUE_ROUTE_KEY = /^[A-Za-z0-9._~-]+$/;

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  const normalizedLeft = sortedUnique(left);
  const normalizedRight = sortedUnique(right);
  return normalizedLeft.length === normalizedRight.length
    && normalizedLeft.every((value, index) => value === normalizedRight[index]);
}

function sortCoverage(coverage: CoverageSummary): CoverageSummary {
  return {
    schema_version: coverage.schema_version,
    faces: {
      front: {
        ...coverage.faces.front,
        supported_region_ids: sortedUnique(coverage.faces.front.supported_region_ids),
        unknown_region_ids: sortedUnique(coverage.faces.front.unknown_region_ids),
        evidence_ids: sortedUnique(coverage.faces.front.evidence_ids),
      },
      rear: {
        ...coverage.faces.rear,
        supported_region_ids: sortedUnique(coverage.faces.rear.supported_region_ids),
        unknown_region_ids: sortedUnique(coverage.faces.rear.unknown_region_ids),
        evidence_ids: sortedUnique(coverage.faces.rear.evidence_ids),
      },
    },
    components: {
      ...coverage.components,
      supported_component_ids: sortedUnique(coverage.components.supported_component_ids),
      omitted_component_ids: sortedUnique(coverage.components.omitted_component_ids),
      unknown_component_ids: sortedUnique(coverage.components.unknown_component_ids),
    },
  };
}

function accessibleLabel(
  label: string,
  locale: EducationalCardLocale,
  availableFaces: readonly BoardFace[],
): string {
  if (availableFaces.length === 0) {
    return locale === "es"
      ? `${label}. Geometría no disponible.`
      : `${label}. Geometry unavailable.`;
  }
  const names = availableFaces.map((face) => {
    if (locale === "es") return face === "front" ? "frontal" : "posterior";
    return face;
  });
  return locale === "es"
    ? `${label}. Geometría disponible en: ${names.join(", ")}.`
    : `${label}. Geometry available on: ${names.join(", ")}.`;
}

/**
 * Joins repository state with validator, mapping, and card outputs into the sole
 * browser-facing geometry projection. Artifact store keys and local paths never
 * cross this boundary; glb_artifact.id is the opaque `/api/artifacts/:id` key.
 */
export class ViewerProjectionService {
  private readonly analyses: AnalysisRepository;
  private readonly artifacts: ArtifactMetadataRepository;
  private readonly catalogs: CatalogRepository;
  private readonly education: EducationRepository;
  private readonly geometry: GeometryRepository;

  constructor(private readonly connection: SqliteConnectionPort) {
    this.analyses = new AnalysisRepository(connection);
    this.artifacts = new ArtifactMetadataRepository(connection);
    this.catalogs = new CatalogRepository(connection);
    this.education = new EducationRepository(connection);
    this.geometry = new GeometryRepository(connection);
  }

  build(
    request: BuildViewerProjectionRequest,
    transaction?: SqliteExecutorPort,
  ): ViewerProjection {
    return transaction === undefined
      ? this.connection.transaction("deferred", (executor) => this.buildInTransaction(request, executor))
      : this.buildInTransaction(request, transaction);
  }

  private buildInTransaction(
    request: BuildViewerProjectionRequest,
    transaction: SqliteExecutorPort,
  ): ViewerProjection {
    const record = GeometryRecordSchema.parse(request.geometryRecord);
    const entry = this.catalogs.getEntry(request.catalogEntryId, transaction);
    if (entry === null) {
      throw new ViewerProjectionError("catalog_not_found", `Catalog ${request.catalogEntryId} was not found`);
    }
    const version = this.catalogs.getVersion(request.analysisVersionId, transaction);
    const analysis = this.analyses.getById(request.analysisVersionId, transaction);
    if (version === null || analysis === null) {
      throw new ViewerProjectionError("analysis_not_found", `Analysis ${request.analysisVersionId} was not found`);
    }
    if (version.catalogEntryId !== entry.id
        || record.analysis_version_id !== version.id
        || record.schema_version !== version.schemaVersion) {
      throw new ViewerProjectionError("projection_mismatch", "Catalog, analysis, and geometry scopes do not match");
    }

    const persisted = this.geometry.getById(record.id, transaction);
    if (persisted === null
        || persisted.analysisVersionId !== version.id
        || persisted.schemaVersion !== record.schema_version) {
      throw new ViewerProjectionError("projection_mismatch", "Geometry is not persisted for the requested analysis");
    }
    this.assertPersistedParts(record, persisted.parts);

    const availableFaces = FACES.filter((face) => record.faces[face].coverage_state !== "unavailable");
    const hasRenderedGeometry = availableFaces.length > 0
      || record.accessories.some((accessory) => accessory.root_node_name !== null)
      || record.parts.some((part) => part.representation !== "unavailable");

    let glbArtifact: ViewerProjection["glb_artifact"] = null;
    if (hasRenderedGeometry) {
      if (persisted.status !== "active" || persisted.activeGlbArtifactId === null) {
        throw new ViewerProjectionError("geometry_not_active", "Rendered geometry must be active before projection");
      }
      if (request.glbValidation === null || !request.glbValidation.ok) {
        throw new ViewerProjectionError("glb_not_validated", "Rendered geometry requires successful structural GLB validation");
      }
      const artifact = this.artifacts.getById(persisted.activeGlbArtifactId, transaction);
      if (artifact === null
          || artifact.state !== "active"
          || artifact.media_type !== "model/gltf-binary"
          || artifact.id !== request.glbValidation.activeArtifact.id
          || artifact.sha256 !== request.glbValidation.activeArtifact.checksum
          || request.glbValidation.metadata.artifactId !== artifact.id
          || request.glbValidation.metadata.artifactSha256 !== artifact.sha256
          || request.glbValidation.provenance.result !== "validated") {
        throw new ViewerProjectionError("artifact_not_active", "GLB artifact is inactive or does not match validator metadata");
      }
      if (!OPAQUE_ROUTE_KEY.test(artifact.id)) {
        throw new ViewerProjectionError("unsafe_artifact_key", "Artifact identifier is not an opaque route-safe key");
      }
      if (request.mappingManifestId === null
          || request.glbValidation.provenance.mappingManifestId !== request.mappingManifestId) {
        throw new ViewerProjectionError("glb_not_validated", "GLB validation belongs to another mapping manifest");
      }
      this.assertValidatedRoots(record, request.glbValidation.metadata.roots);
      glbArtifact = {
        id: artifact.id,
        checksum: artifact.sha256,
        media_type: "model/gltf-binary",
      };
    } else if (persisted.activeGlbArtifactId !== null || request.glbValidation !== null) {
      throw new ViewerProjectionError("projection_mismatch", "Unavailable geometry cannot expose an artifact");
    }

    const mappings = [...persisted.mappings]
      .filter((mapping) => mapping.selectable)
      .sort((left, right) => left.face.localeCompare(right.face)
        || left.component_id.localeCompare(right.component_id)
        || left.id.localeCompare(right.id));
    if (!hasRenderedGeometry && mappings.length > 0) {
      throw new ViewerProjectionError("invalid_mapping", "Unavailable geometry cannot expose component mappings");
    }
    this.assertMappings(record, mappings, request.glbValidation);

    const cards = this.validateCards(request, transaction);
    const cardByComponent = new Map(cards.map((projection) => [projection.card.component_id, projection]));
    const componentIds = sortedUnique([
      ...record.coverage.components.supported_component_ids,
      ...record.coverage.components.omitted_component_ids,
      ...record.coverage.components.unknown_component_ids,
      ...mappings.map((mapping) => mapping.component_id),
      ...cards.map((projection) => projection.card.component_id),
    ]);
    const entityById = new Map(analysis.entities.map((entity) => [entity.id, entity]));
    const components: ViewerComponent[] = componentIds.map((componentId) => {
      const entity = entityById.get(componentId);
      if (entity === undefined || entity.kind !== "component") {
        throw new ViewerProjectionError("projection_mismatch", `Viewer component ${componentId} is not an analysis component`);
      }
      const componentMappings = mappings.filter((mapping) => mapping.component_id === componentId);
      const faces = Object.fromEntries(FACES.map((face) => {
        const mapping = componentMappings.find((candidate) => candidate.face === face);
        return [face, mapping === undefined
          ? { available: false, mapping_id: null, geometry_part_id: null }
          : { available: true, mapping_id: mapping.id, geometry_part_id: mapping.geometry_part_id }];
      })) as ViewerComponent["faces"];
      const mappedFaces = FACES.filter((face) => faces[face].available);
      const label = entity.label ?? entity.stable_key;
      return {
        component_id: componentId,
        entity_kind: "component",
        label,
        accessible_label: accessibleLabel(label, request.locale, mappedFaces),
        educational_card_id: cardByComponent.get(componentId)?.card.id ?? null,
        faces,
        evidence_ids: sortedUnique(componentMappings.flatMap((mapping) => mapping.evidence_ids)),
      };
    });

    const faceRoots = Object.fromEntries(availableFaces.map((face) => [
      face,
      record.faces[face].root_node_name!,
    ]));
    const accessoryRoots = record.accessories
      .filter((accessory) => accessory.root_node_name !== null)
      .map((accessory) => ({
        accessory_entity_id: accessory.entity_id,
        entity_kind: "accessory" as const,
        root_node_name: accessory.root_node_name!,
        evidence_ids: sortedUnique(accessory.evidence_ids),
      }))
      .sort((left, right) => left.accessory_entity_id.localeCompare(right.accessory_entity_id));

    return ViewerProjectionSchema.parse({
      schema_version: record.schema_version,
      catalog_entry_id: entry.id,
      analysis_version_id: version.id,
      geometry_record_id: record.id,
      locale: request.locale,
      glb_artifact: glbArtifact,
      available_faces: availableFaces,
      face_roots: faceRoots,
      accessory_roots: accessoryRoots,
      mappings,
      components,
      cards,
      coverage: sortCoverage(record.coverage),
    });
  }

  private assertPersistedParts(
    record: GeometryRecord,
    persistedParts: readonly GeometryPart[],
  ): void {
    const expected = new Map(record.parts.map((part) => [part.id, part]));
    if (expected.size !== persistedParts.length) {
      throw new ViewerProjectionError("projection_mismatch", "Persisted geometry parts do not match the evidence-backed record");
    }
    for (const part of persistedParts) {
      const source = expected.get(part.id);
      if (source === undefined
          || source.entity_id !== part.entity_id
          || source.entity_kind !== part.entity_kind
          || source.face !== part.face
          || source.representation !== part.representation
          || source.node_name !== part.node_name
          || !sameStrings(source.evidence_ids, part.evidence_ids)) {
        throw new ViewerProjectionError("projection_mismatch", `Persisted geometry part ${part.id} differs from its evidence-backed record`);
      }
    }
  }

  private assertValidatedRoots(
    record: GeometryRecord,
    roots: Extract<GlbValidationResult, { readonly ok: true }>["metadata"]["roots"],
  ): void {
    for (const face of FACES) {
      const expected = record.faces[face].coverage_state === "unavailable"
        ? undefined
        : record.faces[face].root_node_name ?? undefined;
      if (roots.faces[face] !== expected) {
        throw new ViewerProjectionError("glb_not_validated", `Face root ${face} was not covered by this GLB validation`);
      }
    }
    const expectedAccessories = record.accessories
      .filter((accessory) => accessory.root_node_name !== null)
      .map((accessory) => `${accessory.entity_id}\u0000${accessory.root_node_name}`)
      .sort();
    const validatedAccessories = roots.accessories
      .map((accessory) => `${accessory.entityId}\u0000${accessory.nodeName}`)
      .sort();
    if (!sameStrings(expectedAccessories, validatedAccessories)) {
      throw new ViewerProjectionError("glb_not_validated", "Accessory roots were not covered by this GLB validation");
    }
  }

  private assertMappings(
    record: GeometryRecord,
    mappings: readonly ViewerProjection["mappings"][number][],
    validation: GlbValidationResult | null,
  ): void {
    const parts = new Map(record.parts.map((part) => [part.id, part]));
    for (const mapping of mappings) {
      const part = parts.get(mapping.geometry_part_id);
      if (part === undefined
          || part.representation === "unavailable"
          || part.entity_kind !== "component"
          || part.entity_id !== mapping.component_id
          || part.face !== mapping.face
          || part.node_name !== mapping.glb_node_name
          || !sameStrings(part.evidence_ids, mapping.evidence_ids.filter((id) => part.evidence_ids.includes(id)))) {
        throw new ViewerProjectionError("invalid_mapping", `Mapping ${mapping.id} is not backed by its component geometry part`);
      }
    }
    if (validation === null || !validation.ok) {
      if (mappings.length > 0) throw new ViewerProjectionError("invalid_mapping", "Mappings require successful GLB validation");
      return;
    }
    const expected = mappings.map((mapping) => `${mapping.component_id}\u0000${mapping.glb_node_name}\u0000${mapping.face}`);
    const validated = validation.metadata.mappings.map((mapping) => `${mapping.componentId}\u0000${mapping.nodeName}\u0000${mapping.face}`);
    if (validation.metadata.mappingCount !== mappings.length || !sameStrings(expected, validated)) {
      throw new ViewerProjectionError("invalid_mapping", "Persisted mappings differ from structurally validated GLB mappings");
    }
  }

  private validateCards(
    request: BuildViewerProjectionRequest,
    transaction: SqliteExecutorPort,
  ): EducationalCardProjection[] {
    const savedCards = new Map(
      this.education.listByAnalysis(request.analysisVersionId, request.locale, transaction)
        .map((card) => [card.id, card]),
    );
    const cards = request.educationalCards
      .map((projection) => {
        const parsed = EducationalCardProjectionSchema.parse(projection);
        const saved = savedCards.get(parsed.card.id);
        if (parsed.card.locale !== request.locale
            || saved === undefined
            || JSON.stringify(saved) !== JSON.stringify(parsed.card)) {
          throw new ViewerProjectionError("invalid_card", `Card ${parsed.card.id} is not the persisted EducationalCardService output`);
        }
        return parsed;
      })
      .sort((left, right) => left.card.component_id.localeCompare(right.card.component_id)
        || left.card.id.localeCompare(right.card.id));
    const componentIds = cards.map((card) => card.card.component_id);
    if (new Set(componentIds).size !== componentIds.length) {
      throw new ViewerProjectionError("invalid_card", "Each component can expose at most one card per locale");
    }
    return cards;
  }
}
