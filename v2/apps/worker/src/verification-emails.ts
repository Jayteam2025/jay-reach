/**
 * Balayage de vérification des adresses restées `unknown`.
 *
 * La vérification Reoon n'avait lieu qu'à l'enrichissement FullEnrich. Les contacts nés
 * autrement (ajout manuel, import CSV) restaient en `email_status = 'unknown'` pour toujours,
 * et le gate de délivrabilité les bloquait, même inscrits dans une campagne. Ce balayage les
 * rattrape : à chaque passage il vérifie au plus `VERIFICATIONS_PAR_PASSAGE` adresses, en
 * donnant la priorité à celles dont le contact est déjà inscrit à une campagne.
 *
 * Garanties :
 *  - rien n'est écrit quand le verdict est `unknown` (clé absente, plafond atteint, panne) :
 *    le contact reste candidat, sans cache il sera revu au passage suivant ;
 *  - l'écriture est gardée (`email_status = 'unknown'` et même adresse) : un enrichissement
 *    ou une édition qui passerait entre-temps n'est jamais écrasé ;
 *  - jamais d'exception, et aucun journal ne porte une adresse ni une chaîne de connexion ;
 *  - deux passages ne se chevauchent pas dans le process : drapeau en mémoire.
 *
 * Pas de verrou consultatif Postgres entre workers, volontairement : le pool de production n'a
 * que 4 connexions sur un pooler en mode session, et un passage peut durer une douzaine de
 * minutes (20 appels Reoon, 35 s de délai maximal chacun). Un verrou tenu sur une connexion
 * dédiée en immobiliserait une sur quatre, plus une seconde pour chaque requête. Tout passe par
 * `pool.query` (connexion empruntée le temps d'une requête). Il n'y a qu'un worker en
 * production ; un chevauchement au déploiement ne coûte au pire qu'un crédit Reoon en double,
 * et l'écriture est gardée (`email_status = 'unknown'` et même adresse).
 */
import type { Pool } from 'pg';
import { resolveProviderCredentials } from './credentials.js';
import { reprendreInscriptionsVerifiees } from './handlers/sequence.js';
import { PLAFOND_REOON_PAR_DEFAUT, verifyDeliverability, type Deliverability } from './email-verification.js';

/** Nombre maximal d'adresses vérifiées par passage (toutes organisations confondues). */
export const VERIFICATIONS_PAR_PASSAGE = 20;

/** Après ce nombre d'erreurs de suite pour une organisation, on arrête son passage. */
const ERREURS_CONSECUTIVES_MAX = 3;
/** Garde-fou contre une boucle de relecture : jamais plus de rounds que cela. */
const TOURS_MAX = 50;

const FOURNISSEUR_REOON = 'reoon';

/**
 * Sélection des contacts à vérifier.
 *
 * Paramètres :
 *   $1 integer  : nombre maximal de lignes ;
 *   $2 uuid[]   : organisations à écarter (sans clé Reoon, plafond atteint, en erreur) ;
 *   $3 uuid[]   : contacts déjà traités pendant ce passage.
 *
 * Candidat = email présent, `email_status = 'unknown'`, organisation qui a une clé Reoon CONFIGURÉE (`credentials.status = 'configured'` : une ligne de
 * config seule, `unconfigured`, ne compte pas)
 * (sans elle, rien à faire : on ne la sélectionne pas, plutôt que d'avertir à chaque passage), et aucune entrée de cache Reoon valide
 * pour cette adresse dans son organisation (clé de cache = adresse `trim` + `lower`, comme
 * `verifyDeliverability`). Ordre : d'abord les contacts inscrits (active, paused ou paused_absence), puis les
 * plus anciens.
 */
