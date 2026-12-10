import { useCallback } from "react";
import { type AppLanguage, configStore } from "../store/configStore.ts";
import { en, type Translations } from "./en.ts";
import { es } from "./es.ts";

type Join<K, P> = K extends string ? (P extends string ? `${K}.${P}` : never) : never;

type LeafPaths<T> = {
  [K in keyof T]: T[K] extends string ? K : Join<K, LeafPaths<T[K]>>;
}[keyof T];

export type TranslationKey = LeafPaths<typeof es>;
export type TranslationParams = Record<string, string | number>;

const dictionaries: Record<AppLanguage, Translations> = {
  es,
  en,
};

function resolveKey(dict: Translations, key: string): string {
  const parts = key.split(".");
  let current: unknown = dict;
  for (const part of parts) {
    if (current && typeof current === "object" && part in current) {
      current = (current as Record<string, unknown>)[part];
    } else {
      return key;
    }
  }
  return typeof current === "string" ? current : key;
}

export function formatTranslation(template: string, params?: TranslationParams): string {
  let result = template;
  if (params && "count" in params) {
    const count = Number(params.count);
    const isSingular = count === 1;
    result = result.replace(/\[\[([^|\]]+)\|([^\]]+)\]\]/g, (_, singular: string, plural: string) =>
      isSingular ? singular : plural
    );
  }
  if (params) {
    result = result.replace(/\{\{(\w+)\}\}/g, (match, token: string) =>
      token in params ? String(params[token]) : match
    );
  }
  return result;
}

export function translate(
  lang: AppLanguage,
  key: TranslationKey,
  params?: TranslationParams
): string {
  const dict = dictionaries[lang] ?? dictionaries.es;
  const raw = resolveKey(dict, key);
  const template = raw === key && lang !== "es" ? resolveKey(dictionaries.es, key) : raw;
  return formatTranslation(template, params);
}

export function t(key: TranslationKey, params?: TranslationParams): string {
  return translate(configStore.getState().language, key, params);
}

export function getLocale(lang: AppLanguage = configStore.getState().language): "es" | "en-US" {
  return lang === "en" ? "en-US" : "es";
}

export function useTranslation() {
  const language = configStore(state => state.language);
  const setLanguage = configStore(state => state.setLanguage);

  const tCallback = useCallback(
    (key: TranslationKey, params?: TranslationParams) => translate(language, key, params),
    [language]
  );

  return {
    t: tCallback,
    language,
    setLanguage,
    locale: getLocale(language),
  };
}

export { es, en };
export type { Translations };
