/**
 * Passage à blanc des accroches : `jay-reach accroche essai --organisation <uuid> [--campagne <uuid>] [--nombre <1..50>] [--corps <texte>]`.
 *
 * Écrit les accroches de N inscriptions écrivables pour les relire. Passe par `traiterEcritureAccroche` avec les
 * VRAIES lectures, le vrai modèle et le vrai crédit Anthropic, mais les six dépendances d'écriture sont remplacées
 * ICI par des collecteurs : aucune ligne `accroches`, aucune tentative, aucun report, aucune relâche, aucun envoi.
 * Liste BLANCHE : `base` est typé sans les six écritures et `deps` nomme chaque membre (pas de `...base`) ; une
 * dépendance ajoutée plus tard à `DependancesAccroche` fait échouer le typage ici au lieu de passer en silence.
 * Le harnais `test/pg-verify/accroche-essai.sh` prouve en plus, sur Postgres, qu'aucune écriture n'est émise.
 *
 * Ce fichier n'a aucun garde « lancé directement » : le point d'entrée est `../cli/accroche.ts`, que ni le worker ni
 * un module qu'il importe ne doivent importer (le bundle du worker l'inlinerait).
 */
import { z } from 'zod';
import { analyserSortie, utiliseAccroche, type Angle, type ContexteEcriture, type EtapeAvecAccroche, type Famille } from '@jay-reach/core';
import { traiterEcritureAccroche, type DependancesAccroche, type IssueEcriture } from './accroche.js';

export const NOMBRE_ESSAI_DEFAUT = 20;
export const NOMBRE_ESSAI_MAX = 50;

export const CORPS_ESSAI_MAX = 5000;

export const USAGE_ACCROCHE =
  'Usage : jay-reach accroche essai --organisation <uuid> [--campagne <uuid>] [--nombre <1..50, défaut 20>] [--corps "<texte contenant {{accroche_ia}}>" (avec --campagne : remplace le corps de l\'étape de référence, sans rien écrire)]';

const schemaArguments = z
  .object({
    organisation: z.string().uuid(),
    campagne: z.string().uuid().optional(),
    nombre: z.coerce.number().int().min(1).max(NOMBRE_ESSAI_MAX).default(NOMBRE_ESSAI_DEFAUT),
    corps: z
      .string()
      .max(CORPS_ESSAI_MAX)
      .refine(utiliseAccroche, { message: 'doit contenir {{accroche_ia}}' })
      .optional(),
  })
  .strict()
  .refine((a) => a.corps === undefined || a.campagne !== undefined, { message: '--corps exige --campagne', path: ['corps'] });
export type ArgumentsEssai = z.infer<typeof schemaArguments>;

/** Les écritures de `DependancesAccroche`, que l'essai remplace toutes par des collecteurs. */
type EcrituresAccroche = 'compterTentative' | 'repousserAuLendemain' | 'repousserDansMinutes' | 'terminerSansTexte' | 'ecrire' | 'relacher';
export type LecturesAccroche = Omit<DependancesAccroche, EcrituresAccroche>;

export interface DependancesEssai {
  ecrire(ligne: string): void;
  /**
   * Inscriptions écrivables, les plus récentes d'abord : d'une campagne ACTIVE dont une étape utilise la variable, ou,
   * avec `campagneId`, de cette campagne quel que soit son statut (sauf archivée).
   */
  lireInscriptions(organisationId: string, nombre: number, campagneId?: string): Promise<{ enrollmentId: string; contactId: string }[]>;
  /** Première étape à message de la campagne (modèle de remplacement quand aucune étape n'utilise la variable). */
  lirePremiereEtape(organisationId: string, campagneId: string, locale: string | null): Promise<EtapeAvecAccroche | null>;
  lireContexteEssai(organisationId: string, enrollmentId: string): Promise<ContexteEcriture | null>;
  /** Lectures, modèle, crédit : le type n'a PAS les six écritures de production, elles ne peuvent pas passer ici. */
  base: LecturesAccroche;
}

