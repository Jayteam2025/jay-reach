/**
 * Lecteurs Voyager de la taille d'une entreprise : l'employeur actuel d'une personne avec sa
 * tranche d'effectif, puis le nombre de membres de cette entreprise déclarés en Ventes.
 *
 * Deux requêtes, deux lecteurs purs (`lireEmployeur`, `lireNombreVentes`) qui ne touchent pas au
 * réseau, et deux fonctions fines qui font UNE requête chacune. Jamais de résolution par le nom
 * texte de l'entreprise : on ne suit que l'identifiant numérique porté par `companyUrn`.
 */
import { z } from 'zod';
import { ErreurCollecte, ENTETES_VOYAGER as ENTETES_DE_BASE, MESSAGES_FRICTION, frictionDuStatut } from './engageurs.js';
import type { Pilote } from './navigateur.js';

/** Fonction « Ventes » du filtre de recherche de personnes. */
export const FONCTION_VENTES = 25;

/**
 * Périssable : LinkedIn le change sans prévenir. Une réponse non comprise lève `comptage_illisible`
 * (jamais 0), pour qu'un identifiant mort se voie au lieu de désactiver le critère en silence.
 */
export const QUERY_ID_COMPTAGE_VENTES = 'voyagerSearchDashClusters.e438ab99259203e9c1cd3f358e217282';

/** Le jeton CSRF est ajouté par `pilote.requete` (cookie JSESSIONID), pas ici. */
export const ENTETES_VOYAGER: Readonly<Record<string, string>> = ENTETES_DE_BASE;

export interface Tranche {
  readonly min: number;
  readonly max: number | null;
}

export interface Employeur {
  readonly companyId: string;
  readonly universalName: string;
  readonly nom: string;
  readonly tranche: Tranche | null;
}

export type MotifTailleInconnue =
  | 'sans_poste_en_cours'
  | 'entreprise_sans_page'
  | 'reponse_non_comprise'
  | 'comptage_illisible'
  | 'mesure_impossible';

export class ErreurTaille extends Error {
  readonly motif: 'reponse_non_comprise' | 'comptage_illisible';
  constructor(motif: 'reponse_non_comprise' | 'comptage_illisible', message: string) {
    super(message);
    this.name = 'ErreurTaille';
    this.motif = motif;
  }
}

export function urlPositionGroups(nomPublic: string): string {
  return `https://www.linkedin.com/voyager/api/identity/profiles/${encodeURIComponent(nomPublic)}/positionGroups`;
}

export function urlComptageVentes(companyId: string): string {
  const variables =
    `(start:0,origin:FACETED_SEARCH,query:(flagshipSearchIntent:ORGANIZATIONS_PEOPLE_ALUMNI,` +
    `queryParameters:List((key:currentCompany,value:List(${companyId})),` +
    `(key:currentFunction,value:List(${FONCTION_VENTES})),` +
    `(key:resultType,value:List(ORGANIZATION_ALUMNI))),includeFiltersInResponse:false),count:1)`;
  return `https://www.linkedin.com/voyager/api/graphql?includeWebMetadata=true&variables=${variables}&queryId=${QUERY_ID_COMPTAGE_VENTES}`;
}

const Ligne = z.object({ $type: z.string().optional() }).passthrough();
const Reponse = z.object({ included: z.array(Ligne) }).passthrough();

/** Ce que les deux fonctions réseau demandent d'un pilote : une seule méthode. */
type PiloteDeRequete = Pick<Pilote, 'requete'>;

const Date_ = z.object({ year: z.number(), month: z.number().optional() }).passthrough();
const Poste = z
  .object({
    timePeriod: z.object({ startDate: Date_.optional(), endDate: Date_.nullish() }).passthrough(),
    companyUrn: z.string().optional(),
    company: z
      .object({ employeeCountRange: z.object({ start: z.number(), end: z.number().optional() }).passthrough().optional() })
      .passthrough()
      .nullish(),
  })
  .passthrough();
const Entreprise = z.object({ entityUrn: z.string(), universalName: z.string(), name: z.string() }).passthrough();

const idDeUrn = (urn: string): string => urn.slice(urn.lastIndexOf(':') + 1);
const moisDeDebut = (p: z.infer<typeof Poste>): number => {
  const d = p.timePeriod.startDate;
  return d ? d.year * 12 + (d.month ?? 0) : Number.NEGATIVE_INFINITY;
};

/**
 * Le poste actuel est la `Position` sans `timePeriod.endDate` ; à plusieurs, la plus récente par
 * `startDate`. L'entreprise est la `MiniCompany` de même identifiant.
 */
