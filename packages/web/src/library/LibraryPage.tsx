import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Icon } from "../components/Icons";
import { engineUrl, libraryHref, loadLibrary, type LibraryInfo } from "./library";

const LABELS = {
  es: {
    title: "Biblioteca interactiva",
    home: "Inicio",
    library: "Biblioteca",
    explorer: "Volver al explorador de la placa",
    loading: "Cargando la biblioteca…",
    unavailable: "La biblioteca todavía no está descargada en este equipo.",
    unavailableHelp: "Ejecutá este comando en la raíz del proyecto y recargá la página:",
    frame: "Libro interactivo",
    language: "Los libros están disponibles en inglés.",
    unknownBook: "No hay un libro con ese identificador; se muestra la biblioteca completa.",
  },
  en: {
    title: "Interactive library",
    home: "Home",
    library: "Library",
    explorer: "Back to the board explorer",
    loading: "Loading the library…",
    unavailable: "The library has not been downloaded on this computer yet.",
    unavailableHelp: "Run this command at the project root and reload the page:",
    frame: "Interactive book",
    language: "Books are available in English.",
    unknownBook: "There is no book with that identifier; the whole library is shown.",
  },
} as const;

const SAFE_ID = /^[A-Za-z0-9._~-]{1,200}$/u;

export interface LibraryPageProps {
  readonly bookId: string | null;
  readonly fromCatalogEntryId: string | null;
}

export function LibraryPage({ bookId, fromCatalogEntryId }: LibraryPageProps) {
  const { i18n } = useTranslation();
  const labels = LABELS[i18n.language === "en" ? "en" : "es"];
  const [info, setInfo] = useState<LibraryInfo | null | undefined>(undefined);
  useEffect(() => { void loadLibrary().then(setInfo); }, []);

  const from = fromCatalogEntryId !== null && SAFE_ID.test(fromCatalogEntryId) ? fromCatalogEntryId : null;
  const known = info?.books.some((book) => book.id === bookId) === true;
  const book = bookId !== null && known ? bookId : null;
  const src = info?.available === true ? engineUrl(info, book) : null;

  useEffect(() => {
    document.body.classList.add("bc-library-active");
    return () => document.body.classList.remove("bc-library-active");
  }, []);

  return (
    <div className="btc-page library-page">
      <header className="app-bar">
        <h1 className="brand">
          <span className="brand-mark"><Icon name="chip" /></span>
          <span>{labels.title}</span>
        </h1>
        <nav className="app-nav" aria-label={labels.title}>
          {from !== null && (
            <a className="tonal" href={`/catalog/${encodeURIComponent(from)}`}><Icon name="back" /><span>{labels.explorer}</span></a>
          )}
          {book !== null && (
            <a className="tonal" href={libraryHref(null, from)}><Icon name="book" /><span>{labels.library}</span></a>
          )}
          <a className="tonal" href="/"><Icon name="home" /><span>{labels.home}</span></a>
        </nav>
      </header>
      <main className="library-main">
        {info === undefined && <p className="ayuda">{labels.loading}</p>}
        {info !== undefined && (info === null || !info.available) && (
          <div role="alert" className="aviso">
            <div>
              <strong>{labels.unavailable}</strong>
              <p>{labels.unavailableHelp} <code>{info?.sync_command ?? "npm run library:sync"}</code></p>
            </div>
          </div>
        )}
        {info?.available === true && bookId !== null && !known && <p className="ayuda">{labels.unknownBook}</p>}
        {src !== null && (
          <iframe
            key={src}
            className="library-frame"
            src={src}
            title={labels.frame}
            allow="fullscreen"
            referrerPolicy="no-referrer"
          />
        )}
        {src !== null && i18n.language !== "en" && <p className="ayuda library-note">{labels.language}</p>}
      </main>
    </div>
  );
}
