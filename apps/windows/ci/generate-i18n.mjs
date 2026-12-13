#!/usr/bin/env node
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const LOCALES = [
  "en",
  "ja",
  "zh-Hans",
  "zh-Hant",
  "ko",
  "es",
  "fr",
  "de",
  "pt-BR",
];

const PLURAL_ORDER = ["zero", "one", "two", "few", "many", "other"];

const DEFAULT_INPUT = fileURLToPath(
  new URL("../../ios/Resources/Localizable.xcstrings", import.meta.url),
);
const DEFAULT_OUT = fileURLToPath(
  new URL("../app/src/i18n", import.meta.url),
);

function compareCodePoints(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortPluralKeys(keys) {
  return [...keys].sort((a, b) => {
    const ai = PLURAL_ORDER.indexOf(a);
    const bi = PLURAL_ORDER.indexOf(b);
    if (ai !== -1 && bi !== -1) return ai - bi;
    if (ai !== -1) return -1;
    if (bi !== -1) return 1;
    return compareCodePoints(a, b);
  });
}

function extractLocalization(node, key, locale) {
  if (!node || typeof node !== "object") return undefined;
  if (node.substitutions && typeof node.substitutions === "object") {
    throw new Error(
      `Unsupported substitutions for key ${JSON.stringify(key)} (${locale})`,
    );
  }
  if (node.variations && typeof node.variations === "object") {
    const variationTypes = Object.keys(node.variations);
    if (node.variations.device && typeof node.variations.device === "object") {
      const device = node.variations.device;
      const picked = device.mac ?? device.other;
      return picked ? extractLocalization(picked, key, locale) : undefined;
    }
    if (node.variations.plural && typeof node.variations.plural === "object") {
      const plural = {};
      for (const category of sortPluralKeys(Object.keys(node.variations.plural))) {
        const unit = node.variations.plural[category]?.stringUnit;
        if (!unit || unit.state === "dont_translate") continue;
        if (typeof unit.value === "string") {
          plural[category] = unit.value;
        }
      }
      return Object.keys(plural).length > 0 ? plural : undefined;
    }
    throw new Error(
      `Unsupported variation type(s) [${variationTypes.join(", ")}] for key ${JSON.stringify(key)} (${locale})`,
    );
  }
  if (node.stringUnit && typeof node.stringUnit === "object") {
    if (node.stringUnit.state === "dont_translate") return undefined;
    if (typeof node.stringUnit.value === "string") return node.stringUnit.value;
  }
  return undefined;
}

export function extractCatalogs(catalogInputs) {
  const catalogs = Object.fromEntries(LOCALES.map((locale) => [locale, Object.create(null)]));
  const seenKeys = new Map();

  for (const { path, data } of catalogInputs) {
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error(`Invalid xcstrings root in ${path}`);
    }
    const sourceLanguage = data.sourceLanguage;
    if (typeof sourceLanguage !== "string" || !LOCALES.includes(sourceLanguage)) {
      throw new Error(
        `Unsupported sourceLanguage ${JSON.stringify(sourceLanguage)} in ${path}`,
      );
    }
    if (!data.strings || typeof data.strings !== "object" || Array.isArray(data.strings)) {
      throw new Error(`Missing strings object in ${path}`);
    }

    for (const [key, entry] of Object.entries(data.strings)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new Error(`Invalid entry for key ${JSON.stringify(key)} in ${path}`);
      }
      if (entry.shouldTranslate === false) continue;
      if (seenKeys.has(key)) {
        throw new Error(
          `Duplicate key ${JSON.stringify(key)} in ${path} (already defined in ${seenKeys.get(key)})`,
        );
      }
      seenKeys.set(key, path);

      const localizations =
        entry.localizations && typeof entry.localizations === "object"
          ? entry.localizations
          : {};

      for (const locale of LOCALES) {
        const value = extractLocalization(localizations[locale], key, locale);
        if (value !== undefined) {
          catalogs[locale][key] = value;
        } else if (locale === sourceLanguage) {
          catalogs[locale][key] = key;
        }
      }
    }
  }

  const ordered = Object.create(null);
  for (const locale of LOCALES) {
    const sorted = Object.create(null);
    for (const key of Object.keys(catalogs[locale]).sort(compareCodePoints)) {
      sorted[key] = catalogs[locale][key];
    }
    ordered[locale] = sorted;
  }
  return ordered;
}

export function serializeCatalog(catalog) {
  return `${JSON.stringify(catalog, null, 2)}\n`;
}

function parseArgs(argv) {
  const inputs = [];
  let outDir = DEFAULT_OUT;
  let check = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--input") {
      const value = argv[++i];
      if (!value) {
        throw new UsageError("--input requires a file path");
      }
      inputs.push(resolve(value));
    } else if (arg === "--out") {
      const value = argv[++i];
      if (!value) {
        throw new UsageError("--out requires a directory path");
      }
      outDir = resolve(value);
    } else {
      throw new UsageError(`Unknown argument: ${arg}`);
    }
  }

  return {
    inputs: inputs.length > 0 ? inputs : [DEFAULT_INPUT],
    outDir,
    check,
  };
}

class UsageError extends Error {}

function readCatalogFile(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    throw new Error(`Could not read ${filePath}: ${error.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON in ${filePath}: ${error.message}`);
  }
}

export function run(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(
        `Usage: node apps/windows/ci/generate-i18n.mjs [--check] [--input <xcstrings>]... [--out <dir>]\n${error.message}`,
      );
      return 2;
    }
    throw error;
  }

  const catalogInputs = options.inputs.map((path) => ({
    path,
    data: readCatalogFile(path),
  }));
  const catalogs = extractCatalogs(catalogInputs);
  const expectedFiles = new Map(
    LOCALES.map((locale) => [`${locale}.json`, serializeCatalog(catalogs[locale])]),
  );

  if (options.check) {
    const problems = [];
    for (const [fileName, expected] of expectedFiles) {
      const filePath = join(options.outDir, fileName);
      let actual;
      try {
        actual = readFileSync(filePath, "utf8");
      } catch (error) {
        if (error.code === "ENOENT") {
          problems.push(`Missing locale file: ${fileName}`);
          continue;
        }
        throw error;
      }
      if (actual !== expected) {
        problems.push(`Stale locale file: ${fileName}`);
      }
    }

    let entries = [];
    try {
      entries = readdirSync(options.outDir, { withFileTypes: true });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      if (!expectedFiles.has(entry.name)) {
        problems.push(`Unexpected locale file: ${entry.name}`);
      }
    }

    if (problems.length > 0) {
      for (const problem of problems) {
        console.error(problem);
      }
      console.error("Run: node apps/windows/ci/generate-i18n.mjs");
      return 1;
    }
    return 0;
  }

  mkdirSync(options.outDir, { recursive: true });
  for (const [fileName, content] of expectedFiles) {
    writeFileSync(join(options.outDir, fileName), content, "utf8");
  }
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    process.exitCode = run(process.argv.slice(2));
  } catch (error) {
    console.error(`${basename(process.argv[1])}: ${error.message}`);
    process.exitCode = 1;
  }
}
