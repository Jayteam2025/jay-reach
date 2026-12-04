type Catalogue = { [cle: string]: string | Catalogue };

function estCatalogue(v: unknown): v is Catalogue {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Jay Reach est en français seul : en et nl se replient sur fr. Fusion profonde, fr dessous, la langue
 * dessus, pour qu'une clé absente s'affiche en français et jamais comme chemin de clé.
 */
export function avecRepliFrancais(fr: Catalogue, autre: Catalogue): Catalogue {
  const sortie: Catalogue = { ...fr };
  for (const [cle, valeur] of Object.entries(autre)) {
    const base = sortie[cle];
    sortie[cle] = estCatalogue(base) && estCatalogue(valeur) ? avecRepliFrancais(base, valeur) : valeur;
  }
  return sortie;
}
