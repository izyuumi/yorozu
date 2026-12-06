import de from "./de.json" with { type: "json" };
import desktopEn from "./desktop/en.json" with { type: "json" };
import en from "./en.json" with { type: "json" };
import es from "./es.json" with { type: "json" };
import fr from "./fr.json" with { type: "json" };
import ja from "./ja.json" with { type: "json" };
import ko from "./ko.json" with { type: "json" };
import ptBR from "./pt-BR.json" with { type: "json" };
import zhHans from "./zh-Hans.json" with { type: "json" };
import zhHant from "./zh-Hant.json" with { type: "json" };

export const SUPPORTED_LOCALES = [
  "en",
  "ja",
  "zh-Hans",
  "zh-Hant",
  "ko",
  "es",
  "fr",
  "de",
  "pt-BR",
] as const;

export type Locale = (typeof SUPPORTED_LOCALES)[number];

export const DEFAULT_LOCALE: Locale = "en";

export type PluralCategory = "zero" | "one" | "two" | "few" | "many" | "other";

export type PluralForms = Partial<Record<PluralCategory, string>>;

export type CatalogEntry = string | PluralForms;

export type Catalog = Readonly<Record<string, CatalogEntry>>;

export type FormatValue = string | number;

export type NamedArgs = Readonly<Record<string, FormatValue>>;

export type FormatArg = FormatValue | NamedArgs;

export type Translator = (key: string, ...args: FormatArg[]) => string;

const mergedEn: Catalog = { ...desktopEn, ...en };

export const catalogs: Readonly<Record<Locale, Catalog>> = {
  en: mergedEn,
  ja,
  "zh-Hans": zhHans,
  "zh-Hant": zhHant,
  ko,
  es,
  fr,
  de,
  "pt-BR": ptBR,
};

const pluralRuleCache = new Map<Locale, Intl.PluralRules>();

function pluralRulesFor(locale: Locale): Intl.PluralRules {
  let rules = pluralRuleCache.get(locale);
  if (!rules) {
    rules = new Intl.PluralRules(locale);
    pluralRuleCache.set(locale, rules);
  }
  return rules;
}