export function lireEmployeur(corps: unknown): Employeur | { inconnue: 'sans_poste_en_cours' | 'entreprise_sans_page' } {
  const rep = Reponse.safeParse(corps);
  if (!rep.success) throw new ErreurTaille('reponse_non_comprise', 'La liste des postes n’est pas lisible.');

  const lignesPoste = rep.data.included.filter((l) => l.$type?.endsWith('.Position'));
  const lisibles = lignesPoste.flatMap((l) => {
    const p = Poste.safeParse(l);
    return p.success ? [p.data] : [];
  });
  // Des postes présents mais aucun lisible : la forme a changé, ce n'est pas « sans emploi ».
  if (lignesPoste.length > 0 && lisibles.length === 0) {
    throw new ErreurTaille('reponse_non_comprise', 'Aucun poste n’est lisible.');
  }
  const postes = lisibles.filter((p) => p.timePeriod.endDate == null);
  // `sort` est stable : à date égale, l'ordre de la réponse tranche.
  const actuel = [...postes].sort((a, b) => moisDeDebut(b) - moisDeDebut(a))[0];
  if (!actuel) return { inconnue: 'sans_poste_en_cours' };
  if (!actuel.companyUrn) return { inconnue: 'entreprise_sans_page' };

  const id = idDeUrn(actuel.companyUrn);
  const fiche = rep.data.included
    .filter((l) => l.$type?.endsWith('.MiniCompany'))
    .flatMap((l) => {
      const e = Entreprise.safeParse(l);
      return e.success ? [e.data] : [];
    })
    .find((e) => idDeUrn(e.entityUrn) === id);
  if (!fiche) return { inconnue: 'entreprise_sans_page' };

  const plage = actuel.company?.employeeCountRange;
  return {
    companyId: id,
    universalName: fiche.universalName,
    nom: fiche.name,
    tranche: plage ? { min: plage.start, max: plage.end ?? null } : null,
  };
}

/** Chemin mesuré le 02/12/2026 ; aucun repli : un total lu ailleurs pourrait être faux. */
const ReponseComptage = z
  .object({
    data: z
      .object({
        data: z
          .object({
            searchDashClustersByAll: z
              .object({ metadata: z.object({ totalResultCount: z.number().int().nonnegative() }).passthrough() })
              .passthrough(),
          })
          .passthrough(),
      })
      .passthrough(),
  })
  .passthrough();

export function lireNombreVentes(statut: number, corps: unknown): number {
  if (statut < 200 || statut >= 300) throw new ErreurTaille('comptage_illisible', `Le comptage a répondu ${statut}.`);
  const lu = ReponseComptage.safeParse(corps);
  if (!lu.success) throw new ErreurTaille('comptage_illisible', 'Le comptage ne porte pas de totalResultCount lisible.');
  return lu.data.data.data.searchDashClustersByAll.metadata.totalResultCount;
}

function leverFriction(statut: number): void {
  const friction = frictionDuStatut(statut);
  // Un 404 n'est pas un verdict sur notre compte : il retombe dans l'erreur nommée de l'appelant.
  if (friction && friction.type !== 'post_introuvable') {
    throw new ErreurCollecte(
      MESSAGES_FRICTION[friction.type],
      'FrictionLinkedIn',
      friction.type === 'defi' || friction.type === 'cookie_refuse',
      friction,
    );
  }
  // Un 429 n'est pas une friction nommée mais reste un verdict sur notre rythme.
  if (statut === 429) throw new ErreurCollecte('LinkedIn demande de ralentir (429).', 'TailleLimitee', true);
}

function analyser(corps: string, motif: 'reponse_non_comprise' | 'comptage_illisible'): unknown {
  try {
    return JSON.parse(corps);
  } catch {
    throw new ErreurTaille(motif, 'La réponse n’est pas du JSON.');
  }
}

export async function releverEmployeur(pilote: PiloteDeRequete, nomPublic: string) {
  const rep = await pilote.requete(urlPositionGroups(nomPublic), ENTETES_VOYAGER);
  if (rep.statut < 200 || rep.statut >= 300) {
    leverFriction(rep.statut);
    throw new ErreurTaille('reponse_non_comprise', `Les postes ont répondu ${rep.statut}.`);
  }
  return lireEmployeur(analyser(rep.corps, 'reponse_non_comprise'));
}

export async function compterVentes(pilote: PiloteDeRequete, companyId: string): Promise<number> {
  const rep = await pilote.requete(urlComptageVentes(companyId), ENTETES_VOYAGER);
  if (rep.statut < 200 || rep.statut >= 300) {
    leverFriction(rep.statut);
    return lireNombreVentes(rep.statut, null);
  }
  return lireNombreVentes(rep.statut, analyser(rep.corps, 'comptage_illisible'));
}
