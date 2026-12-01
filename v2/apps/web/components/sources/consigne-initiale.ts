export interface PropositionConsigne {
  readonly consigne: string;
  readonly sourceNom: string;
}

/**
 * Consigne de départ du tiroir d'une source d'offres. La proposition (consigne d'une autre
 * source) ne vaut qu'en création ou pour une source existante dont la consigne est vide après
 * trim ; une source qui porte déjà une consigne la garde, sans note de recopie.
 */
export function consigneInitiale(
  source: { readonly consigneStockee: string | undefined } | null,
  proposition: PropositionConsigne | null,
): { readonly consigne: string; readonly copieeDe: string | undefined } {
  const stockee = source?.consigneStockee;
  if (source && stockee !== undefined && stockee.trim() !== '') return { consigne: stockee, copieeDe: undefined };
  if (proposition) return { consigne: proposition.consigne, copieeDe: proposition.sourceNom };
  return { consigne: source ? (stockee ?? '') : '', copieeDe: undefined };
}

/** Faut-il aller chercher une proposition ? Création, ou source existante sans consigne. */
export function consigneAProposer(source: { readonly consigneStockee: string | undefined } | null): boolean {
  return !source || (source.consigneStockee ?? '').trim() === '';
}

/** Consigne lue dans la config d'une source déjà passée par `configFormulaireDepuisStockee`. */
export function consigneStockeeDe(config: unknown): string | undefined {
  if (typeof config !== 'object' || config === null) return undefined;
  const v: unknown = Reflect.get(config, 'consigneNotation');
  return typeof v === 'string' ? v : undefined;
}