function firstOwnString(forms: PluralForms): string | undefined {
  for (const key of Object.keys(forms) as PluralCategory[]) {
    const value = forms[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function isNamedArgs(value: FormatArg | undefined): value is NamedArgs {
  return typeof value === "object" && value !== null;
}

function isPositionalArgs(
  args: readonly FormatValue[] | NamedArgs,
): args is readonly FormatValue[] {
  return Array.isArray(args);
}

function resolveSingleLocale(raw: string): Locale | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const cleaned = trimmed.split(/[.@]/, 1)[0];
  if (!cleaned) return null;
  const rawParts = cleaned
    .replace(/_/g, "-")
    .split("-")
    .filter(Boolean)
    .map((part) => part.toLowerCase());
  if (rawParts.length === 0) return null;

  const parts: string[] = [rawParts[0]];
  for (let i = 1; i < rawParts.length; i += 1) {
    if (rawParts[i].length === 1) break;
    parts.push(rawParts[i]);
  }

  const lang = parts[0];
  switch (lang) {
    case "en":
      return "en";
    case "ja":
      return "ja";
    case "ko":
      return "ko";
    case "es":
      return "es";
    case "fr":
      return "fr";
    case "de":
      return "de";
    case "pt":
      return "pt-BR";
    case "zh": {
      if (parts.includes("hant")) return "zh-Hant";
      if (parts.includes("hans")) return "zh-Hans";
      if (
        parts.includes("tw") ||
        parts.includes("hk") ||
        parts.includes("mo")
      ) {
        return "zh-Hant";
      }
      return "zh-Hans";
    }
    default:
      return null;
  }
}

export function resolveLocale(
  candidates: readonly string[] | string | null | undefined,
): Locale {
  if (!candidates) return DEFAULT_LOCALE;
  const list = typeof candidates === "string" ? [candidates] : candidates;
  for (const candidate of list) {
    if (typeof candidate !== "string") continue;
    const matched = resolveSingleLocale(candidate);
    if (matched) return matched;
  }
  return DEFAULT_LOCALE;
}

export function detectLocale(
  nav: { languages?: readonly string[]; language?: string } | undefined =
    typeof navigator !== "undefined" ? navigator : undefined,
): Locale {
  if (!nav) return DEFAULT_LOCALE;
  if (Array.isArray(nav.languages) && nav.languages.length > 0) {
    return resolveLocale(nav.languages);
  }
  return resolveLocale(nav.language);
}

export function selectPlural(
  forms: PluralForms,
  count: number,
  locale: Locale,
): string | undefined {
  if (count === 0 && Object.hasOwn(forms, "zero") && typeof forms.zero === "string") {
    return forms.zero;
  }
  const category = pluralRulesFor(locale).select(count) as PluralCategory;
  if (Object.hasOwn(forms, category) && typeof forms[category] === "string") {
    return forms[category];
  }
  if (Object.hasOwn(forms, "other") && typeof forms.other === "string") {
    return forms.other;
  }
  return firstOwnString(forms);
}

const PRINTF_TOKEN =
  /%%|%(\d+)\$(?:hh|h|ll|l|z|t|j)?[@dDiIuUxXoOfFeEgGsS]|%(?:hh|h|ll|l|z|t|j)?[@dDiIuUxXoOfFeEgGsS]/g;

const NAMED_TOKEN = /\{\{|\}\}|\{([A-Za-z_][A-Za-z0-9_.-]*)\}/g;

export function formatTemplate(
  template: string,
  args: readonly FormatValue[] | NamedArgs,
): string {
  if (isPositionalArgs(args)) {
    if (args.length === 0) return template;
    let sequential = 0;
    return template.replace(PRINTF_TOKEN, (match, pos: string | undefined) => {
      if (match === "%%") return "%";
      if (pos !== undefined) {
        const index = Number(pos) - 1;
        return index >= 0 && index < args.length ? String(args[index]) : match;
      }
      if (sequential < args.length) {
        const value = args[sequential];
        sequential += 1;
        return String(value);
      }
      return match;
    });
  }

  return template.replace(NAMED_TOKEN, (match, name: string | undefined) => {
    if (match === "{{") return "{";
    if (match === "}}") return "}";
    if (name !== undefined && Object.hasOwn(args, name)) {
      return String(args[name]);
    }
    return match;
  });
}

function lookupEntry(
  locale: Locale,
  key: string,
  table: Partial<Record<Locale, Catalog>>,
): { entry: CatalogEntry; locale: Locale } | null {
  const primary = table[locale];
  if (primary && Object.hasOwn(primary, key)) {
    return { entry: primary[key], locale };
  }
  if (locale !== DEFAULT_LOCALE) {
    const fallback = table[DEFAULT_LOCALE];
    if (fallback && Object.hasOwn(fallback, key)) {
      return { entry: fallback[key], locale: DEFAULT_LOCALE };
    }
  }
  return null;
}

function extractPluralCount(
  args: readonly FormatValue[] | NamedArgs,
): number | undefined {
  if (isPositionalArgs(args)) {
    for (const arg of args) {
      if (typeof arg === "number" && Number.isFinite(arg)) return arg;
    }
    return undefined;
  }
  if (
    Object.hasOwn(args, "count") &&
    typeof args.count === "number" &&
    Number.isFinite(args.count)
  ) {
    return args.count;
  }
  for (const key of Object.keys(args)) {
    const value = args[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

export function createTranslator(
  locale: Locale,
  table: Partial<Record<Locale, Catalog>> = catalogs,
): Translator {
  return (key: string, ...rawArgs: FormatArg[]): string => {
    const args: readonly FormatValue[] | NamedArgs =
      rawArgs.length === 1 && isNamedArgs(rawArgs[0])
        ? rawArgs[0]
        : (rawArgs as FormatValue[]);

    const hit = lookupEntry(locale, key, table);
    let template: string;
    if (!hit) {
      template = key;
    } else if (typeof hit.entry === "string") {
      template = hit.entry;
    } else {
      const count = extractPluralCount(args);
      template =
        (count !== undefined
          ? selectPlural(hit.entry, count, hit.locale)
          : undefined) ??
        (Object.hasOwn(hit.entry, "other") ? hit.entry.other : undefined) ??
        firstOwnString(hit.entry) ??
        key;
    }
    return formatTemplate(template, args);
  };
}
