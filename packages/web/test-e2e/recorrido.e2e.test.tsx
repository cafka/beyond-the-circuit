import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { FastifyInstance } from "fastify";
import { arrancar, CONFIG_POR_DEFECTO, crearApp, validarConfig } from "@btc/server";
import { App } from "../src/App";
import { crearClienteApi } from "../src/api";
import { decodificadorFijo, png, renderCon } from "../test/util";

/**
 * Recorrido integral (ajuste 3): interfaz React real (jsdom) → HTTP → backend Fastify real →
 * orquestador, comparador y presupuesto reales → proveedores SIMULADOS → presentación.
 * No hay llamadas a Gemini. La decodificación de imagen del navegador se sustituye porque
 * jsdom no implementa createImageBitmap; el backend revalida igualmente cada imagen.
 */
const aqui = dirname(fileURLToPath(import.meta.url));
let app: FastifyInstance;
let base = "";

beforeAll(async () => {
  const cfg = validarConfig(CONFIG_POR_DEFECTO);
  const a = arrancar(cfg, "simulado", {});
  app = await crearApp({ config: cfg, orquestador: a.orquestador, modo: a.modo, escenarios: a.escenarios, webDist: resolve(aqui, "../dist") });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const dir = app.server.address();
  base = `http://127.0.0.1:${typeof dir === "object" && dir ? dir.port : 0}`;
});
afterAll(async () => app?.close());

let variante = 10;
const archivo = () => new File([png(1024, 768, variante++) as BlobPart], "placa.png", { type: "image/png" });

async function montar(idioma: "es" | "en" = "es") {
  escenarioActual = "";
  renderCon(<App api={crearClienteApi(base)} decodificar={decodificadorFijo(1024, 768)} seguro medios={undefined} />, idioma);
  // la configuración pública llega del backend real
  await screen.findByTestId("entrada-archivo");
}

async function subir(f: File = archivo()) {
  await userEvent.upload(screen.getByTestId("entrada-archivo"), f);
}

// La interfaz ya no envía escenario: el arnés de prueba lo inyecta como cabecera del backend simulado.
let escenarioActual = "";
const fetchOriginal = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  if (escenarioActual && String(input).endsWith("/api/identifications") && init?.method === "POST") {
    return fetchOriginal(input, { ...init, headers: { ...(init.headers as Record<string, string>), "x-escenario": escenarioActual } });
  }
  return fetchOriginal(input, init);
}) as typeof fetch;

async function elegirEscenario(nombre: string) {
  escenarioActual = nombre;
}

