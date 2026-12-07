import { resolveLocale, type Locale } from "./i18n/core";

function language(tag: string): string | undefined {
  try {
    return new Intl.Locale(tag).language;
  } catch {
    return undefined;
  }
}

function systemLocales(): readonly string[] {
  if (typeof navigator === "undefined") return [];
  if (Array.isArray(navigator.languages) && navigator.languages.length > 0) return navigator.languages;
  return navigator.language ? [navigator.language] : [];
}

export function formatLocale(locale: Locale, regional: readonly string[] = systemLocales()): string {
  const wanted = language(locale);
  return regional.find(tag => language(tag) === wanted && resolveLocale(tag) === locale) ?? locale;
}
