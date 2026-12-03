import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { ApplicationRouter } from "./CatalogRoute";
import { crearI18n, guardarIdioma } from "./i18n";
import "./styles.css";

const i18n = crearI18n();
guardarIdioma(i18n.language as "es" | "en");

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <I18nextProvider i18n={i18n}>
      <ApplicationRouter />
    </I18nextProvider>
  </StrictMode>,
);
