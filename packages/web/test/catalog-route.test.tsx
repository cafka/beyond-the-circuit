import { describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";
import type {
  CatalogEntryResponse,
  CatalogEvidenceResponse,
  CatalogViewerResponse,
} from "@btc/shared";
import { ApplicationRouter } from "../src/CatalogRoute";
import type { CatalogApiClient } from "../src/catalog";
import { renderCon } from "./util";

const pending = <T,>() => new Promise<T>(() => undefined);

const api: CatalogApiClient = {
  getCatalogEntry: () => pending<CatalogEntryResponse>(),
  getViewer: () => pending<CatalogViewerResponse>(),
  getEvidence: () => pending<CatalogEvidenceResponse>(),
  artifactUrl: (id) => `/api/artifacts/${encodeURIComponent(id)}`,
};

describe("catalog browser route", () => {
  it("renders the requested catalog entry and immutable version without external requests", () => {
    renderCon(
      <ApplicationRouter
        pathname="/catalog"
        search="?entry=catalog-1&version=version-7"
        catalogApi={api}
      />,
    );

    expect(screen.getByRole("heading", { name: "Explorar catálogo" })).toBeInTheDocument();
    expect(screen.getByLabelText("Identificador de catálogo")).toHaveValue("catalog-1");
    expect(screen.getByLabelText(/Identificador de versión/)).toHaveValue("version-7");
    expect(screen.getByRole("heading", { name: "Catálogo de la placa" })).toBeInTheDocument();
    expect(screen.getByText("Cargando catálogo")).toBeInTheDocument();
  });
});
