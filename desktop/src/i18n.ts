import i18next from "i18next";
import { initReactI18next, useTranslation } from "react-i18next";
import { dict, type Locale, type Messages } from "./i18nMessages";

export type { Locale, Messages };
export function getMessages(locale: Locale): Messages {
  return i18next.getResourceBundle(locale, I18N_NAMESPACE);
}

export function activeLocale(): Locale {
  return resolveLocale(i18next.resolvedLanguage ?? i18next.language);
}

export const I18N_NAMESPACE = "translation" as const;
export const DEFAULT_LOCALE: Locale = "ja";
export const SUPPORTED_LOCALES: readonly Locale[] = ["ja", "en"];

export const resources = {
  ja: { translation: dict.ja },
  en: { translation: dict.en },
} as const;

if (!i18next.isInitialized) {
  // Existing messages use single-brace placeholders ("{version}") with manual
  // `.replace()` in some call sites, so match that syntax in i18next too.
  void i18next.use(initReactI18next).init({
    resources,
    lng: DEFAULT_LOCALE,
    fallbackLng: DEFAULT_LOCALE,
    supportedLngs: [...SUPPORTED_LOCALES],
    ns: [I18N_NAMESPACE],
    defaultNS: I18N_NAMESPACE,
    keySeparator: ".",
    interpolation: {
      escapeValue: false,
      prefix: "{",
      suffix: "}",
    },
  });
}

/** Settings store "auto" (or legacy values); the UI only ships ja/en. */
export function resolveLocale(raw: string | null | undefined): Locale {
  return raw === "en" ? "en" : DEFAULT_LOCALE;
}

/** Make i18next the single owner of the active locale. */
export function setAppLocale(locale: Locale): void {
  if (i18next.language !== locale) {
    void i18next.changeLanguage(locale);
  }
}

/** Active locale, re-rendering the caller when `changeLanguage()` runs. */
export function useAppLocale(): Locale {
  const { i18n } = useTranslation();
  return resolveLocale(i18n.resolvedLanguage ?? i18n.language);
}

/**
 * Typed message object for the active locale. Backed by i18next so hooks
 * re-render on language changes; prefer `useTranslation().t()` for new code.
 */
export function useMessages(): Messages {
  return getMessages(useAppLocale());
}
