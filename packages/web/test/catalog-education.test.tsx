import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  CATALOG_SCHEMA_VERSION,
  type ApplicabilityScope,
  type CatalogEntryResponse,
  type CatalogEvidenceResponse,
  type CatalogViewerResponse,
  type EducationalCardLocale,
  type EducationalCardProjection,
} from "@btc/shared";
import {
  BoardCatalogView,
  CoverageNotice,
  EducationalCardView,
  EvidencePanel,
  type CatalogApiClient,
} from "../src/catalog";

const scope: ApplicabilityScope = {
  manufacturer: "Example Devices",
  family: "Orbit",
  commercial_model: "Orbit Board X1",
  physical_variant: null,
  sku: "ORB-X1",
  pcb_revision: "A2",
  software_identifier: null,
  valid_from: null,
  valid_to: null,
};

const evidenceLink = (id: string, sourceId: string) => ({
  evidence_id: id,
  source_id: sourceId,
  artifact_id: null,
  source_pointer: "datasheet §2",
  applicability: scope,
});

function card(locale: EducationalCardLocale): EducationalCardProjection {
  const officialText = locale === "es" ? "Ancho: 2.54 mm." : "Width: 2.54 mm.";
  return {
    schema_version: CATALOG_SCHEMA_VERSION,
    card: {
      schema_version: CATALOG_SCHEMA_VERSION,
      id: "card-1",
      component_id: "component-1",
      locale,
      title: "RP1™ / USB-C",
      summary: locale === "es" ? "Cobertura parcial documentada." : "Documented partial coverage.",
      claim_ids: ["claim-official", "claim-other", "claim-inferred"],
      unknown_attribute_ids: ["attribute-unknown"],
      contradiction_ids: ["contradiction-1"],
      source_ids: ["source-https", "source-http"],
    },
    sections: {
      officially_verified: [{
        id: "claim-official",
        attribute_id: "attribute-width",
        evidence_state: "officially_verified",
        text: officialText,
        applicability: scope,
        evidence_ids: ["evidence-official"],
        source_ids: ["source-https"],
        evidence_links: [evidenceLink("evidence-official", "source-https")],
      }],
      nonofficially_supported: [{
        id: "claim-other",
        attribute_id: "attribute-part",
        evidence_state: "nonofficially_supported",
        text: "Part number: RP1-A2.",
        applicability: scope,
        evidence_ids: ["evidence-other"],
        source_ids: ["source-http"],
        evidence_links: [evidenceLink("evidence-other", "source-http")],
      }],
      inferred: [{
        id: "claim-inferred",
        attribute_id: "attribute-function",
        evidence_state: "inferred",
        text: "Inferred: routes PCIe 2.0.",
        applicability: scope,
        evidence_ids: ["evidence-inferred"],
        source_ids: ["source-https"],
        evidence_links: [evidenceLink("evidence-inferred", "source-https")],
      }],
      contradictions: [{
        contradiction_id: "contradiction-1",
        attribute_id: "attribute-contradicted",
        description: "Documented values conflict.",
        applicability: scope,
        evidence_ids: ["evidence-official", "evidence-other"],
        source_ids: ["source-https", "source-http"],
        evidence_links: [
          evidenceLink("evidence-official", "source-https"),
          evidenceLink("evidence-other", "source-http"),
        ],
      }],
      unknowns: [{
        attribute_id: "attribute-unknown",
        label: "Height",
        description: locale === "es" ? "Altura sin documentar." : "Undocumented height.",
        applicability: scope,
      }],
    },
    source_links: [
      { source_id: "source-https", label: "Example Devices", locator: "https://example.test/docs", applicability: scope },
      { source_id: "source-http", label: "Unsafe Mirror", locator: "http://example.test/mirror", applicability: scope },
    ],
  };
}

const evidence: CatalogEvidenceResponse = {
  schema_version: CATALOG_SCHEMA_VERSION,
  catalog_entry_id: "catalog-1",
  analysis_version_id: "version-1",
  applicability: scope,
  attributes: [
    {
      schema_version: CATALOG_SCHEMA_VERSION,
      id: "attribute-width",
      entity_id: "component-1",
      path: "dimensions.width",
      value: 2.54,
      value_type: "number",
      unit: "mm",
      state: "officially_verified",
      quality: "direct_exact",
      applicability: scope,
      evidence_ids: ["evidence-official"],
      derivation: null,
    },
    {
      schema_version: CATALOG_SCHEMA_VERSION,
      id: "attribute-unknown",
      entity_id: "component-1",
      path: "component.part_number",
      value: null,
      value_type: "string",
      unit: null,
      state: "unknown",
      quality: "unassessed",
      applicability: scope,
      evidence_ids: [],
      derivation: null,
    },
  ],
  evidence_records: [{
    schema_version: CATALOG_SCHEMA_VERSION,
    id: "evidence-official",
    attribute_id: "attribute-width",
    origin: "source",
    source_id: "source-https",
    artifact_id: null,
    polarity: "supports",
    source_pointer: "datasheet §2",
    applicability: scope,
    observed_value: 2.54,
  }],
  evidence_classes: {
    model_asserted: [],
    officially_verified: ["attribute-width"],
    nonofficially_supported: [],
    inferred: [],
    unknown: ["attribute-unknown"],
    contradicted: [],
  },
  contradictions: [],
  sources: [{
    source_id: "source-https",
    publisher: "Example Devices",
    official: true,
    resource_kind: "product_page",
    publication_date: null,
    applicability: scope,
    locator: "https://example.test/docs",
  }],
  provenance: [],
};

