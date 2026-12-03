/**
 * Deterministic, bounded sanitization for persistence, logs, and API summaries.
 * Unsupported values fail closed to a fixed marker; no user-defined serializer,
 * accessor, or string coercion is invoked.
 */

const SENSITIVE_KEY_ALIASES = new Set([
  "apikey",
  "key",
  "xgoogapikey",
  "authorization",
  "proxyauthorization",
  "auth",
  "authentication",
  "cookie",
  "setcookie",
  "password",
  "passwd",
  "secret",
  "clientsecret",
  "credential",
  "credentials",
  "apicredential",
  "apicredentials",
  "authcredential",
  "authcredentials",
  "authenticationcredential",
  "authenticationcredentials",
  "clientcredential",
  "clientcredentials",
  "servicecredential",
  "servicecredentials",
  "usercredential",
  "usercredentials",
  "token",
  "apitoken",
  "apitokens",
  "authtoken",
  "authtokens",
  "authenticationtoken",
  "authenticationtokens",
  "accesstoken",
  "accesstokens",
  "refreshtoken",
  "refreshtokens",
  "idtoken",
  "idtokens",
  "identitytoken",
  "identitytokens",
  "bearertoken",
  "bearertokens",
  "sessiontoken",
  "sessiontokens",
  "securitytoken",
  "securitytokens",
  "oauthtoken",
  "oauthtokens",
  "csrftoken",
  "csrftokens",
  "xsrftoken",
  "xsrftokens",
  "personalaccesstoken",
  "personalaccesstokens",
  "bearer",
  "geminiapikey",
  "googleapikey",
]);
const LOCAL_PATH_KEY = /(?:^|[_-])(?:local[_-]?path|file[_-]?path|filesystem[_-]?path|path|directory|working[_-]?directory|cwd|root|store[_-]?key|temp(?:orary)?[_-]?(?:dir|path))(?:$|[_-])/i;

function canonicalSensitiveKey(name: string): string {
  return name.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
}

function isSensitiveKey(name: string): boolean {
  return SENSITIVE_KEY_ALIASES.has(canonicalSensitiveKey(name));
}
const SECRET_QUERY_KEY = /^(?:api[_-]?key|apikey|key|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth|authorization|password|passwd|secret|signature|sig|credential|x[_-]?goog[_-]?api[_-]?key)$/i;