describe("recorrido integral navegador → backend → presentación", () => {
  it("el backend sirve el frontend compilado (index y recursos)", async () => {
    const html = await (await fetch(`${base}/`)).text();
    expect(html).toContain('<div id="root">');
    const js = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
    expect(js).toBeDefined();
    const r = await fetch(`${base}${js}`);
    expect(r.status).toBe(200);
    expect((await r.text()).length).toBeGreaterThan(1000);
    // una ruta de la aplicación también devuelve el index (SPA)
    expect(await (await fetch(`${base}/cualquier/ruta`)).text()).toContain('<div id="root">');
  });

  it("carga de imagen → resultado con aviso; foto adicional; foto duplicada rechazada", async () => {
    await montar();
    const primera = archivo();
    await subir(primera);
    expect(await screen.findByRole("heading", { name: "Resultado" })).toBeInTheDocument();
    expect(screen.getByTestId("estado")).toHaveTextContent("Candidata consistente");
    expect(screen.getByTestId("aviso-no-confirmado")).toHaveTextContent("no confirmada documentalmente");
    expect(screen.getByText("Placa Demo X1")).toBeInTheDocument();
    expect(screen.getByText(/Fotografías analizadas: 1 de 3/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Agregar foto de esta misma placa" }));
    await subir();
    await screen.findByText(/Fotografías analizadas: 2 de 3/);

    await userEvent.click(screen.getByRole("button", { name: "Agregar foto de esta misma placa" }));
    await subir(primera);
    expect(await screen.findByRole("alert")).toHaveTextContent("Esa fotografía ya se analizó");
  });

  it("foto de otra placa: se informa el posible cambio, se analiza por separado y «Identificar otra placa» abre una sesión independiente", async () => {
    await montar();
    await elegirEscenario("otra_placa");
    await subir();
    await screen.findByRole("heading", { name: "Resultado" });
    expect(screen.getByText("Placa Demo X1")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Agregar foto de esta misma placa" }));
    await subir();
    expect(await screen.findByTestId("cambio-placa")).toHaveTextContent("Posible cambio de placa");
    expect(screen.getByTestId("estado")).toHaveTextContent("Identificación ambigua");
    expect(screen.queryByText("Para mejorar la identificación")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Analizar la última foto por separado" }));
    await screen.findByRole("button", { name: "Ver la otra identificación" });
    expect(screen.getByText("Placa Demo Z9")).toBeInTheDocument();
    expect(screen.queryByTestId("cambio-placa")).toBeNull();
    expect(screen.getByText(/Fotografías analizadas: 1 de 3/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Ver la otra identificación" }));
    expect(screen.getByText("Placa Demo X1")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Identificar otra placa" }));
    await subir();
    await screen.findByText(/Fotografías analizadas: 1 de 3/);
    expect(screen.getByText("Placa Demo X1")).toBeInTheDocument();
    expect(screen.queryByTestId("cambio-placa")).toBeNull();
  });

  it("discrepancia entre modelos: arbitraje simulado y estado provisional no verificado", async () => {
    await montar();
    await elegirEscenario("discrepancia");
    await subir();
    await screen.findByRole("heading", { name: "Resultado" });
    expect(screen.getByTestId("estado")).toHaveTextContent("Identificación provisional");
    expect(screen.getByText(/selección no verificada/)).toBeInTheDocument();
    expect(screen.getByTestId("contradicciones")).toHaveTextContent(/arbitrada, no resuelta/);
  });

  it.each([
    ["sin_placa", "No se ve una placa"],
    ["presencia_dudosa", "Presencia de placa no determinada"],
    ["placa_desconocida", "Placa no identificada"],
    ["posible_alias", "Identificación provisional"],
    ["un_proveedor_falla", "Identificación provisional"],
  ])("escenario %s → %s", async (escenario, texto) => {
    await montar();
    await elegirEscenario(escenario);
    await subir();
    await screen.findByRole("heading", { name: "Resultado" });
    expect(screen.getByTestId("estado")).toHaveTextContent(texto);
    expect(screen.getByTestId("aviso-no-confirmado")).toBeInTheDocument();
  });

  it("advertencias de calidad de imagen del contrato estructurado", async () => {
    await montar();
    await elegirEscenario("imagen_borrosa");
    await subir();
    await screen.findByRole("heading", { name: "Resultado" });
    expect(screen.getByTestId("advertencias")).toHaveTextContent(/Desenfoque.*borrosa/);
  });

  it("fallo de ambos proveedores: mensaje de error y opción de reintentar", async () => {
    await montar();
    await elegirEscenario("fallan_ambos");
    await subir();
    expect(await screen.findByRole("alert")).toHaveTextContent("No se pudo completar la identificación");
    expect(screen.getByRole("button", { name: "Reintentar" })).toBeInTheDocument();
  });

  it("imagen inválida: mensaje local y ninguna solicitud al backend", async () => {
    await montar();
    const antes = app.sesiones.tamano;
    await subir(new File([new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]) as BlobPart], "x.png", { type: "image/png" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("no es una imagen admitida");
    expect(app.sesiones.tamano).toBe(antes);
  });

  it("inglés: interfaz y textos de los modelos en el idioma elegido; nombres sin traducir", async () => {
    await montar("en");
    await subir();
    await screen.findByRole("heading", { name: "Result" });
    expect(screen.getByTestId("estado")).toHaveTextContent("Consistent candidate");
    expect(screen.getAllByText(/Silkscreen/).length).toBeGreaterThan(0);
    expect(screen.getByText("Placa Demo X1")).toBeInTheDocument();
  });

  it("cámara: en este entorno no hay dispositivo; se informa y la carga sigue disponible", async () => {
    await montar();
    await userEvent.click(screen.getByRole("button", { name: "Usar la cámara" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/cámara/);
    await subir();
    await waitFor(() => expect(screen.getByRole("heading", { name: "Resultado" })).toBeInTheDocument());
  });
});
