/**
 * « Voir un exemple » d'accroche : écrit l'accroche d'UN vrai contact avec l'étape en cours d'édition et rend le
 * message complet, sans rien enregistrer ni envoyer.
 *
 * Même mécanique que le passage à blanc (`accroche-essai.ts`) : `traiterEcritureAccroche` avec les vraies lectures
 * et le vrai modèle, les six écritures remplacées par des collecteurs (liste blanche typée `LecturesAccroche`, chaque
 * membre nommé, pas de `...base`). Différences voulues :
 *  - seule l'étape éditée est passée au modèle, quelle que soit la campagne de la personne ;
 *  - le crédit est celui des exemples (`anthropic_accroche_exemple`), pris UNE fois par clic même si le modèle est
 *    rappelé après un JSON invalide ; `base.prendreCredit` (le crédit réel des accroches) n'est jamais appelé ;
 *  - rien du texte, du nom ni de l'erreur du fournisseur n'est journalisé.
 * Aucun garde « lancé directement » : ce module est importé par l'app web et par le worker.
 */
import type { Pool } from 'pg';
import { z } from 'zod';
import {
  fuseauDeLOrganisation,
  jourCourantDansFuseau,
  lireCandidatExemple,
  lireContexteEssai,
  plafondDuJour,
  renderTemplate,
  type Angle,
  type CandidatExemple,
  type Famille,
} from '@jay-reach/core';
import { dependancesAccrocheReelles, PLAFOND_INVITATION, traiterEcritureAccroche, type DependancesAccroche, type IssueEcriture } from './accroche.js';
import type { LecturesAccroche } from './accroche-essai.js';
import { buildMessageValues, chargerLigneInscription, loadSnippets } from './message-values.js';

/** Fournisseur du crédit des exemples : distinct de `anthropic_accroche`, pour qu'un clic ne mange pas les vraies accroches. */
export const PROVIDER_CREDIT_EXEMPLE = 'anthropic_accroche_exemple';

export interface DemandeExemple {
  readonly organisationId: string;
  readonly campagneId: string;
  readonly canal: 'email' | 'linkedin_invite' | 'linkedin_message';
  /** Le corps en cours d'édition ; contient `{{accroche_ia}}`. */
  readonly corps: string;
  /** Objet de l'email en cours d'édition ; nul hors email. */
  readonly sujet: string | null;
  /** Langue de l'étape (celle de l'organisation) ; nulle : la langue du contact. */
  readonly locale: string | null;
  /** Inscriptions déjà montrées (« Un autre »). */
  readonly exclure: readonly string[];
}

export type ResultatExemple =
  | {
      readonly etat: 'ecrit';
      readonly personne: CandidatExemple;
      readonly accroche: string;
      readonly angle: Angle | null;
      readonly message: string;
      readonly sujet: string | null;
      readonly longueur: number;
      readonly limite: number | null;
      readonly manquantes: string[];
    }
  | { readonly etat: 'sans_texte'; readonly personne: CandidatExemple; readonly statut: 'refused' | 'guard_failed' | 'failed'; readonly motif: string | null }
  | { readonly etat: 'plafond_atteint' }
  | { readonly etat: 'sans_cle' }
  | { readonly etat: 'aucun_contact' }
  | { readonly etat: 'indisponible' };

export interface DependancesExemple {
  lireCandidat(organisationId: string, campagneId: string, exclure: readonly string[]): Promise<CandidatExemple | null>;
  /**
   * Lectures et modèle. `lireContexte` y lit le contexte VIRTUEL d'une inscription (l'identifiant d'accroche du job
   * est l'inscription). Son `prendreCredit` est REMPLACÉ ici et ne doit jamais être appelé.
   */
  base: LecturesAccroche;
  /** Une unité du crédit des exemples ; `false` quand le plafond du jour est atteint. */
  prendreCreditExemple(organisationId: string): Promise<boolean>;
  /** Le corps (et l'objet) rendus pour cette personne, `{{accroche_ia}}` remplacée par l'accroche écrite. */
  rendre(
    organisationId: string,
    enrollmentId: string,
    corps: string,
    sujet: string | null,
    accroche: string,
  ): Promise<{ message: string; sujet: string | null; manquantes: string[] }>;
}

const ID = z.string().uuid();

