import { useTranslation } from "react-i18next";
import { IDIOMAS, type Idioma } from "@btc/shared";
import { guardarIdioma } from "../i18n";

export function LanguageSelector() {
  const { t, i18n } = useTranslation();
  return (
    <label className="language-switch">
      <span className="sr-only">{t("idioma.etiqueta")}</span>
      <select
        value={i18n.language}
        onChange={(e) => {
          const idioma = e.currentTarget.value as Idioma;
          void i18n.changeLanguage(idioma);
          guardarIdioma(idioma);
        }}
      >
        {IDIOMAS.map((i) => (
          <option key={i} value={i} lang={i}>
            {t(`idioma.${i}`)}
          </option>
        ))}
      </select>
    </label>
  );
}
