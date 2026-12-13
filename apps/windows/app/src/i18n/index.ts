import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  catalogs,
  createTranslator,
  DEFAULT_LOCALE,
  detectLocale,
  formatTemplate,
  resolveLocale,
  selectPlural,
  SUPPORTED_LOCALES,
  type Catalog,
  type CatalogEntry,
  type FormatArg,
  type FormatValue,
  type Locale,
  type NamedArgs,
  type PluralCategory,
  type PluralForms,
  type Translator,
} from "./core";

export {
  catalogs,
  createTranslator,
  DEFAULT_LOCALE,
  detectLocale,
  formatTemplate,
  resolveLocale,
  selectPlural,
  SUPPORTED_LOCALES,
  type Catalog,
  type CatalogEntry,
  type FormatArg,
  type FormatValue,
  type Locale,
  type NamedArgs,
  type PluralCategory,
  type PluralForms,
  type Translator,
};

export interface I18nValue {
  readonly locale: Locale;
  readonly t: Translator;
}

const translatorCache = new Map<Locale, I18nValue>();

function defaultI18nFor(locale: Locale): I18nValue {
  let value = translatorCache.get(locale);
  if (!value) {
    value = { locale, t: createTranslator(locale) };
    translatorCache.set(locale, value);
  }
  return value;
}

let overrideLocale: Locale | null = null;
let detectedLocale: Locale = detectLocale();
let languageListenerAttached = false;
const listeners = new Set<() => void>();

function syncDocumentLang(locale: Locale): void {
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.lang = locale;
  }
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function attachLanguageListener(): void {
  if (
    languageListenerAttached ||
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return;
  }
  languageListenerAttached = true;
  window.addEventListener("languagechange", () => {
    const next = detectLocale();
    if (next !== detectedLocale) {
      detectedLocale = next;
      if (overrideLocale === null) {
        syncDocumentLang(next);
        notifyListeners();
      }
    }
  });
}

export function getLocale(): Locale {
  return overrideLocale ?? detectedLocale;
}

export function setLocale(locale: Locale | null): void {
  overrideLocale = locale;
  if (locale === null) {
    detectedLocale = detectLocale();
  }
  syncDocumentLang(getLocale());
  notifyListeners();
}

export function subscribeLocale(listener: () => void): () => void {
  attachLanguageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function t(key: string, ...args: FormatArg[]): string {
  return defaultI18nFor(getLocale()).t(key, ...args);
}

const I18nContext = createContext<I18nValue | null>(null);

export function I18nProvider({
  locale,
  table,
  children,
}: {
  locale?: Locale;
  table?: Partial<Record<Locale, Catalog>>;
  children: ReactNode;
}) {
  const globalLocale = useSyncExternalStore(
    subscribeLocale,
    getLocale,
    getLocale,
  );
  const activeLocale = locale ?? globalLocale;
  const value = useMemo<I18nValue>(
    () =>
      table
        ? { locale: activeLocale, t: createTranslator(activeLocale, table) }
        : defaultI18nFor(activeLocale),
    [activeLocale, table],
  );
  useEffect(() => {
    if (!locale) {
      syncDocumentLang(activeLocale);
    }
  }, [activeLocale, locale]);
  return createElement(I18nContext.Provider, { value }, children);
}

export function useI18n(): I18nValue {
  const fromContext = useContext(I18nContext);
  const globalLocale = useSyncExternalStore(
    subscribeLocale,
    getLocale,
    getLocale,
  );
  useEffect(() => {
    if (!fromContext) {
      syncDocumentLang(globalLocale);
    }
  }, [fromContext, globalLocale]);
  return fromContext ?? defaultI18nFor(globalLocale);
}