export const SQL_CONTACTS_A_VERIFIER = `
  select c.id, c.organization_id, lower(btrim(c.email)) as adresse
    from contacts c
   where c.email is not null
     and btrim(c.email) <> ''
     and c.email_status = 'unknown'
     and not (c.organization_id = any($2::uuid[]))
     and not (c.id = any($3::uuid[]))
     and exists (
           select 1 from credentials cr
            where cr.organization_id = c.organization_id
              and cr.provider_id = 'reoon'
              and cr.status = 'configured')
     and not exists (
           select 1 from provider_cache pc
            where pc.organization_id = c.organization_id
              and pc.cache_type = 'reoon_verify'
              and pc.cache_key = lower(btrim(c.email))
              and pc.expires_at > now())
   order by exists (
              select 1 from enrollments e
               where e.contact_id = c.id
                 and e.organization_id = c.organization_id
                 and e.status in ('active', 'paused', 'paused_absence')) desc,
            c.created_at asc
   limit $1`;

/**
 * Écriture du verdict, gardée.
 * Paramètres : $1 verdict (email_status), $2 confiance, $3 id du contact, $4 adresse normalisée.
 * Ne touche pas à `enriched_at`.
 */
export const SQL_ECRIRE_VERDICT = `
  update contacts
     set email_status = $1::email_status, email_confidence = $2
   where id = $3
     and lower(btrim(email)) = $4
     and email_status = 'unknown'`;

interface LigneContact {
  readonly id: string;
  readonly organization_id: string;
  readonly adresse: string;
}

export interface BilanVerifications {
  /** Adresses effectivement soumises à `verifyDeliverability`. */
  verifies: number;
  /** Écritures réalisées, par verdict. Jamais `unknown`. */
  ecrits: Partial<Record<Deliverability, number>>;
  /** Contacts non vérifiés : organisation sans clé, plafond atteint ou arrêtée sur erreurs. */
  sautes: number;
  /** Vérifications dont le verdict est resté `unknown` (rien d'écrit). */
  inconnus: number;
  /** Erreurs absorbées (base, lecture de clé, écriture). */
  erreurs: number;
  /** Inscriptions en pause `email_gate:email_non_verifie` reprises après un verdict `valid`. */
  reprises: number;
  /** Renseigné quand le passage n'a pas eu lieu. */
  ignore: 'deja_en_cours' | null;
}

export interface OptionsBalayageVerifications {
  readonly limite?: number;
}

function bilanVide(): BilanVerifications {
  return { verifies: 0, ecrits: {}, sautes: 0, inconnus: 0, erreurs: 0, reprises: 0, ignore: null };
}

function journaliserBilan(bilan: BilanVerifications): void {
  // Passage à vide (rien à vérifier) : pas de ligne toutes les cinq minutes dans les journaux.
  if (bilan.verifies === 0 && bilan.sautes === 0 && bilan.erreurs === 0 && bilan.ignore === null) return;
  const ecrits = Object.entries(bilan.ecrits).map(([verdict, n]) => `${verdict}=${n}`).join(',') || 'aucun';
  console.log(
    `[verif-balayage] vérifiés=${bilan.verifies} écrits=${ecrits} inconnus=${bilan.inconnus} repris=${bilan.reprises} sautés=${bilan.sautes} erreurs=${bilan.erreurs}`
      + (bilan.ignore ? ` ignoré=${bilan.ignore}` : ''),
  );
}

/** Nom de l'erreur seulement : son message pourrait porter une adresse ou une chaîne de connexion. */
function nomErreur(err: unknown): string {
  return err instanceof Error ? err.name : 'inconnue';
}

let passageEnCours = false;

interface CleOrganisation {
  readonly apiKey: string;
  readonly plafond: number;
}

/**
 * Un passage du balayage. Ne lève jamais.
 */
