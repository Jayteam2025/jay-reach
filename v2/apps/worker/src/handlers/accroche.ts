/**
 * Écriture des accroches IA en arrière-plan : file `accroche.ecrire` (un job par accroche) et balayage de
 * rattrapage toutes les cinq minutes. Le tick bloque l'étape `accroche_en_attente` tant que la ligne est
 * `pending` ; ce fichier la fait passer à un état terminal, puis relâche les actions retenues.
 *
 * Règles d'ensemble :
 *  - ne rien dépenser pour qui ne partira pas (inscription inactive, suppression active) ;
 *  - un crédit refusé n'est ni une tentative ni un échec : l'écriture est reportée au lendemain ;
 *  - le texte écrit est celui qui sera rendu tel quel : aucune retouche après la garde ;
 *  - chaque état terminal relâche l'action bloquée (elle repart et se bloque `missing_variable` si l'accroche
 *    n'est pas écrite, nommée, plutôt que d'attendre à jamais).
 * Aucune importation d'un sous-chemin de `@jay-reach/core` : il pointe vers des sources .ts, absentes du build.
 */
import type { Pool } from 'pg';
import type PgBoss from 'pg-boss';
import { z } from 'zod';
import {
  LISTE_NOIRE_DEFAUT,
  anglesPermis,
  apprendreExemples,
  choisirAngleImpose,
  compterTentativeAccroche,
  construireConsigne,
  creerAccrochesManquantes,
  ecrireAccroche,
  expirerAccrochesEnAttente,
  familleDe,
  garder,
  lireAccrochesAEnfiler,
  lireComptesAngles,
  lireContexteEcriture,
  lireEtapesAvecAccroche,
  lireExemplesPourConsigne,
  lireReglesDeTon,
  majHorlogeEcrivable,
  organisationsAvecAccroches,
  relacherActionsEnAttenteDAccroche,
  relacherAttentesResolues,
  renderTemplate,
  repousserAccrocheAuLendemain,
  repousserAccrocheDansMinutes,
  resolveScoringModel,
  selectionnerExemplesAppris,
  tauxMesures,
  terminerAccrocheSansTexte,
  analyserSortie,
  fuseauDeLOrganisation,
  jourCourantDansFuseau,
  plafondDuJour,
  type Angle,
  type CompteAngle,
  type ContexteEcriture,
  type EntreesAccroche,
  type EtapeAvecAccroche,
  type ExemplesPourConsigne,
  type Famille,
} from '@jay-reach/core';
import { createAnthropicLLM, type LLMRequest, type LLMResponse } from '@jay-reach/providers';
import { resolveProviderCredentials } from '../credentials.js';
import { buildMessageValues, chargerLigneInscription, loadSnippets } from './message-values.js';

/** Fournisseur du crédit du jour des accroches : distinct de `anthropic` (la notation), pour que l'un n'épuise pas l'autre. */
export const PROVIDER_CREDIT_ACCROCHE = 'anthropic_accroche';

/**
 * Une unité du crédit du jour des accroches, au plafond `accroches_par_jour` et sur le jour de l'organisation.
 * Plafond atteint : `false`.
 */
export async function prendreCreditAccroche(pool: Pool, organizationId: string): Promise<boolean> {
  const plafond = await plafondDuJour(pool, organizationId, 'accroches_par_jour');
  const jour = jourCourantDansFuseau(await fuseauDeLOrganisation(pool, organizationId));
  const credit = await pool.query<{ ok: boolean }>(
    `select app.consume_provider_credit($1, $2, $3, 1, $4::date) as ok /* jr:accroche_credit */`,
    [organizationId, PROVIDER_CREDIT_ACCROCHE, plafond, jour],
  );
  return credit.rows[0]?.ok === true;
}

export const FILE_ACCROCHE = 'accroche.ecrire';

export const schemaJobAccroche = z.object({ organisationId: z.string().uuid(), accrocheId: z.string().uuid() });
export type JobAccroche = z.infer<typeof schemaJobAccroche>;