const GOOGLE_KEY = /AIza[0-9A-Za-z_-]{30,}/g;
const AUTHORIZATION_VALUE = /\b(?:Bearer|Basic|Digest|ApiKey)\s+[A-Za-z0-9._~+\/=:-]+/gi;
const AUTHORIZATION_HEADER = /\b(?:proxy-)?authorization\s*[:=]\s*[^\r\n,;]+/gi;
const DATA_URL = /data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi;
const BASE64 = /^[A-Za-z0-9+/=\r\n]+$/;
const HTTP_URL = /https?:\/\/[^\s"'<>]+/gi;
const SECRET_QUERY_VALUE = /([?&](?:api[_-]?key|apikey|key|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth|authorization|password|passwd|secret|signature|sig|credential|x[_-]?goog[_-]?api[_-]?key)=)[^&#\s"']*/gi;
const WINDOWS_PATH = /(?:[A-Za-z]:\\|\\\\)[^\s"',;)\]}]*/g;
const FILE_URL = /file:\/{2,3}[^\s"',;)\]}]*/gi;
const POSIX_PATH = /(^|[\s"'=(])\/(?!\/)[^\s"',;)\]}]+/g;

const REDACTED = "[redactado]";
const REDACTED_SECRET = "[secreto redactado]";
const REDACTED_PATH = "[ruta local redactada]";
const UNSUPPORTED = "[valor no compatible omitido]";
const MAX_DEPTH_DEFAULT = 8;
const MAX_ARRAY_DEFAULT = 50;
const MAX_OBJECT_DEFAULT = 50;

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export interface OpcionesSaneamiento {
  /** Maximum UTF-16 length of each resulting string, including its truncation marker. */
  maxCadena: number;
  /** Configured secret values that must never cross a boundary. */
  secretos?: readonly string[];
  maxProfundidad?: number;
  maxElementosArray?: number;
  maxPropiedadesObjeto?: number;
}

interface SanitizationContext {
  readonly options: Required<Pick<OpcionesSaneamiento, "maxCadena" | "maxProfundidad" | "maxElementosArray" | "maxPropiedadesObjeto">>;
  readonly secretVariants: readonly string[];
  readonly ancestors: WeakSet<object>;
}

function boundedString(value: string, maximum: number): string {
  if (maximum <= 0) return "";
  if (value.length <= maximum) return value;
  const marker = "… [truncado]";
  if (maximum <= marker.length) return marker.slice(0, maximum);
  return `${value.slice(0, maximum - marker.length)}${marker}`;
}

function secretVariants(secrets: readonly string[]): string[] {
  const variants = new Set<string>();
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    variants.add(secret);
    try {
      variants.add(encodeURIComponent(secret));
    } catch {
      // The literal form is still protected.
    }
  }
  return [...variants].filter(Boolean).sort((left, right) => right.length - left.length || compareText(left, right));
}

function sanitizeUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = "";
    url.password = "";
    url.hash = "";
    const entries = [...url.searchParams.entries()]
      .map(([key, value]) => [key, SECRET_QUERY_KEY.test(key) ? REDACTED : value] as const)
      .sort(([leftKey, leftValue], [rightKey, rightValue]) => compareText(leftKey, rightKey) || compareText(leftValue, rightValue));
    url.search = "";
    for (const [key, value] of entries) url.searchParams.append(key, value);
    return url.toString();
  } catch {
    return "[URL no válida omitida]";
  }
}

function sanitizeString(value: string, context: SanitizationContext): string {
  if (value.length >= 256 && BASE64.test(value)) {
    return boundedString(`[base64 omitido: ${value.length} caracteres]`, context.options.maxCadena);
  }
  let sanitized = value.replace(DATA_URL, (match) => `[data URL omitida: ${match.length} caracteres]`);
  sanitized = sanitized.replace(HTTP_URL, sanitizeUrl);
  sanitized = sanitized.replace(SECRET_QUERY_VALUE, `$1${REDACTED}`);
  sanitized = sanitized.replace(GOOGLE_KEY, "[clave redactada]");
  sanitized = sanitized.replace(AUTHORIZATION_HEADER, `authorization: ${REDACTED}`);
  sanitized = sanitized.replace(AUTHORIZATION_VALUE, REDACTED);
  sanitized = sanitized.replace(FILE_URL, REDACTED_PATH).replace(WINDOWS_PATH, REDACTED_PATH);
  sanitized = sanitized.replace(POSIX_PATH, (_match, prefix: string) => `${prefix}${REDACTED_PATH}`);
  for (const secret of context.secretVariants) sanitized = sanitized.split(secret).join(REDACTED_SECRET);
  return boundedString(sanitized, context.options.maxCadena);
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function sanitizeValue(value: unknown, context: SanitizationContext, depth: number): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === "string") return sanitizeString(value, context);
  if (typeof value === "number") return Number.isFinite(value) ? value : UNSUPPORTED;
  if (typeof value === "boolean") return value;
  if (typeof value === "bigint") return boundedString(value.toString(), context.options.maxCadena);
  if (typeof value === "function" || typeof value === "symbol") return UNSUPPORTED;

  if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
    return boundedString(`[binario omitido: ${value.byteLength} bytes]`, context.options.maxCadena);
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : UNSUPPORTED;
  }
  if (value instanceof URL) return sanitizeString(value.toString(), context);
  if (value instanceof Error) {
    return sanitizeValue({ mensaje: value.message, nombre: value.name }, context, depth + 1);
  }
  if (depth >= context.options.maxProfundidad) return "[profundidad máxima]";
  if (typeof value !== "object" || !isPlainObject(value) && !Array.isArray(value)) return UNSUPPORTED;
  if (context.ancestors.has(value)) return "[referencia circular omitida]";

  context.ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const limit = context.options.maxElementosArray;
      const result = value.slice(0, limit).map((item) => sanitizeValue(item, context, depth + 1));
      if (value.length > limit) result.push(`[${value.length - limit} elementos omitidos]`);
      return result;
    }

    const output: Record<string, unknown> = {};
    const keys = Object.keys(value).sort(compareText);
    const limitedKeys = keys.slice(0, context.options.maxPropiedadesObjeto);
    for (const key of limitedKeys) {
      const safeKey = boundedString(key, 100);
      if (isSensitiveKey(key) || LOCAL_PATH_KEY.test(key)) {
        output[safeKey] = REDACTED;
        continue;
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      output[safeKey] = descriptor !== undefined && "value" in descriptor
        ? sanitizeValue(descriptor.value, context, depth + 1)
        : UNSUPPORTED;
    }
    if (keys.length > limitedKeys.length) output.__propiedades_omitidas = keys.length - limitedKeys.length;
    return output;
  } finally {
    context.ancestors.delete(value);
  }
}

/** Sanitizes recursively with deterministic key ordering and fixed resource bounds. */
export function sanear(valor: unknown, opciones: OpcionesSaneamiento): unknown {
  if (!Number.isSafeInteger(opciones.maxCadena) || opciones.maxCadena < 1) {
    throw new RangeError("maxCadena must be a positive safe integer");
  }
  const context: SanitizationContext = {
    options: {
      maxCadena: opciones.maxCadena,
      maxProfundidad: opciones.maxProfundidad ?? MAX_DEPTH_DEFAULT,
      maxElementosArray: opciones.maxElementosArray ?? MAX_ARRAY_DEFAULT,
      maxPropiedadesObjeto: opciones.maxPropiedadesObjeto ?? MAX_OBJECT_DEFAULT,
    },
    secretVariants: secretVariants(opciones.secretos ?? []),
    ancestors: new WeakSet<object>(),
  };
  return sanitizeValue(valor, context, 0);
}

/** Returns whether a field name must never retain its original value. */
export function esCampoSensible(nombre: string): boolean {
  return isSensitiveKey(nombre) || LOCAL_PATH_KEY.test(nombre);
}
