export type LangueCatalogue = 'fr' | 'en' | 'nl';

/**
 * Normalise une langue de contact vers une langue du catalogue : minuscules, partie avant `-`/`_`,
 * repli sur le français hors fr/en/nl. Définition unique (worker et écrans).
 */
export function normaliserLangue(locale: string | null | undefined): LangueCatalogue {
  const langue = (locale ?? '').toLowerCase().split(/[-_]/)[0];
  return langue === 'en' || langue === 'nl' ? langue : 'fr';
}