/** Plafond d'une accroche hors invitation LinkedIn (email, message LinkedIn). */
export const PLAFOND_ACCROCHE_DEFAUT = 280;
/** Une invitation LinkedIn tient toute la note en 300 caractères. */
export const PLAFOND_INVITATION = 300;
/** Appels au modèle au plus par accroche, cumulés sur toutes les exécutions (spec). */
const TENTATIVES_LLM_MAX = 2;
/** Un appel qui a levé une erreur technique est retenté dans ce délai, jamais en boucle. */
const REPRISE_ERREUR_LLM_MINUTES = 30;
/** Sous ce plafond, une accroche ne tient pas : l'échec de longueur est certain, on ne dépense rien. */
const PLAFOND_MIN_ACCROCHE = 40;
const LANGUES = ['fr', 'en', 'nl'] as const;

export type IssueEcriture =
  | { readonly etat: 'rien'; readonly raison: 'absente' | 'pas_pending' | 'non_ecrivable' | 'sans_modele' }
  | { readonly etat: 'reportee' }
  | { readonly etat: 'terminee'; readonly statut: 'written' | 'refused' | 'guard_failed' | 'failed'; readonly motif: string | null };

/** Le modèle de l'organisation : sa clé et son niveau « smart » sont déjà résolus. */
export interface ModeleLLM {
  readonly modele: string;
  complete(req: LLMRequest): Promise<LLMResponse>;
}

/** Tout ce que l'écriture touche hors de sa propre logique, injecté pour la jouer sans base ni réseau. */
export interface DependancesAccroche {
  lireContexte(organisationId: string, accrocheId: string): Promise<ContexteEcriture | null>;
  lireEtapes(organisationId: string, campagneId: string, locale: string | null): Promise<EtapeAvecAccroche[]>;
  /** Longueur du corps d'une invitation rendu pour cette inscription, `{{accroche_ia}}` vide. */
  longueurSansAccroche(organisationId: string, enrollmentId: string, corps: string): Promise<number>;
  lireRegles(organisationId: string): Promise<string>;
  lireComptes(organisationId: string): Promise<CompteAngle[]>;
  lireExemples(organisationId: string, famille: Famille): Promise<ExemplesPourConsigne>;
  /** `null` : pas de clé Anthropic pour cette organisation. */
  modelePour(organisationId: string): Promise<ModeleLLM | null>;
  /** Un crédit Anthropic du jour ; `false` quand le plafond est atteint. */
  prendreCredit(organisationId: string): Promise<boolean>;
  alea(): number;
  compterTentative(organisationId: string, accrocheId: string): Promise<void>;
  repousserAuLendemain(organisationId: string, accrocheId: string): Promise<void>;
  repousserDansMinutes(organisationId: string, accrocheId: string, minutes: number): Promise<void>;
  terminerSansTexte(
    organisationId: string,
    accrocheId: string,
    statut: 'refused' | 'guard_failed' | 'failed',
    motif: string,
    extra: { famille: Famille | null; angle: Angle | null; model: string | null },
  ): Promise<void>;
  ecrire(organisationId: string, accrocheId: string, a: Parameters<typeof ecrireAccroche>[3]): Promise<void>;
  relacher(organisationId: string, enrollmentId: string): Promise<void>;
}

const present = (v: string | null): string | undefined => (v !== null && v.trim() !== '' ? v : undefined);

