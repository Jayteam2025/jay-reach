/**
 * L'inscription gardee a une campagne : UN seul INSERT, ses gardes DANS la requete (pas une lecture avant : entre la
 * lecture et l'ecriture, un contact peut passer `do_not_contact` ou etre exclu). Partagee par l'ajout manuel
 * (`ajouterManuellement`, et le worker qui inscrit apres la lecture d'un post), sur le modele de
 * `jr:sources_csv_inscrire` (`importerCsv`) auquel elle ajoute les suppressions actives.
 *
 * Gardes, toutes dans l'INSERT :
 *  - le contact existe dans l'organisation et n'est pas `do_not_contact` ;
 *  - aucune suppression active (`expires_at is null or > now()`) sur son email, son adresse LinkedIn ou son compte :
 *    memes trois portees que `hasActiveSuppression` du worker, et memes predicats que l'apercu (`ajout-manuel.ts`) ;
 *  - UNE inscription par campagne, quel qu'en soit le statut (`completed`, `stopped`, `replied`, `bounced` comprises) ;
 *  - l'index partiel `enrollments_one_active_uidx` (une inscription vivante par contact) : `on conflict do nothing`.
 *
 * Le plafond quotidien de la campagne ne s'applique pas : un ajout manuel est un acte de l'operateur.
 */
import type { Executeur } from '../executeur.js';

export type MotifRefusInscription =
  | 'ne_plus_contacter'
  | 'exclusion'
  | 'deja_inscrit'
  | 'deja_ailleurs'
  | 'contact_introuvable';

export type ResultatInscription =
  | { inscrit: true; enrollmentId: string }
  | { inscrit: false; motif: MotifRefusInscription };

export interface ParametresInscription {
  organisationId: string;
  campagneId: string;
  contactId: string;
  /** La liste a laquelle l'inscription se rattache (`enrollments.list_id`). */
  listId: string | null;
  signalId?: string | null;
}

/** Predicat « une suppression active couvre ce contact » ; `ct` est l'alias de la ligne `contacts`, `$1` l'organisation. */
export const SQL_SUPPRESSION_ACTIVE_DU_CONTACT = `exists (
  select 1 from suppressions sp
   where sp.organization_id = $1
     and (sp.expires_at is null or sp.expires_at > now())
     and ((sp.scope = 'email' and ct.email is not null and lower(sp.value) = lower(ct.email))
       or (sp.scope = 'linkedin' and ct.linkedin_url is not null
           and app.url_linkedin_normalisee(sp.value) = app.url_linkedin_normalisee(ct.linkedin_url))
       or (sp.scope = 'account' and ct.account_id is not null and sp.value = ct.account_id::text)))`;

export async function inscrireAvecGarde(ex: Executeur, p: ParametresInscription): Promise<ResultatInscription> {
  const res = await ex.query<{ id: string }>(
    `insert into enrollments (organization_id, campaign_id, contact_id, signal_id, list_id, status, current_step, next_action_at, started_at) /* jr:inscription_gardee */
     select $1::uuid, $2::uuid, ct.id, $4::uuid, $5::uuid, 'active', 0, now(), now()
       from contacts ct
      where ct.id = $3::uuid and ct.organization_id = $1::uuid
        and ct.status <> 'do_not_contact'
        and not ${SQL_SUPPRESSION_ACTIVE_DU_CONTACT}
        and not exists (select 1 from enrollments e where e.contact_id = ct.id and e.campaign_id = $2::uuid)
     on conflict (contact_id) where status in ('active', 'paused', 'paused_absence') do nothing
     returning id`,
    [p.organisationId, p.campagneId, p.contactId, p.signalId ?? null, p.listId],
  );
  const id = res.rows[0]?.id;
  if (id) return { inscrit: true, enrollmentId: id };

  // Refuse : on dit pourquoi (lecture de diagnostic, apres coup : elle n'autorise rien).
  const diag = await ex.query<{ dnc: boolean; exclu: boolean; ici: boolean }>(
    `select ct.status = 'do_not_contact' as dnc, ${SQL_SUPPRESSION_ACTIVE_DU_CONTACT} as exclu,
            exists (select 1 from enrollments e where e.contact_id = ct.id and e.campaign_id = $2::uuid) as ici
       from contacts ct /* jr:inscription_gardee_motif */
      where ct.id = $3::uuid and ct.organization_id = $1::uuid`,
    [p.organisationId, p.campagneId, p.contactId],
  );
  const d = diag.rows[0];
  if (!d) return { inscrit: false, motif: 'contact_introuvable' };
  if (d.dnc) return { inscrit: false, motif: 'ne_plus_contacter' };
  if (d.exclu) return { inscrit: false, motif: 'exclusion' };
  if (d.ici) return { inscrit: false, motif: 'deja_inscrit' };
  return { inscrit: false, motif: 'deja_ailleurs' };
}
