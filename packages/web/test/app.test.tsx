import { describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { App } from "../src/App";
import type { ClienteApi } from "../src/api";
import { CLAVE_IDIOMA } from "../src/i18n";
import { decodificadorFijo, png, renderCon, resultado } from "./util";

function apiFalsa(over: Partial<ClienteApi> = {}): ClienteApi {
  return {
    config: vi.fn(async () => null),
    crear: vi.fn(async () => ({ ok: true as const, resultado: resultado("candidata_consistente") })),
    agregar: vi.fn(async () => ({ ok: true as const, resultado: resultado("candidata_consistente", { ronda: 2 }) })),
    separar: vi.fn(async () => ({ ok: false as const, codigo: "separacion_no_aplicable" })),
    ...over,
  } as ClienteApi;
}

describe("App", () => {
  it("el selector de idioma cambia los textos y se guarda", async () => {
    renderCon(<App api={apiFalsa()} seguro medios={undefined} />);
    expect(screen.getByRole("heading", { name: "Fotografiá la placa" })).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole("combobox", { name: /Idioma/ }), "en");
    expect(screen.getByRole("heading", { name: "Photograph the board" })).toBeInTheDocument();
    expect(localStorage.getItem(CLAVE_IDIOMA)).toBe("en");
  });

  it("una imagen inválida no genera solicitud al backend", async () => {
    const api = apiFalsa();
    renderCon(<App api={api} seguro medios={undefined} decodificar={decodificadorFijo(10, 10)} />);
    await userEvent.upload(screen.getByTestId("entrada-archivo"), new File([png(10, 10) as BlobPart], "x.png", { type: "image/png" }));
    await screen.findByRole("alert");
    expect(api.crear).not.toHaveBeenCalled();
  });

  it("envía el idioma elegido y muestra el resultado; la foto adicional usa la misma sesión", async () => {
    const api = apiFalsa();
    renderCon(<App api={api} seguro medios={undefined} decodificar={decodificadorFijo()} />, "en");
    await userEvent.upload(screen.getByTestId("entrada-archivo"), new File([png() as BlobPart], "p.png", { type: "image/png" }));
    expect(await screen.findByRole("heading", { name: "Result" })).toBeInTheDocument();
    expect(api.crear).toHaveBeenCalledWith(expect.any(Uint8Array), "image/png", "en", undefined);
    await userEvent.click(screen.getByRole("button", { name: "Add a photo of this same board" }));
    await userEvent.upload(screen.getByTestId("entrada-archivo"), new File([png(800, 600, 2) as BlobPart], "p2.png", { type: "image/png" }));
    await screen.findByRole("heading", { name: "Result" });
    expect(api.agregar).toHaveBeenCalledWith("s1", expect.any(Uint8Array), "image/png", "en");
  });

  it("«Identificar otra placa» abre una sesión independiente: la siguiente foto no usa la identificación anterior", async () => {
    const api = apiFalsa();
    renderCon(<App api={api} seguro medios={undefined} decodificar={decodificadorFijo()} />);
    await userEvent.upload(screen.getByTestId("entrada-archivo"), new File([png() as BlobPart], "p.png", { type: "image/png" }));
    await screen.findByRole("heading", { name: "Resultado" });
    await userEvent.click(screen.getByRole("button", { name: "Identificar otra placa" }));
    await userEvent.upload(screen.getByTestId("entrada-archivo"), new File([png(800, 600, 3) as BlobPart], "q.png", { type: "image/png" }));
    await screen.findByRole("heading", { name: "Resultado" });
    expect(api.crear).toHaveBeenCalledTimes(2);
    expect(api.agregar).not.toHaveBeenCalled();
  });

  it("posible cambio de placa: se analiza la última foto por separado y se puede volver a la otra identificación", async () => {
    const anterior = resultado("provisional", { id: "s1", posible_cambio_de_placa: true, ronda: 2 });
    const nueva = resultado("candidata_consistente", { id: "s2", ronda: 1 });
    const separar = vi.fn(async () => ({ ok: true as const, nueva, anterior: { ...anterior, posible_cambio_de_placa: false, ronda: 1 } }));
    const api = apiFalsa({ crear: vi.fn(async () => ({ ok: true as const, resultado: anterior })), separar });
    renderCon(<App api={api} seguro medios={undefined} decodificar={decodificadorFijo()} />);
    await userEvent.upload(screen.getByTestId("entrada-archivo"), new File([png() as BlobPart], "p.png", { type: "image/png" }));
    expect(await screen.findByTestId("cambio-placa")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Analizar la última foto por separado" }));
    expect(separar).toHaveBeenCalledWith("s1");
    expect(await screen.findByRole("button", { name: "Ver la otra identificación" })).toBeInTheDocument();
    expect(screen.queryByTestId("cambio-placa")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Ver la otra identificación" }));
    await userEvent.click(screen.getByRole("button", { name: "Agregar foto de esta misma placa" }));
    await userEvent.upload(screen.getByTestId("entrada-archivo"), new File([png(800, 600, 4) as BlobPart], "r.png", { type: "image/png" }));
    await screen.findByRole("heading", { name: "Resultado" });
    expect(api.agregar).toHaveBeenCalledWith("s1", expect.any(Uint8Array), "image/png", "es");
  });

  it("error del backend: mensaje y opción de reintentar", async () => {
    const crear = vi
      .fn<ClienteApi["crear"]>()
      .mockResolvedValueOnce({ ok: false, codigo: "identificacion_fallida", id: "s9" })
      .mockResolvedValueOnce({ ok: true, resultado: resultado("provisional", { id: "s9" }) });
    const api = apiFalsa({ crear });
    renderCon(<App api={api} seguro medios={undefined} decodificar={decodificadorFijo()} />);
    await userEvent.upload(screen.getByTestId("entrada-archivo"), new File([png() as BlobPart], "p.png", { type: "image/png" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/No se pudo completar la identificación/);
    await userEvent.click(screen.getByRole("button", { name: "Reintentar" }));
    expect(await screen.findByRole("heading", { name: "Resultado" })).toBeInTheDocument();
    expect(api.agregar).toHaveBeenCalledWith("s9", expect.any(Uint8Array), "image/png", "es");
  });
});
