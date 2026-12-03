import i18next from "i18next";
import { initReactI18next } from "react-i18next";
import { IDIOMAS, type Idioma } from "@btc/shared";
import { es } from "./locales/es";
import { en } from "./locales/en";

export const CLAVE_IDIOMA = "btc-idioma";

export function idiomaInicial(): Idioma {
  try {
    const guardado = localStorage.getItem(CLAVE_IDIOMA);
    if (guardado && (IDIOMAS as readonly string[]).includes(guardado)) return guardado as Idioma;
  } catch {
    // almacenamiento no disponible
  }
  const nav = typeof navigator !== "undefined" ? navigator.language : "es";
  return nav?.toLowerCase().startsWith("en") ? "en" : "es";
}

/** Crea una instancia de i18next (una por aplicación o por prueba). Nuevos idiomas: un archivo en locales/. */
export function crearI18n(idioma: Idioma = idiomaInicial()) {
  const i = i18next.createInstance();
  void i.use(initReactI18next).init({
    resources: { es: { translation: es }, en: { translation: en } },
    lng: idioma,
    fallbackLng: "es",
    interpolation: { escapeValue: false },
    initAsync: false,
  });
  return i;
}

export function guardarIdioma(idioma: Idioma) {
  try {
    localStorage.setItem(CLAVE_IDIOMA, idioma);
  } catch {
    // almacenamiento no disponible
  }
  if (typeof document !== "undefined") document.documentElement.lang = idioma;
}
