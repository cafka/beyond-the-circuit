import { describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EstadoIdentificacionSchema, type IdentificationResult } from "@btc/shared";
import { ResultView } from "../src/components/ResultView";
import { renderCon, resultado } from "./util";

const ESTADOS = EstadoIdentificacionSchema.options;
const ver = (r: IdentificationResult, idioma: "es" | "en" = "es") =>
  renderCon(<ResultView resultado={r} puedeAgregar onOtraFoto={() => {}} onNueva={() => {}} />, idioma);

describe("ResultView (tarea 11.3)", () => {
  it.each(ESTADOS)("muestra el aviso de no confirmado en el estado %s", (estado) => {
    ver(resultado(estado));
    expect(screen.getByTestId("aviso-no-confirmado")).toHaveTextContent("Identificación no confirmada documentalmente");
    expect(screen.getByRole("note")).toBeInTheDocument();
  });

  it("incluye candidata_consistente: tampoco se presenta como confirmada", () => {
    ver(resultado("candidata_consistente"));
    expect(screen.getByTestId("estado")).toHaveTextContent(/Aun así, no está confirmada/);
    expect(screen.queryByText(/^confirmada$/i)).toBeNull();
  });

  it("distingue los cinco resultados de R2.7 con textos distintos (no solo color)", () => {
    const textos = (["imagen_invalida", "sin_placa", "presencia_indeterminada", "placa_desconocida", "ambigua"] as const).map((e) => {
      const { unmount } = ver(resultado(e));
      const t = screen.getByTestId("estado").textContent;
      unmount();
      return t;
    });
    expect(new Set(textos).size).toBe(5);
  });

  it("muestra atributos nulos como «sin determinar», contradicciones con procedencia y arbitraje no verificado", () => {
    ver(
      resultado("provisional", {
        identidad: { fabricante: "Ejemplo Labs", familia: null, modelo_comercial: "Placa Demo X1", variante_fisica: null, sku: null, revision_hardware: null },
        datos_pendientes: ["sku"],
        candidatos: [
          { id: "c1", atributos: { fabricante: "Ejemplo Labs", familia: null, modelo_comercial: "Placa Demo X1", variante_fisica: null, sku: null, revision_hardware: null }, origen: "afirmada_por_modelo", fuentes: [{ valor: "Placa Demo X1", modelo: "a", imagen_id: "i1", ronda: 1 }] },
          { id: "c2", atributos: { fabricante: "Ejemplo Labs", familia: null, modelo_comercial: "Placa Demo X2", variante_fisica: null, sku: null, revision_hardware: null }, origen: "afirmada_por_modelo", fuentes: [{ valor: "Placa Demo X2", modelo: "b", imagen_id: "i1", ronda: 1 }] },
        ],
        arbitraje: { seleccion: "c1" },
        contradicciones: [
          { id: "x", atributo: "modelo_comercial", tipo: "entre_modelos", nivel: "identidad", estado: "arbitrada", valores: [{ valor: "Placa Demo X1", modelo: "a", imagen_id: "i1", ronda: 1 }, { valor: "Placa Demo X2", modelo: "b", imagen_id: "i1", ronda: 1 }] },
        ],
        advertencias_imagen: [{ imagen_id: "i1", modelo: "a", tipo: "desenfoque", descripcion: "borrosa" }],
        evidencia_solicitada: { codigo: "zona_atributo", atributo: "modelo_comercial" },
      }),
    );
    expect(screen.getAllByText("sin determinar").length).toBeGreaterThan(0);
    expect(screen.getByText(/selección no verificada/)).toBeInTheDocument();
    const c = within(screen.getByTestId("contradicciones"));
    expect(c.getByText(/entre modelos, arbitrada, no resuelta/)).toBeInTheDocument();
    expect(c.getByText(/a, foto 1/)).toBeInTheDocument();
    expect(screen.getByTestId("advertencias")).toHaveTextContent(/Desenfoque.*borrosa.*Mantené el dispositivo quieto/);
    expect(screen.getByText(/confirmar: Modelo comercial/)).toBeInTheDocument();
  });

  it("es operable con teclado: los botones reciben foco y se activan con Enter", async () => {
    const onOtraFoto = vi.fn();
    renderCon(<ResultView resultado={resultado("provisional")} puedeAgregar onOtraFoto={onOtraFoto} onNueva={() => {}} />);
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Agregar otra fotografía" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(onOtraFoto).toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "Resultado" })).toBeInTheDocument();
  });

  it("textos en inglés y aviso cuando los textos del modelo están en otro idioma", () => {
    ver(resultado("candidata_consistente", { idioma: "es" }), "en");
    expect(screen.getByTestId("aviso-no-confirmado")).toHaveTextContent("Identification not confirmed by documentation");
    expect(screen.getByText(/are in the language of the query \(Español\)/)).toBeInTheDocument();
  });

  it("advierte la resolución por debajo de la recomendada, separada de las advertencias de los modelos", () => {
    ver(resultado("provisional", { advertencias_validacion: [{ imagen_id: "img1_ab", codigo: "resolucion_bajo_recomendada", ancho: 261, alto: 575 }] }));
    expect(screen.getByTestId("advertencia-resolucion")).toHaveTextContent("Foto 1: 261 × 575 píxeles, por debajo de la resolución recomendada (640 × 480)");
    expect(screen.getByTestId("advertencia-resolucion")).toHaveTextContent("sin ampliarla");
  });

  it("sin la opción de agregar fotos cuando se agotaron las rondas", () => {
    ver(resultado("ambigua", { rondas_agotadas: true }));
    expect(screen.queryByRole("button", { name: "Agregar otra fotografía" })).toBeNull();
    expect(screen.getByText("Se alcanzó el número máximo de fotografías.")).toBeInTheDocument();
  });
});