const catalog: CatalogEntryResponse = {
  schema_version: CATALOG_SCHEMA_VERSION,
  catalog_entry: {
    schema_version: CATALOG_SCHEMA_VERSION,
    id: "catalog-1",
    applicability: scope,
    active_analysis_version_id: "version-1",
    created_at: "2026-01-01T00:00:00.000Z",
  },
  analysis_version: {
    id: "version-1",
    catalog_entry_id: "catalog-1",
    predecessor_id: null,
    schema_version: CATALOG_SCHEMA_VERSION,
    rules_version: "rules-1",
    status: "published",
    created_at: "2026-01-01T00:00:00.000Z",
    published_at: "2026-01-01T00:00:01.000Z",
    supersede_reason: null,
  },
  selection: "active",
  immutable_versions: [],
};

function viewer(locale: EducationalCardLocale): CatalogViewerResponse {
  const unavailable = { available: false, mapping_id: null, geometry_part_id: null } as const;
  const faceCoverage = <F extends "front" | "rear">(face: F) => ({
    face,
    state: "unavailable" as const,
    supported_region_ids: [],
    unknown_region_ids: [],
    evidence_ids: [],
  });
  return {
    schema_version: CATALOG_SCHEMA_VERSION,
    catalog_entry_id: "catalog-1",
    analysis_version_id: "version-1",
    selected_face: "front",
    locale,
    viewer: {
      schema_version: CATALOG_SCHEMA_VERSION,
      catalog_entry_id: "catalog-1",
      analysis_version_id: "version-1",
      geometry_record_id: "geometry-1",
      locale,
      glb_artifact: null,
      available_faces: [],
      face_roots: {},
      accessory_roots: [],
      mappings: [],
      components: [{
        component_id: "component-1",
        entity_kind: "component",
        label: "RP1™ / USB-C",
        accessible_label: "RP1™ / USB-C",
        educational_card_id: "card-1",
        faces: { front: unavailable, rear: unavailable },
        evidence_ids: [],
      }, {
        component_id: "component-2",
        entity_kind: "component",
        label: "GPIO header",
        accessible_label: "GPIO header",
        educational_card_id: null,
        faces: { front: unavailable, rear: unavailable },
        evidence_ids: [],
      }],
      cards: [card(locale)],
      coverage: {
        schema_version: CATALOG_SCHEMA_VERSION,
        faces: { front: faceCoverage("front"), rear: faceCoverage("rear") },
        components: {
          manifest_id: "manifest-1",
          manifest_component_count: 2,
          supported_component_ids: ["component-1"],
          omitted_component_ids: [],
          unknown_component_ids: ["component-2"],
        },
      },
    },
  };
}

