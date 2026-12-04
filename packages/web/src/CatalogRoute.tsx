import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { CatalogEntryParamsSchema, CatalogVersionQuerySchema } from "@btc/shared";
import { App, type AppProps } from "./App";
import { Icon } from "./components/Icons";
import { BoardCatalogView, type CatalogApiClient } from "./catalog";
import { LibraryPage } from "./library/LibraryPage";

export type ApplicationRoute =
  | { readonly kind: "home" }
  | { readonly kind: "library"; readonly bookId: string | null; readonly fromCatalogEntryId: string | null }
  | {
      readonly kind: "catalog";
      readonly catalogEntryId: string | null;
      readonly versionId: string | null;
      readonly invalid: boolean;
    };

function decodedPathIdentifier(pathname: string): string | null | undefined {
  const match = /^\/catalog\/([^/]+)\/?$/.exec(pathname);
  if (match === null) return undefined;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
}

/** Parses only local catalog identifiers. It never accepts an API URL or evidence payload. */
export function parseApplicationRoute(pathname: string, search: string): ApplicationRoute {
  if (pathname === "/library" || pathname === "/library/") {
    const query = new URLSearchParams(search);
    return { kind: "library", bookId: query.get("book"), fromCatalogEntryId: query.get("from") };
  }
  if (pathname !== "/catalog" && pathname !== "/catalog/" && !pathname.startsWith("/catalog/")) {
    return { kind: "home" };
  }

  const query = new URLSearchParams(search);
  const pathIdentifier = decodedPathIdentifier(pathname);
  const rawEntry = pathIdentifier === undefined ? query.get("entry") : pathIdentifier;
  const rawVersion = query.get("version");
  const parsedEntry = rawEntry === null
    ? null
    : CatalogEntryParamsSchema.safeParse({ id: rawEntry });
  const parsedVersion = CatalogVersionQuerySchema.safeParse(
    rawVersion === null || rawVersion.length === 0 ? {} : { version: rawVersion },
  );
  const invalidPath = pathIdentifier === null || (pathIdentifier === undefined && pathname !== "/catalog" && pathname !== "/catalog/");

  return {
    kind: "catalog",
    catalogEntryId: parsedEntry !== null && parsedEntry.success ? parsedEntry.data.id : null,
    versionId: parsedVersion.success ? parsedVersion.data.version ?? null : null,
    invalid: invalidPath || (rawEntry !== null && (parsedEntry === null || !parsedEntry.success)) || !parsedVersion.success,
  };
}

export interface CatalogRoutePageProps {
  readonly catalogEntryId: string | null;
  readonly versionId: string | null;
  readonly invalid?: boolean;
  readonly api?: CatalogApiClient;
}

const LABELS = {
  es: {
    title: "Explorar catálogo",
    help: "Ingresá un identificador de catálogo y, opcionalmente, una versión publicada.",
    entry: "Identificador de catálogo",
    version: "Identificador de versión",
    optional: "opcional",
    open: "Abrir catálogo",
    back: "Volver a identificación",
    invalid: "Los identificadores de catálogo o versión no son válidos.",
    showing: "Catálogo solicitado",
  },
  en: {
    title: "Explore catalog",
    help: "Enter a catalog identifier and, optionally, a published version.",
    entry: "Catalog identifier",
    version: "Version identifier",
    optional: "optional",
    open: "Open catalog",
    back: "Back to identification",
    invalid: "The catalog or version identifiers are invalid.",
    showing: "Requested catalog",
  },
} as const;

export function CatalogRoutePage({
  catalogEntryId,
  versionId,
  invalid = false,
  api,
}: CatalogRoutePageProps) {
  const { i18n } = useTranslation();
  const locale = i18n.language === "en" ? "en" : "es";
  const labels = LABELS[locale];

  if (catalogEntryId !== null && !invalid) {
    return (
      <div className="btc-page bc-page">
        <BoardCatalogView
          key={`${catalogEntryId}:${versionId ?? "active"}`}
          catalogEntryId={catalogEntryId}
          {...(versionId === null ? {} : { initialVersionId: versionId })}
          initialLocale={locale}
          {...(api === undefined ? {} : { api })}
        />
      </div>
    );
  }

  return (
    <div className="btc-page">
      <header className="app-bar">
        <h1 className="brand">
          <span className="brand-mark"><Icon name="chip" /></span>
          <span>{labels.title}</span>
        </h1>
        <a className="tonal" href="/"><Icon name="back" /><span>{labels.back}</span></a>
      </header>
      <main className="home-main">
        <p className="ayuda">{labels.help}</p>
        <form className="menu-panel catalog-route-form" action="/catalog" method="get">
          <label>
            {labels.entry}
            <input name="entry" required defaultValue={catalogEntryId ?? ""} autoComplete="off" />
          </label>
          <label>
            {labels.version} ({labels.optional})
            <input name="version" defaultValue={versionId ?? ""} autoComplete="off" />
          </label>
          <button type="submit">{labels.open}</button>
        </form>

        {invalid && <p role="alert" className="error">{labels.invalid}</p>}

        {catalogEntryId !== null && !invalid && (
          <section aria-label={labels.showing}>
            <p className="ayuda">
              {labels.entry}: <code>{catalogEntryId}</code>
              {versionId === null ? null : <> · {labels.version}: <code>{versionId}</code></>}
            </p>
            <BoardCatalogView
              key={`${catalogEntryId}:${versionId ?? "active"}`}
              catalogEntryId={catalogEntryId}
              {...(versionId === null ? {} : { initialVersionId: versionId })}
              initialLocale={locale}
              {...(api === undefined ? {} : { api })}
            />
          </section>
        )}
      </main>
    </div>
  );
}

export interface ApplicationRouterProps {
  readonly pathname?: string;
  readonly search?: string;
  readonly catalogApi?: CatalogApiClient;
  readonly appProps?: AppProps;
}

export function ApplicationRouter({
  pathname = globalThis.location?.pathname ?? "/",
  search = globalThis.location?.search ?? "",
  catalogApi,
  appProps,
}: ApplicationRouterProps) {
  const route = useMemo(() => parseApplicationRoute(pathname, search), [pathname, search]);
  if (route.kind === "home") return <App {...(appProps ?? {})} />;
  if (route.kind === "library") return <LibraryPage bookId={route.bookId} fromCatalogEntryId={route.fromCatalogEntryId} />;
  return (
    <CatalogRoutePage
      catalogEntryId={route.catalogEntryId}
      versionId={route.versionId}
      invalid={route.invalid}
      {...(catalogApi === undefined ? {} : { api: catalogApi })}
    />
  );
}
