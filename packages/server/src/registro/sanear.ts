/**
 * Saneamiento de datos antes de escribir un registro.
 * - Elimina claves, credenciales y cabeceras de autenticación.
 * - Reemplaza datos binarios y cadenas Base64 largas por un marcador con su tamaño.
 * - Redacta patrones de claves de Google y tokens Bearer dentro de cualquier texto.
 * - Limita profundidad y longitud para que un registro nunca crezca sin control.
 */

const CLAVES_PROHIBIDAS =
  /^(api[_-]?key|apikey|key|x-goog-api-key|authorization|proxy-authorization|cookie|set-cookie|password|passwd|secret|client[_-]?secret|credentials?|access[_-]?token|refresh[_-]?token|id[_-]?token|bearer|gemini_api_key|google_api_key)$/i;

const PATRON_CLAVE_GOOGLE = /AIza[0-9A-Za-z_\-]{30,}/g;
const PATRON_BEARER = /Bearer\s+[A-Za-z0-9._\-~+/=]+/gi;
const PATRON_DATA_URL = /data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi;
const PATRON_BASE64 = /^[A-Za-z0-9+/=\r\n]+$/;

export interface OpcionesSaneamiento {
  /** Longitud máxima de cada cadena. */
  maxCadena: number;
  /** Valores secretos adicionales que nunca deben aparecer (por ejemplo, la clave del entorno). */
  secretos?: readonly string[];
}

function sanearCadena(s: string, o: OpcionesSaneamiento): string {
  if (s.length >= 256 && PATRON_BASE64.test(s)) return `[base64 omitido: ${s.length} caracteres]`;
  let t = s.replace(PATRON_DATA_URL, (m) => `[data URL omitida: ${m.length} caracteres]`);
  t = t.replace(PATRON_CLAVE_GOOGLE, "[clave redactada]").replace(PATRON_BEARER, "Bearer [redactado]");
  for (const secreto of o.secretos ?? []) {
    if (secreto && secreto.length >= 8) t = t.split(secreto).join("[secreto redactado]");
  }
  if (t.length > o.maxCadena) t = `${t.slice(0, o.maxCadena)}… [truncado: ${t.length} caracteres]`;
  return t;
}

export function sanear(valor: unknown, o: OpcionesSaneamiento, profundidad = 0): unknown {
  if (valor === null || valor === undefined) return valor ?? null;
  if (typeof valor === "string") return sanearCadena(valor, o);
  if (typeof valor === "number" || typeof valor === "boolean") return valor;
  if (typeof valor === "bigint") return valor.toString();
  if (valor instanceof Uint8Array || valor instanceof ArrayBuffer) {
    return `[binario omitido: ${valor.byteLength} bytes]`;
  }
  if (valor instanceof Date) return valor.toISOString();
  if (valor instanceof Error) {
    return sanear({ nombre: valor.name, mensaje: valor.message }, o, profundidad + 1);
  }
  if (profundidad >= 8) return "[profundidad máxima]";
  if (Array.isArray(valor)) {
    const lista = valor.slice(0, 50).map((v) => sanear(v, o, profundidad + 1));
    if (valor.length > 50) lista.push(`[${valor.length - 50} elementos omitidos]`);
    return lista;
  }
  if (typeof valor === "object") {
    const salida: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(valor as Record<string, unknown>)) {
      if (CLAVES_PROHIBIDAS.test(k)) {
        salida[k] = "[redactado]";
        continue;
      }
      salida[k] = sanear(v, o, profundidad + 1);
    }
    return salida;
  }
  return String(valor);
}