/** Les entrées citables, depuis la ligne lue : un champ vide est absent, jamais une chaîne vide. */
export function entreesDe(c: ContexteEcriture): EntreesAccroche {
  const e: EntreesAccroche = {};
  const prenom = present(c.prenom);
  const titre = present(c.titre);
  const entreprise = present(c.entreprise);
  const taille = present(c.tailleEntreprise);
  const categorie = present(c.categorieEntreprise);
  if (prenom) e.prenom = prenom;
  if (titre) e.titre = titre;
  if (entreprise) e.entreprise = entreprise;
  if (taille) e.tailleEntreprise = taille;
  if (categorie) e.categorieEntreprise = categorie;
  if (c.signal) {
    const titreSignal = present(c.signal.titre);
    const date = present(c.signal.date);
    e.signal = { kind: c.signal.kind, ...(titreSignal ? { titre: titreSignal } : {}), ...(date ? { date } : {}) };
  }
  if (c.post.etat === 'relu') {
    const auteur = present(c.post.auteur);
    const sujet = present(c.post.sujet);
    e.post = { relu: true, ...(auteur ? { auteur } : {}), ...(sujet ? { sujet } : {}) };
  }
  return e;
}

function langueDe(locale: string | null): 'fr' | 'en' | 'nl' {
  return LANGUES.find((l) => l === locale) ?? 'fr';
}

/** Le plus strict des plafonds des étapes qui utilisent la variable. */
async function plafondPour(d: DependancesAccroche, org: string, enrollmentId: string, etapes: EtapeAvecAccroche[]): Promise<number> {
  const plafonds = await Promise.all(
    etapes.map(async (e) =>
      e.canal === 'linkedin_invite' && e.dansLeCorps
        ? PLAFOND_INVITATION - (await d.longueurSansAccroche(org, enrollmentId, e.corps))
        : PLAFOND_ACCROCHE_DEFAUT,
    ),
  );
  return Math.max(0, Math.min(...plafonds));
}