describe("catalog educational presentation", () => {
  it("keeps evidence partitions, applicability, values, and units truthful", () => {
    render(<><EducationalCardView projection={card("es")} locale="es" /><EvidencePanel evidence={evidence} locale="es" /></>);

    expect(screen.getByRole("heading", { name: "Información verificada oficialmente" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Información respaldada por fuentes no oficiales" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Inferencias" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Contradicciones" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Datos desconocidos" })).toBeInTheDocument();
    expect(screen.getAllByText("2.54 mm").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Orbit Board X1").length).toBeGreaterThan(0);
    expect(screen.getByText("Valor no disponible")).toBeInTheDocument();
  });

  it("renders only sanitized HTTPS source links", () => {
    render(<EducationalCardView projection={card("en")} locale="en" />);

    expect(screen.getAllByRole("link", { name: /Example Devices/ }).length).toBeGreaterThan(0);
    expect(screen.queryByRole("link", { name: /Unsafe Mirror/ })).toBeNull();
    expect(screen.queryByText("http://example.test/mirror")).toBeNull();
  });

  it("switches localized prose while preserving technical names and tokens", async () => {
    const api: CatalogApiClient = {
      getCatalogEntry: vi.fn(async () => catalog),
      getViewer: vi.fn(async (_id, input) => viewer(input.locale)),
      getEvidence: vi.fn(async () => evidence),
      artifactUrl: vi.fn((id) => `/api/artifacts/${id}`),
    };
    const user = userEvent.setup();
    render(<BoardCatalogView catalogEntryId="catalog-1" api={api} />);

    await screen.findByRole("heading", { name: "Componentes" });
    await user.click(screen.getByRole("button", { name: "RP1™ / USB-C" }));
    expect(await screen.findByRole("heading", { name: "Información verificada oficialmente" })).toBeInTheDocument();
    expect(screen.getAllByText("RP1™ / USB-C").length).toBeGreaterThan(0);

    await user.selectOptions(screen.getByLabelText("Idioma"), "en");
    expect(await screen.findByRole("heading", { name: "Officially verified information" })).toBeInTheDocument();
    expect(screen.getAllByText("RP1™ / USB-C").length).toBeGreaterThan(0);
    await waitFor(() => expect(api.getViewer).toHaveBeenLastCalledWith(
      "catalog-1",
      expect.objectContaining({ locale: "en" }),
      expect.any(Object),
    ));
  });

  it("states partial and unavailable coverage with omitted identifiers", () => {
    render(<CoverageNotice
      locale="en"
      face="front"
      geometryUnavailable
      coverage={{
        schema_version: CATALOG_SCHEMA_VERSION,
        faces: {
          front: {
            face: "front",
            state: "partial",
            supported_region_ids: ["region-supported"],
            unknown_region_ids: ["region-unknown"],
            evidence_ids: ["evidence-official"],
          },
          rear: {
            face: "rear",
            state: "unavailable",
            supported_region_ids: [],
            unknown_region_ids: [],
            evidence_ids: [],
          },
        },
        components: {
          manifest_id: "manifest-1",
          manifest_component_count: 3,
          supported_component_ids: ["component-1"],
          omitted_component_ids: ["component-2"],
          unknown_component_ids: ["component-3"],
        },
      }}
    />);

    const notice = screen.getByRole("status");
    expect(within(notice).getByText("Face coverage: partial")).toBeInTheDocument();
    expect(notice).toHaveTextContent("Supported components: 1 / 3");
    expect(notice).toHaveTextContent("component-2");
    expect(notice).toHaveTextContent("component-3");
    expect(notice).toHaveTextContent("region-unknown");
    expect(notice).toHaveTextContent("Geometry is unavailable");
  });
});


describe("accessible catalog selection and face interaction", () => {
  function catalogApi(): CatalogApiClient {
    return {
      getCatalogEntry: vi.fn(async () => catalog),
      getViewer: vi.fn(async (_id, input) => viewer(input.locale)),
      getEvidence: vi.fn(async () => evidence),
      artifactUrl: vi.fn((id) => `/api/artifacts/${id}`),
    };
  }

  it("uses the DOM component list for arrow focus and keyboard selection", async () => {
    const api = catalogApi();
    const user = userEvent.setup();
    render(<BoardCatalogView catalogEntryId="catalog-1" api={api} />);

    const firstComponent = await screen.findByRole("button", { name: "RP1™ / USB-C" });
    const secondComponent = screen.getByRole("button", { name: "GPIO header" });
    firstComponent.focus();

    await user.keyboard("{ArrowDown}");
    expect(secondComponent).toHaveFocus();
    await user.keyboard("{Enter}");

    expect(secondComponent).toHaveAttribute("aria-current", "true");
    expect(screen.getByText("No hay ficha disponible para este componente.")).toBeInTheDocument();
    expect(screen.getAllByRole("status").some((status) =>
      status.textContent?.includes("Componente seleccionado: GPIO header. Cara seleccionada: Frontal."),
    )).toBe(true);
  });

  it("preserves selection across face changes, announces unavailable geometry, and closes details with Escape", async () => {
    const api = catalogApi();
    const user = userEvent.setup();
    render(<BoardCatalogView catalogEntryId="catalog-1" api={api} />);

    const component = await screen.findByRole("button", { name: "RP1™ / USB-C" });
    await user.click(component);
    expect(await screen.findByRole("heading", { name: "RP1™ / USB-C" })).toBeInTheDocument();

    await user.click(screen.getByRole("radio", { name: "Posterior" }));
    await waitFor(() => expect(api.getViewer).toHaveBeenLastCalledWith(
      "catalog-1",
      expect.objectContaining({ face: "rear" }),
      expect.any(Object),
    ));

    expect(component).toHaveAttribute("aria-current", "true");
    expect(screen.getAllByRole("status").some((status) =>
      status.textContent?.includes("Componente seleccionado: RP1™ / USB-C. Cara seleccionada: Posterior.")
        && status.textContent.includes("La geometría no está disponible en esta cara."),
    )).toBe(true);

    const detailPanel = screen.getByRole("complementary", { name: "Ficha" });
    await waitFor(() => expect(detailPanel).toHaveFocus());
    await user.keyboard("{Escape}");

    expect(screen.queryByRole("complementary", { name: "Ficha" })).toBeNull();
    expect(component).toHaveAttribute("aria-current", "true");
    expect(component).toHaveFocus();
  });
});