export async function balayerVerificationsEmail(
  pool: Pool,
  encryptionKey: string | undefined,
  options: OptionsBalayageVerifications = {},
): Promise<BilanVerifications> {
  const bilan = bilanVide();
  if (passageEnCours) {
    bilan.ignore = 'deja_en_cours';
    return bilan;
  }
  passageEnCours = true;
  try {
    try {
      await passage(pool, encryptionKey, options.limite ?? VERIFICATIONS_PAR_PASSAGE, bilan);
    } catch (err) {
      console.error(`[verif-balayage] passage interrompu (${nomErreur(err)})`);
      bilan.erreurs += 1;
    }
    // À CHAQUE passage, sans condition, MÊME si `passage` a levé : un `valid` posé ailleurs (enrichissement)
    // ou une reprise échouée au passage précédent laisseraient sinon l'inscription en pause durablement. La
    // requête est bornée et vide quand rien n'est à reprendre. Un échec n'invalide pas le passage (les
    // verdicts sont écrits), et la reprise a son propre try/catch.
    try {
      bilan.reprises = await reprendreInscriptionsVerifiees(pool);
    } catch (err) {
      console.error(`[verif-balayage] reprise des inscriptions impossible (${nomErreur(err)})`);
      bilan.erreurs += 1;
    }
  } finally {
    passageEnCours = false;
    journaliserBilan(bilan);
  }
  return bilan;
}

async function passage(pool: Pool, encryptionKey: string | undefined, limite: number, bilan: BilanVerifications): Promise<void> {
  const orgsEcartees = new Set<string>();
  const traites = new Set<string>();
  const cles = new Map<string, CleOrganisation | null>();
  const erreursDeSuite = new Map<string, number>();
  let restant = limite;

  for (let tour = 0; tour < TOURS_MAX && restant > 0; tour += 1) {
    let lignes: LigneContact[];
    try {
      const res = await pool.query<LigneContact>(SQL_CONTACTS_A_VERIFIER, [restant, [...orgsEcartees], [...traites]]);
      lignes = res.rows;
    } catch (err) {
      console.error(`[verif-balayage] sélection impossible (${nomErreur(err)})`);
      bilan.erreurs += 1;
      return;
    }
    if (lignes.length === 0) return;

    for (const ligne of lignes) {
      traites.add(ligne.id);
      const org = ligne.organization_id;
      if (orgsEcartees.has(org)) {
        bilan.sautes += 1;
        continue;
      }

      if (!cles.has(org)) {
        let cle: CleOrganisation | null = null;
        try {
          const creds = await resolveProviderCredentials(pool, org, FOURNISSEUR_REOON, { encryptionKey });
          const apiKey = creds?.api_key;
          if (apiKey) {
            const configure = Number(creds.daily_cap);
            cle = {
              apiKey,
              plafond: Number.isFinite(configure) && configure > 0 ? configure : PLAFOND_REOON_PAR_DEFAUT,
            };
          }
        } catch (err) {
          console.error(`[verif-balayage] clé Reoon illisible (${nomErreur(err)})`);
          bilan.erreurs += 1;
        }
        cles.set(org, cle);
        if (!cle) console.warn(`[verif-balayage] Reoon non configuré pour l'organisation ${org} : adresses non vérifiées`);
      }
      const cle = cles.get(org) ?? null;
      if (!cle) {
        orgsEcartees.add(org);
        bilan.sautes += 1;
        continue;
      }

      try {
        const resultat = await verifyDeliverability(pool, org, ligne.adresse, cle.apiKey, cle.plafond);
        if (resultat.source === 'cap_reached') {
          orgsEcartees.add(org);
          bilan.sautes += 1;
          continue;
        }
        restant -= 1;
        bilan.verifies += 1;

        if (resultat.source === 'error') {
          const n = (erreursDeSuite.get(org) ?? 0) + 1;
          erreursDeSuite.set(org, n);
          if (n >= ERREURS_CONSECUTIVES_MAX) orgsEcartees.add(org);
        } else {
          erreursDeSuite.set(org, 0);
        }

        if (resultat.status === 'unknown') {
          bilan.inconnus += 1;
          continue;
        }
        const maj = await pool.query(SQL_ECRIRE_VERDICT, [resultat.status, resultat.confidence, ligne.id, ligne.adresse]);
        if ((maj.rowCount ?? 0) > 0) {
          bilan.ecrits[resultat.status] = (bilan.ecrits[resultat.status] ?? 0) + 1;
        }
      } catch (err) {
        console.error(`[verif-balayage] contact non traité (${nomErreur(err)})`);
        bilan.erreurs += 1;
        restant -= 1;
      }
    }
  }
}