/** Écrit l'accroche d'UNE inscription. Voir l'en-tête du fichier pour les règles. */
export async function traiterEcritureAccroche(d: DependancesAccroche, job: JobAccroche): Promise<IssueEcriture> {
  const org = job.organisationId;
  const ctx = await d.lireContexte(org, job.accrocheId);
  if (!ctx) return { etat: 'rien', raison: 'absente' };
  if (ctx.statut !== 'pending') return { etat: 'rien', raison: 'pas_pending' };
  // Rien n'est dépensé pour qui ne partira pas (inscription ou campagne inactive, suppression, post pas encore relu) :
  // la ligne reste `pending`, son horloge de 36 h est arrêtée, le balayage reviendra.
  if (!ctx.ecrivable) return { etat: 'rien', raison: 'non_ecrivable' };

  const etapes = await d.lireEtapes(org, ctx.campagneId, ctx.locale);
  const premiere = etapes[0];
  if (!premiere) return { etat: 'rien', raison: 'sans_modele' };

  const terminer = async (
    statut: 'refused' | 'guard_failed' | 'failed',
    motif: string,
    extra: { famille: Famille | null; angle: Angle | null; model: string | null } = { famille: null, angle: null, model: null },
  ): Promise<IssueEcriture> => {
    await d.terminerSansTexte(org, job.accrocheId, statut, motif, extra);
    await d.relacher(org, ctx.enrollmentId);
    return { etat: 'terminee', statut, motif };
  };

  // Deux appels au plus par accroche, toutes exécutions confondues : au-delà, rien n'est dépensé.
  if (ctx.tentatives >= TENTATIVES_LLM_MAX) return terminer('failed', 'erreur_llm');

  const llm = await d.modelePour(org);
  if (!llm) return terminer('failed', 'sans_cle');

  const entrees = entreesDe(ctx);
  const famille = familleDe(entrees);
  const [regles, comptes, exemples, plafond] = await Promise.all([
    d.lireRegles(org),
    d.lireComptes(org),
    d.lireExemples(org, famille),
    plafondPour(d, org, ctx.enrollmentId, etapes),
  ]);
  if (plafond < PLAFOND_MIN_ACCROCHE) return terminer('guard_failed', 'longueur', { famille, angle: null, model: null });
  const angleImpose = choisirAngleImpose(d.alea, anglesPermis(entrees), comptes, famille);
  const consigne = construireConsigne({
    entrees,
    corpsEtape: premiere.corps,
    langue: langueDe(ctx.locale),
    plafond,
    exemplesOperateur: exemples.operateur,
    exemplesAppris: selectionnerExemplesAppris(exemples.appris),
    regles,
    taux: tauxMesures(comptes, famille),
    angleImpose,
  });

  let user = consigne.user;
  for (let faites = ctx.tentatives; faites < TENTATIVES_LLM_MAX; faites += 1) {
    // Un crédit par appel. Refusé : ni tentative ni échec, l'écriture repart demain.
    if (!(await d.prendreCredit(org))) {
      await d.repousserAuLendemain(org, job.accrocheId);
      return { etat: 'reportee' };
    }
    await d.compterTentative(org, job.accrocheId);
    let reponse: Awaited<ReturnType<ModeleLLM['complete']>>;
    try {
      reponse = await llm.complete({ tier: 'smart', system: consigne.system, user, jsonMode: true });
    } catch (err) {
      // Erreur technique (clé révoquée, 429, 5xx) : l'appel a eu lieu, il est compté et son crédit n'est pas rendu.
      // Jamais relancée à pg-boss ni au balayage : un essai de plus dans 30 minutes, puis `erreur_llm`.
      console.error(`[accroche] appel au modèle en échec (${err instanceof Error ? err.name : 'erreur'})`);
      if (faites + 1 >= TENTATIVES_LLM_MAX) return terminer('failed', 'erreur_llm', { famille, angle: angleImpose, model: llm.modele });
      await d.repousserDansMinutes(org, job.accrocheId, REPRISE_ERREUR_LLM_MINUTES);
      return { etat: 'reportee' };
    }
    const analyse = analyserSortie(reponse.text);
    if (!analyse.ok) {
      user = `${consigne.user}\n\nTa réponse précédente a été rejetée : ${analyse.erreur}\nCorrige et réponds uniquement par l'objet JSON demandé.`;
      continue;
    }
    const sortie = analyse.valeur;
    const extra = { famille, angle: angleImpose, model: llm.modele };
    if ('refus' in sortie) return terminer('refused', sortie.refus.slice(0, 200), extra);
    const verdict = garder(sortie, entrees, { plafond, listeBlanche: [ctx.nomOrganisation, 'LinkedIn'], listeNoire: [...LISTE_NOIRE_DEFAUT] });
    if (!verdict.ok) return terminer('guard_failed', verdict.motif, { ...extra, angle: sortie.angle });
    await d.ecrire(org, job.accrocheId, {
      angle: sortie.angle,
      famille,
      texte: sortie.phrase,
      sources: sortie.faits,
      exploration: angleImpose !== null,
      modele: llm.modele,
    });
    await d.relacher(org, ctx.enrollmentId);
    return { etat: 'terminee', statut: 'written', motif: null };
  }
  return terminer('failed', 'json_invalide', { famille, angle: angleImpose, model: llm.modele });
}