/** `--cle valeur` deux à deux après `essai` ; tout le reste est refusé par le schéma. */
function lireArguments(argv: readonly string[]): { ok: true; valeur: ArgumentsEssai } | { ok: false; erreur: string } {
  const brut: Record<string, string> = {};
  const reste = argv.slice(1);
  for (let i = 0; i < reste.length; i += 2) {
    const cle = reste[i];
    const valeur = reste[i + 1];
    if (!cle || !cle.startsWith('--') || valeur === undefined) return { ok: false, erreur: `Argument incomplet : ${cle ?? ''}` };
    brut[cle.slice(2)] = valeur;
  }
  const r = schemaArguments.safeParse(brut);
  if (!r.success) return { ok: false, erreur: r.error.issues.map((i) => `${i.path.join('.') || 'arguments'} : ${i.message}`).join(' ; ') };
  return { ok: true, valeur: r.data };
}

interface Collecte {
  angle: Angle | null;
  phrase: string | null;
  explored: boolean;
  statut: 'written' | 'refused' | 'guard_failed' | 'failed' | null;
  motif: string | null;
}

/** Ce que l'essai imprime pour un lead. */
export interface LigneEssai {
  contact_id: string;
  angle: Angle | null;
  phrase: string | null;
  explored: boolean;
  verdict: string;
  /** Jetons du modèle pour ce lead (somme des appels) ; `null` si aucun appel. */
  jetons: { entree: number; sortie: number } | null;
}

function verdictDe(issue: IssueEcriture): string {
  if (issue.etat === 'rien') return `rien:${issue.raison}`;
  if (issue.etat === 'reportee') return 'reportee';
  return issue.motif ? `${issue.statut}:${issue.motif}` : issue.statut;
}

/** Joue l'écriture d'UN lead sans rien enregistrer. `creditRefuse` : le plafond du jour est atteint. */
async function essayer(
  d: DependancesEssai,
  organisationId: string,
  cible: { enrollmentId: string; contactId: string },
  avecCampagne: boolean,
  corps: string | undefined,
): Promise<{ ligne: LigneEssai; issue: IssueEcriture; creditRefuse: boolean; modeleVu: string | null }> {
  const collecte: Collecte = { angle: null, phrase: null, explored: false, statut: null, motif: null };
  let derniereReponse: string | null = null;
  let creditRefuse = false;
  let modeleVu: string | null = null;
  let jetons: { entree: number; sortie: number } | null = null;
  const deps: DependancesAccroche = {
    // Campagne désignée sans la variable dans aucun modèle : la première étape à message sert de modèle (plafond 280).
    lireEtapes: async (org, campagneId, locale) => {
      const lues = await d.base.lireEtapes(org, campagneId, locale);
      let etapes = lues;
      if (lues.length === 0 && avecCampagne) {
        const premiere = await d.lirePremiereEtape(org, campagneId, locale);
        etapes = premiere ? [premiere] : [];
      }
      if (corps === undefined) return etapes;
      // `--corps` : l'étape de référence garde position et canal, son corps est remplacé EN MÉMOIRE (rien n'est écrit).
      const reference = etapes.find((e) => e.dansLeCorps) ?? etapes[0];
      return etapes.map((e) => (e === reference ? { position: e.position, canal: e.canal, corps, dansLeCorps: true } : e));
    },
    longueurSansAccroche: d.base.longueurSansAccroche,
    lireRegles: d.base.lireRegles,
    lireComptes: d.base.lireComptes,
    lireExemples: d.base.lireExemples,
    alea: d.base.alea,
    // L'identifiant d'accroche du job est l'inscription : le contexte virtuel n'a pas de ligne `accroches`.
    lireContexte: (org, id) => d.lireContexteEssai(org, id),
    modelePour: async (org) => {
      const modele = await d.base.modelePour(org);
      if (!modele) return null;
      modeleVu = modele.modele;
      return {
        modele: modele.modele,
        complete: async (req) => {
          const reponse = await modele.complete(req);
          derniereReponse = reponse.text;
          jetons = {
            entree: (jetons?.entree ?? 0) + reponse.usage.input_tokens,
            sortie: (jetons?.sortie ?? 0) + reponse.usage.output_tokens,
          };
          return reponse;
        },
      };
    },
    prendreCredit: async (org) => {
      const ok = await d.base.prendreCredit(org);
      if (!ok) creditRefuse = true;
      return ok;
    },
    // Écritures : des collecteurs. Rien ne touche la base.
    compterTentative: async () => undefined,
    repousserAuLendemain: async () => undefined,
    repousserDansMinutes: async () => undefined,
    terminerSansTexte: async (_org, _id, statut, motif, extra: { famille: Famille | null; angle: Angle | null; model: string | null }) => {
      collecte.statut = statut;
      collecte.motif = motif;
      collecte.angle = extra.angle;
    },
    ecrire: async (_org, _id, a) => {
      collecte.statut = 'written';
      collecte.angle = a.angle;
      collecte.phrase = a.texte;
      collecte.explored = a.exploration;
    },
    relacher: async () => undefined,
  };
  const issue = await traiterEcritureAccroche(deps, { organisationId, accrocheId: cible.enrollmentId });
  // Une accroche refusée par la garde n'est pas écrite, mais la relire dit POURQUOI elle a échoué.
  if (collecte.statut === 'guard_failed' && derniereReponse !== null) {
    const analyse = analyserSortie(derniereReponse);
    if (analyse.ok && 'phrase' in analyse.valeur) collecte.phrase = analyse.valeur.phrase;
  }
  return {
    issue,
    creditRefuse,
    modeleVu,
    ligne: { contact_id: cible.contactId, angle: collecte.angle, phrase: collecte.phrase, explored: collecte.explored, verdict: verdictDe(issue), jetons },
  };
}