/** La classe de l'erreur seulement : son message peut porter une clé ou une URL en `?api_key=`. */
function nomErreur(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

export async function ecrireExempleAccroche(d: DependancesExemple, demande: DemandeExemple): Promise<ResultatExemple> {
  const org = demande.organisationId;
  // L'écran valide déjà ses entrées ; ici, tout ce qui n'est pas un uuid est écarté (`$n::uuid[]` lèverait sinon).
  const exclure = demande.exclure.filter((id) => ID.safeParse(id).success);
  const personne = await d.lireCandidat(org, demande.campagneId, exclure);
  if (!personne) return { etat: 'aucun_contact' };

  let credit: boolean | null = null;
  let creditRefuse = false;
  // Un objet plutôt que des `let` : TypeScript ne voit pas les affectations faites dans les collecteurs.
  const collecte: { phrase: string | null; angle: Angle | null; motif: string | null } = { phrase: null, angle: null, motif: null };
  const etapeEditee = { position: 0, canal: demande.canal, corps: demande.corps, dansLeCorps: true };
  const deps: DependancesAccroche = {
    // Seule l'étape éditée : la campagne de la personne n'est pas celle qu'on édite.
    lireEtapes: async () => [etapeEditee],
    longueurSansAccroche: d.base.longueurSansAccroche,
    lireRegles: d.base.lireRegles,
    lireComptes: d.base.lireComptes,
    lireExemples: d.base.lireExemples,
    alea: d.base.alea,
    // Le canal ET la langue de l'étape : la langue du contact n'est pas celle du texte qu'on édite.
    lireContexte: async (o, id) => {
      const ctx = await d.base.lireContexte(o, id);
      return ctx && demande.locale !== null ? { ...ctx, locale: demande.locale } : ctx;
    },
    modelePour: (o) => d.base.modelePour(o),
    // Une seule prise, mémorisée : le second appel du modèle (JSON invalide) ne reprend rien.
    prendreCredit: async (o) => {
      if (credit !== null) return credit;
      credit = await d.prendreCreditExemple(o);
      if (!credit) creditRefuse = true;
      return credit;
    },
    // Écritures : des collecteurs. Rien ne touche la base.
    compterTentative: async () => undefined,
    repousserAuLendemain: async () => undefined,
    repousserDansMinutes: async () => undefined,
    terminerSansTexte: async (_o, _id, _statut, motif, extra: { famille: Famille | null; angle: Angle | null; model: string | null }) => {
      collecte.motif = motif;
      collecte.angle = extra.angle;
    },
    ecrire: async (_o, _id, a) => {
      collecte.phrase = a.texte;
      collecte.angle = a.angle;
    },
    relacher: async () => undefined,
  };
  let issue: IssueEcriture;
  try {
    issue = await traiterEcritureAccroche(deps, { organisationId: org, accrocheId: personne.enrollmentId });
  } catch (err) {
    console.error(`[accroche-exemple] ${JSON.stringify({ etat: 'indisponible', organisationId: org, erreur: nomErreur(err) })}`);
    return { etat: 'indisponible' };
  }
  // Le crédit refusé est testé AVANT l'issue : `traiterEcritureAccroche` rend alors `reportee`.
  if (creditRefuse) return { etat: 'plafond_atteint' };
  if (issue.etat === 'rien' || issue.etat === 'reportee') {
    console.error(`[accroche-exemple] ${JSON.stringify({ etat: 'indisponible', organisationId: org })}`);
    return { etat: 'indisponible' };
  }
  if (issue.statut !== 'written') {
    if (issue.statut === 'failed' && issue.motif === 'sans_cle') return { etat: 'sans_cle' };
    return { etat: 'sans_texte', personne, statut: issue.statut, motif: collecte.motif ?? issue.motif };
  }
  const accroche = collecte.phrase;
  if (accroche === null) return { etat: 'indisponible' };
  let rendu: Awaited<ReturnType<DependancesExemple['rendre']>>;
  try {
    rendu = await d.rendre(org, personne.enrollmentId, demande.corps, demande.sujet, accroche);
  } catch (err) {
    console.error(`[accroche-exemple] ${JSON.stringify({ etat: 'indisponible', organisationId: org, erreur: nomErreur(err) })}`);
    return { etat: 'indisponible' };
  }
  return {
    etat: 'ecrit',
    personne,
    accroche,
    angle: collecte.angle,
    message: rendu.message,
    sujet: rendu.sujet,
    longueur: rendu.message.length,
    limite: demande.canal === 'linkedin_invite' ? PLAFOND_INVITATION : null,
    manquantes: rendu.manquantes,
  };
}

/** Une unité du crédit des exemples, au plafond `exemples_accroche_par_jour` et sur le jour de l'organisation. */
async function prendreCreditExemple(pool: Pool, organizationId: string): Promise<boolean> {
  const plafond = await plafondDuJour(pool, organizationId, 'exemples_accroche_par_jour');
  const jour = jourCourantDansFuseau(await fuseauDeLOrganisation(pool, organizationId));
  const credit = await pool.query<{ ok: boolean }>(
    `select app.consume_provider_credit($1, $2, $3, 1, $4::date) as ok /* jr:accroche_exemple_credit */`,
    [organizationId, PROVIDER_CREDIT_EXEMPLE, plafond, jour],
  );
  return credit.rows[0]?.ok === true;
}

/** Les dépendances de production : lectures et clé Anthropic de l'organisation, crédit à part. */
export function dependancesExempleReelles(pool: Pool, encryptionKey?: string): DependancesExemple {
  const reelles = dependancesAccrocheReelles(pool, encryptionKey);
  return {
    lireCandidat: (org, campagneId, exclure) => lireCandidatExemple(pool, org, campagneId, exclure, Math.random),
    base: {
      lireContexte: (org, id) => lireContexteEssai(pool, org, id),
      lireEtapes: reelles.lireEtapes,
      longueurSansAccroche: reelles.longueurSansAccroche,
      lireRegles: reelles.lireRegles,
      lireComptes: reelles.lireComptes,
      lireExemples: reelles.lireExemples,
      modelePour: reelles.modelePour,
      // Le crédit réel des accroches n'est jamais consommé par un exemple : l'appeler est un défaut.
      prendreCredit: async () => {
        throw new Error('crédit réel des accroches : interdit pour un exemple');
      },
      alea: reelles.alea,
    },
    prendreCreditExemple: (org) => prendreCreditExemple(pool, org),
    rendre: async (org, enrollmentId, corps, sujet, accroche) => {
      const ligne = await chargerLigneInscription(pool, enrollmentId);
      // Pas de ligne, ou celle d'une autre organisation : jamais un message à moitié rendu présenté comme un exemple.
      if (!ligne || ligne.organization_id !== org) throw new Error('inscription introuvable');
      const extraits = (await loadSnippets(pool, [org])).get(org);
      const valeurs = { ...buildMessageValues(ligne, extraits), accroche_ia: accroche };
      const message = renderTemplate(corps, valeurs);
      const objet = sujet === null ? null : renderTemplate(sujet, valeurs);
      const manquantes = [...new Set([...message.missing, ...(objet?.missing ?? [])])];
      return { message: message.text, sujet: objet?.text ?? null, manquantes };
    },
  };
}