/** Les dépendances de production : base, clé Anthropic de l'organisation, crédit du jour. */
export function dependancesAccrocheReelles(pool: Pool, encryptionKey?: string): DependancesAccroche {
  const provider = createAnthropicLLM({ resolveModel: resolveScoringModel });
  return {
    lireContexte: (org, id) => lireContexteEcriture(pool, org, id),
    lireEtapes: (org, campagne, locale) => lireEtapesAvecAccroche(pool, org, campagne, locale),
    longueurSansAccroche: async (org, enrollmentId, corps) => {
      const ligne = await chargerLigneInscription(pool, enrollmentId);
      // Une ligne d'une autre organisation ne sert à rien : la longueur retombe sur le corps brut.
      if (!ligne || ligne.organization_id !== org) return corps.length;
      const extraits = (await loadSnippets(pool, [org])).get(org);
      const valeurs = buildMessageValues(ligne, extraits);
      return renderTemplate(corps, { ...valeurs, accroche_ia: '' }).text.length;
    },
    lireRegles: (org) => lireReglesDeTon(pool, org),
    lireComptes: (org) => lireComptesAngles(pool, org),
    lireExemples: (org, famille) => lireExemplesPourConsigne(pool, org, famille),
    modelePour: async (org) => {
      const credentials = await resolveProviderCredentials(pool, org, 'anthropic', { encryptionKey });
      const apiKey = credentials?.api_key;
      if (!apiKey) return null;
      const config = { model_smart: credentials?.model_smart };
      return {
        modele: resolveScoringModel('smart', config),
        complete: (req) => provider.complete(req, { workspaceId: org, providerType: 'anthropic', apiKey, credentials: {}, config }),
      };
    },
    prendreCredit: (org) => prendreCreditAccroche(pool, org),
    alea: Math.random,
    compterTentative: (org, id) => compterTentativeAccroche(pool, org, id),
    repousserAuLendemain: (org, id) => repousserAccrocheAuLendemain(pool, org, id),
    repousserDansMinutes: (org, id, minutes) => repousserAccrocheDansMinutes(pool, org, id, minutes),
    terminerSansTexte: async (org, id, statut, motif, extra) => {
      await terminerAccrocheSansTexte(pool, org, id, statut, motif, extra);
    },
    ecrire: async (org, id, a) => {
      await ecrireAccroche(pool, org, id, a);
    },
    relacher: async (org, enrollmentId) => {
      await relacherActionsEnAttenteDAccroche(pool, org, enrollmentId);
    },
  };
}

export interface BilanBalayageAccroches {
  readonly creees: number;
  readonly expirees: number;
  readonly enfilees: number;
  readonly relachees: number;
  readonly exemplesAppris: number;
}

/**
 * Le balayage de rattrapage, toutes les cinq minutes. Chaque étape est isolée : une panne de l'une
 * (base, file) n'empêche pas les autres, et seul le type d'erreur est journalisé.
 */
export async function balayerAccroches(pool: Pool, boss: PgBoss): Promise<BilanBalayageAccroches> {
  const bilan = { creees: 0, expirees: 0, enfilees: 0, relachees: 0, exemplesAppris: 0 };
  const etape = async (nom: string, f: () => Promise<void>): Promise<void> => {
    try {
      await f();
    } catch (err) {
      console.error(`[accroche] balayage : étape « ${nom} » en échec (${err instanceof Error ? err.name : 'erreur'})`);
    }
  };
  await etape('creation', async () => {
    bilan.creees = await creerAccrochesManquantes(pool);
  });
  // L'horloge de 36 h ne tourne que pendant que l'accroche est écrivable : posée ici, avant la garde.
  await etape('horloge', async () => {
    await majHorlogeEcrivable(pool);
  });
  // Les expirées AVANT l'enfilage : une accroche abandonnée ne doit pas repartir en file.
  await etape('delai', async () => {
    // Pas de relâche ici : l'étape « relache » ci-dessous ferme toute action dont l'accroche n'est plus `pending`.
    bilan.expirees = (await expirerAccrochesEnAttente(pool)).length;
  });
  await etape('enfilage', async () => {
    for (const { id, organisationId } of await lireAccrochesAEnfiler(pool)) {
      const donnees: JobAccroche = { organisationId, accrocheId: id };
      const envoye = await boss.send(FILE_ACCROCHE, donnees, { singletonKey: id });
      if (envoye !== null) bilan.enfilees += 1;
    }
  });
  // Filet contre la course tick / écriture : une action bloquée dont l'accroche n'est plus `pending`.
  await etape('relache', async () => {
    bilan.relachees = await relacherAttentesResolues(pool);
  });
  await etape('apprentissage', async () => {
    for (const org of await organisationsAvecAccroches(pool)) {
      bilan.exemplesAppris += await apprendreExemples(pool, org);
    }
  });
  return bilan;
}