/** Rend le code de sortie : 0 passage joué, 2 arguments invalides. */
export async function executerCommande(argv: readonly string[], d: DependancesEssai): Promise<number> {
  if (argv[0] !== 'essai') {
    d.ecrire(USAGE_ACCROCHE);
    return 2;
  }
  const args = lireArguments(argv);
  if (!args.ok) {
    d.ecrire(`${args.erreur}\n${USAGE_ACCROCHE}`);
    return 2;
  }
  const { organisation, nombre, campagne, corps } = args.valeur;
  const cibles = await d.lireInscriptions(organisation, nombre, campagne);
  let arret: string | null = null;
  const bilan = { total: 0, written: 0, refused: 0, guard_failed: 0, failed: 0, reportees: 0 };
  let creditAtteint = false;
  let jetonsEntree = 0;
  let jetonsSortie = 0;
  let modele: string | null = null;
  for (const cible of cibles) {
    const { ligne, issue, creditRefuse, modeleVu } = await essayer(d, organisation, cible, campagne !== undefined, corps);
    jetonsEntree += ligne.jetons?.entree ?? 0;
    jetonsSortie += ligne.jetons?.sortie ?? 0;
    modele = modeleVu ?? modele;
    bilan.total += 1;
    if (issue.etat === 'reportee') bilan.reportees += 1;
    else if (issue.etat === 'terminee') bilan[issue.statut] += 1;
    d.ecrire(JSON.stringify(ligne));
    if (creditRefuse) {
      // Le plafond du jour est atteint : insister ne ferait que répéter le refus pour chaque lead restant.
      creditAtteint = true;
      arret = 'credit_atteint';
      break;
    }
    // Une erreur du modèle (clé révoquée, 429, 5xx) coûte un crédit réel par lead : on s'arrête à la première.
    if (issue.etat === 'reportee') {
      arret = 'erreur_modele';
      break;
    }
    if (issue.etat === 'rien' && issue.raison === 'sans_modele') {
      arret = 'sans_modele';
      break;
    }
  }
  const evalues = bilan.total - bilan.reportees;
  d.ecrire(JSON.stringify({ ...bilan, taux_guard_failed: evalues === 0 ? 0 : bilan.guard_failed / evalues, credit_atteint: creditAtteint, arret, jetons_entree: jetonsEntree, jetons_sortie: jetonsSortie, modele }));
  return 0;
}
