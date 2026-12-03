import { describe, expect, it, vi } from "vitest";
import { LIMITES_IMAGEN_POR_DEFECTO } from "@btc/shared";
import { validarImagenLocal } from "../src/validacion";
import { decodificadorFijo, png } from "./util";

const lim = LIMITES_IMAGEN_POR_DEFECTO;

describe("LocalImageValidator (tarea 10.2)", () => {
  it("acepta una imagen válida y devuelve sus bytes", async () => {
    const r = await validarImagenLocal(new Blob([png() as BlobPart]), lim, decodificadorFijo());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.formato).toBe("image/png");
  });

  it("valida por firma, no por nombre ni MIME declarado", async () => {
    const falso = new File([new Uint8Array([1, 2, 3, 4]) as BlobPart], "foto.png", { type: "image/png" });
    expect(await validarImagenLocal(falso, lim, decodificadorFijo())).toEqual({ ok: false, codigo: "formato_no_admitido" });
  });

  it("rechaza vacía, demasiado grande, no decodificable y baja resolución", async () => {
    expect(await validarImagenLocal(new Blob([]), lim, decodificadorFijo())).toEqual({ ok: false, codigo: "imagen_vacia" });
    expect(await validarImagenLocal(new Blob([png() as BlobPart]), { ...lim, maxBytes: 10 }, decodificadorFijo())).toEqual({ ok: false, codigo: "imagen_demasiado_grande" });
    expect(await validarImagenLocal(new Blob([png() as BlobPart]), lim, async () => null)).toEqual({ ok: false, codigo: "no_decodificable" });
    expect(await validarImagenLocal(new Blob([png() as BlobPart]), lim, decodificadorFijo(100, 100))).toEqual({ ok: false, codigo: "resolucion_insuficiente" });
  });

  it("no decodifica un archivo con formato no admitido (es determinista y barato)", async () => {
    const dec = vi.fn(decodificadorFijo());
    await validarImagenLocal(new Blob([new Uint8Array([0x47, 0x49, 0x46, 0x38]) as BlobPart]), lim, dec);
    expect(dec).not.toHaveBeenCalled();
  });
});
