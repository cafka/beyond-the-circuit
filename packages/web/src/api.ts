import type { ConfigPublica, IdentificationResult, Idioma } from "@btc/shared";

export type RespuestaApi = { ok: true; resultado: IdentificationResult } | { ok: false; codigo: string; id?: string };

export interface ClienteApi {
  config(): Promise<ConfigPublica | null>;
  crear(bytes: Uint8Array, mime: string, idioma: Idioma, escenario?: string): Promise<RespuestaApi>;
  agregar(id: string, bytes: Uint8Array, mime: string, idioma: Idioma): Promise<RespuestaApi>;
}

function nuevaClave(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
}

/** Cliente del backend. El navegador nunca recibe ni envía claves de proveedores de IA. */
export function crearClienteApi(base = ""): ClienteApi {
  async function enviar(url: string, bytes: Uint8Array, mime: string, headers: Record<string, string>): Promise<RespuestaApi> {
    let r: Response;
    try {
      r = await fetch(`${base}${url}`, {
        method: "POST",
        headers: { "content-type": mime, "idempotency-key": nuevaClave(), ...headers },
        body: bytes as BodyInit,
      });
    } catch {
      return { ok: false, codigo: "error_red" };
    }
    let cuerpo: unknown = null;
    try {
      cuerpo = await r.json();
    } catch {
      return { ok: false, codigo: "desconocido" };
    }
    if (r.ok) return { ok: true, resultado: cuerpo as IdentificationResult };
    const e = cuerpo as { error?: { codigo?: string }; id?: string };
    return { ok: false, codigo: e.error?.codigo ?? "desconocido", ...(e.id ? { id: e.id } : {}) };
  }

  return {
    async config() {
      try {
        const r = await fetch(`${base}/api/config`);
        return r.ok ? ((await r.json()) as ConfigPublica) : null;
      } catch {
        return null;
      }
    },
    crear: (bytes, mime, idioma, escenario) =>
      enviar("/api/identifications", bytes, mime, { "x-idioma": idioma, ...(escenario ? { "x-escenario": escenario } : {}) }),
    agregar: (id, bytes, mime, idioma) => enviar(`/api/identifications/${encodeURIComponent(id)}/images`, bytes, mime, { "x-idioma": idioma }),
  };
}
