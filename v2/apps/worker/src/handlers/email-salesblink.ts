/**
 * Envoi effectif d'un email de séquence, par SalesBlink (lot 3 : « SalesBlink
 * comme simple transport email »). Jay Reach rend le texte (gabarit +
 * variables) et séquence les étapes ; SalesBlink envoie et relève les
 * réponses.
 *
 * Le tick (`sequence.ts`) ne fait que décider l'éligibilité et transmettre des
 * références (`DispatchJob.email`) : tout le reste — rendu, résolution des
 * objets SalesBlink (séquence, liste), choix du mode d'envoi — a lieu ici, au
 * moment d'envoyer, pas au tick.
 *
 * Aucune clé, en-tête `Authorization` ni URL complète ne doit jamais figurer
 * dans un log ou une erreur stockée : `ErreurSalesBlink` ne porte que `code`,
 * `statut`, et un message déjà tronqué à 200 caractères.
 */
import type { Pool } from 'pg';
import {
  etatAccrochePour,
  texteAccrocheEcrite,
  utiliseAccroche,
  envoiRetenuParUnPost,
  renderTemplate,
  deciderModeEnvoi,
  sortDErreur,
  corpsPourSalesBlink,
  objetPourSalesBlink,
  enregistrerMessageSortant,
  ecrireEvenement,
  cloreDepartReel,
  type ModeEnvoi,
} from '@jay-reach/core';
import {
  ErreurSalesBlink,
  creerGabaritNeutre,
  creerListe,
  creerSequenceEtape,
  activerEtPlanifier,
  pousserLeads,
  repondreDansLeFil,
  type LeadSalesBlink,
} from '@jay-reach/providers/outreach';
import { resolveProviderCredentials } from '../credentials.js';
import { lirePlafondFournisseur } from '../producer.js';
import { buildMessageValues, chargerLigneInscription, deciderPorteEmail, resolveTemplate } from './message-values.js';
import {
  chargerContraintesSender,
  mettreEnPauseSurEtape,
  quotaSenderRestant,
  rangDeLEtapeDeLAction,
} from './sequence.js';
import { mentionOrigineDuMessage } from './mention-origine.js';
import type { DispatchJob } from './dispatch.js';

export const SALESBLINK_PROVIDER = 'salesblink';

/**
 * Gèle le corps de l'action et rend sa retouche éventuelle, en une instruction (le moteur et l'app se
 * sérialisent sur le verrou de ligne). `coalesce` : un nouvel essai relit la même retouche, déjà gelée.
 * Prouvée sur Postgres (pg-verify), pas par les tests à pool factice.
 */
export const SQL_GELER_CORPS_EMAIL = `update actions set body_frozen_at = coalesce(body_frozen_at, now()) /* jr:geler_corps_email */
  where id = $1 and organization_id = $2 and status in ('scheduled', 'approved') returning body_override`;

/**
 * Rend l'unité de crédit SalesBlink prise par `app.consume_provider_credit` quand rien n'est parti (#198). Le jour
 * est celui qui a servi à la prise (`$3`), jamais recalculé : passé minuit, un rendu au « nouveau » jour
 * décrémenterait la ligne d'un autre jour. `used >= 1` : le compteur ne passe jamais sous zéro.
 * Prouvée sur Postgres (pg-verify), pas par les tests à pool factice.
 */
export const SQL_RENDRE_CREDIT_EMAIL = `update provider_daily_usage /* jr:rendre_credit_email */ set used = used - 1, updated_at = now()
  where organization_id = $1 and provider_id = $2 and usage_date = $3::date and used >= 1`;

/**
 * Blocage « variable manquante dans le corps » d'avant crédit, CONDITIONNEL en une instruction : une retouche
 * enregistrée entre la lecture de `body_override` et ce blocage (`body_override is null` faux) l'empêche, 0 ligne.
 */
export const SQL_BLOQUER_CORPS_SANS_RETOUCHE = `update actions set status = 'blocked', block_reason = 'missing_variable', /* jr:bloquer_corps_sans_retouche */
         payload = coalesce(payload, '{}'::jsonb) || $3::jsonb
   where id = $1 and organization_id = $2 and body_override is null and body_frozen_at is null
     and status in ('scheduled', 'approved') returning id`;

/** Même blocage pour une action déjà gelée sans retouche : aucune retouche ne peut plus arriver, la condition de gel tombe. */
export const SQL_BLOQUER_CORPS_GELE_SANS_RETOUCHE = `update actions set status = 'blocked', block_reason = 'missing_variable', /* jr:bloquer_corps_gele_sans_retouche */
         payload = coalesce(payload, '{}'::jsonb) || $3::jsonb
   where id = $1 and organization_id = $2 and body_override is null and status in ('scheduled', 'approved') returning id`;

/**
 * Borne supérieure d'un `int` Postgres (`daily_cap`). Sert de plafond « sans
 * limite » : `app.consume_provider_credit` refuse tout crédit quand le
 * plafond est nul ou négatif, donc un plafond réellement illimité doit rester
 * un entier positif — celui-ci n'est jamais atteint en pratique.
 */
const PLAFOND_SALESBLINK_ILLIMITE = 2_147_483_647;

const NOM_GABARIT_NEUTRE = 'Jay Reach · gabarit neutre';

/** Client SalesBlink minimal requis par cet envoi — injectable pour les tests. */
export interface ClientSalesBlink {
  readonly creerGabaritNeutre: typeof creerGabaritNeutre;
  readonly creerListe: typeof creerListe;
  readonly creerSequenceEtape: typeof creerSequenceEtape;
  readonly activerEtPlanifier: typeof activerEtPlanifier;
  readonly pousserLeads: typeof pousserLeads;
  readonly repondreDansLeFil: typeof repondreDansLeFil;
}

const clientSalesBlinkReel: ClientSalesBlink = {
  creerGabaritNeutre,
  creerListe,
  creerSequenceEtape,
  activerEtPlanifier,
  pousserLeads,
  repondreDansLeFil,
};

interface SenderRow {
  readonly id: string;
  readonly identity: string;
  readonly provider_ref: string | null;
  readonly provider_state: {
    readonly sending_enabled?: boolean;
    readonly receiving_enabled?: boolean;
    readonly connected?: boolean;
    readonly health_score?: number;
  } | null;
  readonly timezone: string | null;
  readonly business_hours: unknown;
}

/** Nom des jours au sens de l'API SalesBlink, dans l'ordre ISO (1 = lundi). */
const JOURS_SALESBLINK = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;

interface BusinessHoursBrutes {
  readonly startHour?: unknown;
  readonly endHour?: unknown;
  readonly days?: unknown;
}

function deuxChiffres(n: number): string {
  return String(n).padStart(2, '0');
}

/** Une heure de la journée, bornée à la plage 0-23 ; `null` si la valeur brute n'est pas un nombre. */
function heureBornee(valeur: unknown): number | null {
  if (typeof valeur !== 'number' || !Number.isFinite(valeur)) return null;
  return Math.min(23, Math.max(0, Math.trunc(valeur)));
}

/**
 * Traduit les heures ouvrées d'un expéditeur (`senders.business_hours`,
 * `{ startHour, endHour, days }` ISO 1-7) vers `emailSendingHours` de
 * SalesBlink : sept entrées nommées `Monday`…`Sunday`, `fromTime`/`toTime` en
 * `HH:00`. Valeur nulle ou invalide → défaut lundi-vendredi 9h-18h ; `startHour`
 * et `endHour` sont bornés à 0-23, et une fenêtre qui ne progresse pas
 * (`endHour` ne dépassant pas `startHour`, minor de la revue finale du 11/09 —
 * une valeur 25 produisait `"25:00"`) retombe elle aussi sur le défaut.
 */
export function heuresEnvoiSalesBlink(
  businessHours: unknown,
): { name: string; enabled: boolean; fromTime: string; toTime: string }[] {
  const brut = (businessHours ?? null) as BusinessHoursBrutes | null;
  let startHour = heureBornee(brut?.startHour) ?? 9;
  let endHour = heureBornee(brut?.endHour) ?? 18;
  if (endHour <= startHour) {
    startHour = 9;
    endHour = 18;
  }
  const days =
    Array.isArray(brut?.days) && brut.days.length > 0
      ? (brut.days as unknown[]).map((d) => Number(d))
      : [1, 2, 3, 4, 5];
  const fromTime = `${deuxChiffres(startHour)}:00`;
  const toTime = `${deuxChiffres(endHour)}:00`;
  return JOURS_SALESBLINK.map((name, index) => ({
    name,
    enabled: days.includes(index + 1),
    fromTime,
    toTime,
  }));
}

/**
 * Bloque une action : elle ne repart jamais toute seule (contrairement à un
 * envoi laissé `pending`), il faut corriger la cause. Même forme que le
 * blocage du tick (`sequence.ts`), pour que l'écran des actions bloquées
 * traite les deux uniformément.
 */
async function bloquerAction(
  pool: Pool,
  actionId: string,
  blockReason: string,
  extraPayload: Record<string, unknown> = {},
): Promise<void> {
  await pool.query(
    `update actions set status = 'blocked', block_reason = $2,
            payload = coalesce(payload, '{}'::jsonb) || $3::jsonb
      where id = $1 and status in ('scheduled', 'approved')`,
    [actionId, blockReason, JSON.stringify(extraPayload)],
  );
}

/**
 * Gabarit neutre de l'organisation : un seul, réutilisé par toutes les
 * étapes. Relu depuis `email_transport_bindings.template_id` plutôt que
 * mémorisé dans `credentials.config` (minor, revue finale du 11/09) : ce
 * champ y était effacé à chaque enregistrement de l'écran Fournisseurs, qui
 * ne renvoie que les champs du catalogue et remplace `config` en entier — un
 * gabarit orphelin de plus chez SalesBlink après chaque sauvegarde suivie
 * d'un envoi. Deux créations concurrentes pour deux étapes différentes,
 * avant qu'aucune liaison n'existe encore, peuvent chacune créer un gabarit :
 * accepté (comme pour la séquence et la liste), sans effet fonctionnel.
 */
async function gabaritNeutreDeLOrganisation(
  pool: Pool,
  organizationId: string,
  cle: string,
  client: ClientSalesBlink,
): Promise<string> {
  const existant = await pool.query<{ template_id: string }>(
    `select template_id from email_transport_bindings
      where organization_id = $1 and template_id is not null
      limit 1`,
    [organizationId],
  );
  const gabarit = existant.rows[0]?.template_id;
  if (gabarit) return gabarit;

  return client.creerGabaritNeutre(NOM_GABARIT_NEUTRE, '', cle);
}

interface ObjetsEtape {
  readonly sequenceId: string;
  readonly listId: string;
}

interface SenderPourSalesBlink {
  readonly id: string;
  readonly identity: string;
  readonly providerRef: string;
  readonly timezone: string | null;
  readonly businessHours: unknown;
}

/**
 * Séquence et liste SalesBlink d'une étape email d'une campagne, PAR
 * EXPÉDITEUR — créées au premier envoi de cette étape pour cet expéditeur,
 * réutilisées ensuite (`email_transport_bindings`, clé étendue à `sender_id`
 * depuis I2, revue finale du 11/09) : sans cette clé, deux expéditeurs email
 * liés à la même étape partageraient la même séquence, donc la même boîte
 * d'envoi chez SalesBlink pour le second.
 *
 * L'insertion `on conflict … do nothing` puis relecture rend la création sûre
 * entre deux envois concurrents pour la même étape ET le même expéditeur
 * (deux contacts différents du même pas de séquence) : les deux peuvent créer
 * une séquence/liste chez SalesBlink, mais une seule ligne survit en base et
 * les deux convergent sur ses identifiants.
 */
export async function assurerObjetsEtape(
  pool: Pool,
  organizationId: string,
  campaignId: string,
  stepId: string,
  sender: SenderPourSalesBlink,
  cle: string,
  client: ClientSalesBlink = clientSalesBlinkReel,
): Promise<ObjetsEtape> {
  const existant = await pool.query<{ sequence_id: string; list_id: string }>(
    `select sequence_id, list_id from email_transport_bindings
      where organization_id = $1 and campaign_id = $2 and step_id = $3 and sender_id = $4`,
    [organizationId, campaignId, stepId, sender.id],
  );
  const ligne = existant.rows[0];
  if (ligne) {
    return { sequenceId: ligne.sequence_id, listId: ligne.list_id };
  }

  const templateId = await gabaritNeutreDeLOrganisation(pool, organizationId, cle, client);

  const campagne = await pool.query<{ name: string }>(`select name from campaigns where id = $1`, [campaignId]);
  const etape = await pool.query<{ position: number }>(`select position from sequence_steps where id = $1`, [
    stepId,
  ]);
  const numeroEtape = (etape.rows[0]?.position ?? 0) + 1;
  // Le nom porte l'identité de l'expéditeur (I2) : une séquence par étape ET
  // par boîte d'envoi, jamais partagée entre deux expéditeurs de la même
  // étape.
  const nom = `Jay Reach · ${campagne.rows[0]?.name ?? campaignId} · étape ${numeroEtape} · ${sender.identity}`;

  const listId = await client.creerListe(nom, cle);
  const sequenceId = await client.creerSequenceEtape(
    {
      nom,
      idBoite: sender.providerRef,
      idListe: listId,
      idGabarit: templateId,
      fuseau: sender.timezone ?? 'Europe/Paris',
      heures: heuresEnvoiSalesBlink(sender.businessHours),
    },
    cle,
  );
  await client.activerEtPlanifier(sequenceId, cle);

  const insere = await pool.query<{ sequence_id: string; list_id: string }>(
    `insert into email_transport_bindings (organization_id, campaign_id, step_id, sender_id, sequence_id, list_id, template_id)
       values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (organization_id, campaign_id, step_id, sender_id) do nothing
     returning sequence_id, list_id`,
    [organizationId, campaignId, stepId, sender.id, sequenceId, listId, templateId],
  );
  if (insere.rows[0]) {
    return { sequenceId: insere.rows[0].sequence_id, listId: insere.rows[0].list_id };
  }
  // Course perdue : un autre envoi a inséré la ligne entre-temps. On se range
  // derrière lui plutôt que de garder nos propres identifiants.
  const relu = await pool.query<{ sequence_id: string; list_id: string }>(
    `select sequence_id, list_id from email_transport_bindings
      where organization_id = $1 and campaign_id = $2 and step_id = $3 and sender_id = $4`,
    [organizationId, campaignId, stepId, sender.id],
  );
  const gagnant = relu.rows[0];
  if (!gagnant) {
    throw new Error(`email_transport_bindings introuvable après course pour l'étape ${stepId} et l'expéditeur ${sender.id}`);
  }
  return { sequenceId: gagnant.sequence_id, listId: gagnant.list_id };
}

interface EnvoiAnterieur {
  readonly message_id: string | null;
  readonly subject: string | null;
}

/** Message d'erreur générique stocké en base : jamais le corps brut de SalesBlink. */
function messageErreurGenerique(err: ErreurSalesBlink): string {
  const statut = err.statut !== null ? ` ${err.statut}` : '';
  return `Envoi SalesBlink en échec (${err.code}${statut}) : ${err.message}`;
}

/** Libellé du mode d'envoi, pour le journal d'activité (tâche 6). */
export function libelleModeEnvoi(mode: ModeEnvoi['mode']): string {
  if (mode === 'relance') return 'réponse dans le fil';
  if (mode === 'relance_repli') return 'relance en nouveau fil';
  return 'premier email';
}

/**
 * Envoie l'email d'une action de séquence par SalesBlink. `client` est
 * injectable pour les tests (Pool factice + client factice) ; en production,
 * c'est le client HTTP réel de `@jay-reach/providers/outreach`.
 */
export async function envoyerEmailSalesBlink(
  ctx: { readonly pool: Pool; readonly encryptionKey?: string | undefined },
  job: DispatchJob,
  client: ClientSalesBlink = clientSalesBlinkReel,
): Promise<void> {
  const { pool, encryptionKey } = ctx;
  const email = job.email;
  const actionId = job.actionId;
  if (!email || !actionId) {
    throw new Error('dispatch email SalesBlink : payload email/actionId manquant');
  }

  // 0. État de l'action : un rejeu (relève des actions en attente,
  // `rejouerActionsEmailEnAttente`) ou un job concurrent a pu la faire
  // avancer entre l'enfilement et l'exécution. Seule une action encore
  // `scheduled` doit être traitée — toute autre valeur (dispatched, delivered,
  // blocked, failed, cancelled, skipped) signifie qu'un autre passage s'en est
  // déjà occupé.
  const etatActuel = await pool.query<{ status: string }>(`select status from actions where id = $1`, [actionId]);
  const statut = etatActuel.rows[0]?.status;
  // `approved` AUTANT que `scheduled` : une action validée par un humain doit partir. Sans elle,
  // la file d'attente n'a pas de sortie côté email — et ce lot la remplit pour la première fois,
  // puisqu'une action relâchée restitue `pending_approval` quand l'accord était exigé.
  // `pending_approval` reste refusée : elle attend encore cet accord.
  if (statut !== 'scheduled' && statut !== 'approved') {
    console.log(`[email-salesblink] action ${actionId} déjà ${statut ?? 'introuvable'} — ignorée`);
    return;
  }

  // 0.5 Défense en profondeur (C1, revue finale du 11/09) : le balayage de
  // rejeu (`rejouerActionsEmailEnAttente`) filtre déjà sur l'inscription
  // active/completed et l'absence de suppression, mais ce gestionnaire ne
  // doit pas dépendre uniquement de ce filtre SQL — un envoi peut aussi
  // arriver ici par un autre chemin, présent ou futur. Sans cette seconde
  // vérification, un prospect qui répond ou se désinscrit pendant qu'un envoi
  // est déjà en file recevrait quand même l'email.
  //
  // `completed` signifie que le tick a fini de planifier la séquence, pas
  // qu'il ne faut plus contacter le prospect : la dernière étape passe
  // l'inscription à `completed` avant même que ce gestionnaire ne s'exécute
  // (hotfix du 11/09 — sans quoi le dernier email d'une séquence n'était
  // jamais envoyé). `paused`/`paused_absence` sont transitoires : on laisse
  // l'action `scheduled` intacte, le balayage de rejeu la reprendra une fois
  // l'inscription active de nouveau. Seuls `stopped`, `replied`, `bounced` ou
  // une inscription introuvable marquent l'action `skipped`.
  const inscriptionRes = await pool.query<{ status: string; email: string | null; campaign_status: string }>(
    `select en.status, c.email, camp.status as campaign_status from enrollments en
       join contacts c on c.id = en.contact_id
       join campaigns camp on camp.id = en.campaign_id
      where en.id = $1`,
    [email.enrollmentId],
  );
  const inscription = inscriptionRes.rows[0];
  if (inscription?.status === 'paused' || inscription?.status === 'paused_absence') {
    console.log(`[email-salesblink] action ${actionId} en attente : inscription en pause`);
    return;
  }
  if (!inscription || (inscription.status !== 'active' && inscription.status !== 'completed')) {
    await pool.query(`update actions set status = 'skipped', error = $2 where id = $1 and status in ('scheduled', 'approved')`, [
      actionId,
      'enrollment_inactive',
    ]);
    console.warn(`[email-salesblink] action ${actionId} ignorée : inscription non active`);
    return;
  }
  // F14 : même traitement que `paused`/`paused_absence` ci-dessus — une
  // campagne mise en pause ou jamais lancée après la création de cette action
  // ne doit rien envoyer, mais l'action reste `scheduled` intacte (transitoire) :
  // `rejouerActionsEmailEnAttente` (désormais filtré sur `camp.status = 'active'`)
  // la reprendra une fois la campagne relancée.
  if (inscription.campaign_status !== 'active') {
    console.log(`[email-salesblink] action ${actionId} en attente : campagne ${inscription.campaign_status}`);
    return;
  }
  if (inscription.email) {
    const suppressionRes = await pool.query<{ n: number }>(
      `select count(*)::int as n from suppressions
        where organization_id = $1 and scope = 'email' and value = $2
          and (expires_at is null or expires_at > now())`,
      [job.organizationId, inscription.email],
    );
    if ((suppressionRes.rows[0]?.n ?? 0) > 0) {
      await pool.query(`update actions set status = 'skipped', error = $2 where id = $1 and status in ('scheduled', 'approved')`, [actionId, 'suppressed']);
      console.warn(`[email-salesblink] action ${actionId} ignorée : adresse supprimée`);
      return;
    }
  }

  // 1. Clé.
  const credentials = await resolveProviderCredentials(pool, job.organizationId, SALESBLINK_PROVIDER, {
    encryptionKey,
  });
  const cle = credentials?.api_key;
  if (!cle) {
    console.warn(`[email-salesblink] SalesBlink non configuré pour l’org ${job.organizationId} — job ignoré`);
    return;
  }

  // 2. Expéditeur.
  if (!email.senderId) {
    await bloquerAction(pool, actionId, 'sender_unbound');
    console.warn(`[email-salesblink] action ${actionId} bloquée : aucun expéditeur lié`);
    return;
  }
  const senderRes = await pool.query<SenderRow>(
    `select id, identity, provider_ref, provider_state, timezone, business_hours from senders where id = $1`,
    [email.senderId],
  );
  const sender = senderRes.rows[0];
  if (!sender || !sender.provider_ref) {
    await bloquerAction(pool, actionId, 'sender_unbound');
    console.warn(`[email-salesblink] action ${actionId} bloquée : expéditeur non lié à SalesBlink`);
    return;
  }
  if (sender.provider_state?.sending_enabled === false) {
    // Transitoire, pas un blocage : la relève des boîtes reconnecte
    // l'expéditeur et le prochain tick rejouera cette action.
    console.warn(`[email-salesblink] action ${actionId} en attente : envoi désactivé chez ${sender.identity}`);
    return;
  }

  // 3. Rendu.
  const ligne = await chargerLigneInscription(pool, email.enrollmentId);
  if (!ligne || !ligne.email) {
    console.warn(`[email-salesblink] action ${actionId} : inscription ${email.enrollmentId} sans adresse`);
    return;
  }

  // 3.5 Défense en profondeur, revérification de la délivrabilité (T29,
  // corrigé B2 — revue finale du 14/09) : le tick (`sequence.ts`) vérifie le
  // gate au moment de décider l'envoi, mais une action `blocked`/`failed`
  // remise `scheduled` par une reprise manuelle d'inscription
  // (`reprendreInscription`, packages/core) arrive ici SANS repasser par le
  // tick — sans cette seconde vérification, elle partirait vers une adresse
  // toujours invalide. MÊME porte que le tick (`deciderPorteEmail`,
  // `message-values.ts`), jamais une règle simplifiée : une règle qui ne
  // regarderait que `email_status = 'valid'` bloquerait des envois `risky`
  // que le tick vient pourtant d'autoriser (motif de domaine fort).
  const decisionGate = await deciderPorteEmail(pool, {
    organizationId: ligne.organization_id,
    email: ligne.email,
    emailStatus: ligne.email_status,
    firstName: ligne.first_name,
    lastName: ligne.last_name,
  });
  if (!decisionGate.allow) {
    const motif = `email_gate:${decisionGate.reason}`;
    await bloquerAction(pool, actionId, motif);
    // Rang relu SOUS le verrou de séquence (#219) : une étape supprimée entre-temps ne laisse aucune pause.
    await mettreEnPauseSurEtape(pool, {
      organisationId: job.organizationId,
      campagneId: email.campaignId,
      inscriptionId: email.enrollmentId,
      etapeId: email.stepId,
      motif,
    });
    console.warn(`[email-salesblink] action ${actionId} bloquée : email non délivrable (${decisionGate.reason})`);
    return;
  }

  if (!email.templateParentId) {
    await bloquerAction(pool, actionId, 'missing_template');
    console.warn(`[email-salesblink] action ${actionId} bloquée : aucun gabarit assigné à l’étape`);
    return;
  }
  const resolved = await resolveTemplate(pool, email.templateParentId, email.locale);
  if (resolved.missingLocale) {
    await bloquerAction(pool, actionId, 'missing_locale');
    console.warn(`[email-salesblink] action ${actionId} bloquée : langue manquante`);
    return;
  }
  if (resolved.body === null) {
    await bloquerAction(pool, actionId, 'missing_template');
    console.warn(`[email-salesblink] action ${actionId} bloquée : gabarit introuvable`);
    return;
  }
  const gabaritObjet = resolved.subject ?? resolved.name ?? '';
  // Accroche IA : lue ICI, une seule fois, à l'instant du rendu (le texte écrit depuis le chargement de la ligne est
  // injecté AVANT de compter les manquantes : une valeur périmée ferait un `missing_variable`, cul-de-sac). En attente,
  // elle n'est pas « manquante » (elle arrive) mais retient l'action. Corps et objet sont jugés séparément pour
  // qu'une retouche du corps ne retienne pas l'action à cause d'un objet qui n'utilise pas l'accroche.
  const corpsUtilise = utiliseAccroche(resolved.body);
  const objetUtilise = utiliseAccroche(gabaritObjet);
  const etatAccroche = corpsUtilise || objetUtilise ? await etatAccrochePour(pool, job.organizationId, email.enrollmentId) : null;
  const accrocheEnAttente = etatAccroche?.statut === 'pending';
  const accrocheCorps = accrocheEnAttente && corpsUtilise;
  const accrocheObjet = accrocheEnAttente && objetUtilise;
  const valeurs = buildMessageValues(ligne);
  if (etatAccroche) valeurs['accroche_ia'] = texteAccrocheEcrite(etatAccroche) ?? undefined;
  const sansAccroche = (manquantes: string[], enAttente: boolean): string[] =>
    enAttente ? manquantes.filter((v) => v !== 'accroche_ia') : manquantes;
  const renduCorps = renderTemplate(resolved.body, valeurs);
  const renduObjet = renderTemplate(gabaritObjet, valeurs);
  const missingCorps = sansAccroche(renduCorps.missing, accrocheCorps);
  const missingObjet = sansAccroche(renduObjet.missing, accrocheObjet);
  const manquantes = [...new Set([...missingCorps, ...missingObjet])];
  if (missingObjet.length > 0) {
    // Même motif que pour LinkedIn et le courrier (`sequence.ts`) : jamais un
    // `{{champ}}` littéral envoyé (CLAUDE.md #2). L'objet n'est jamais retouchable : il bloque toujours.
    // `objetManquant` exclut l'action de la retouche (elle ne change que le corps, le départ rebloquerait en boucle).
    await bloquerAction(pool, actionId, 'missing_variable', { missingVariables: manquantes, objetManquant: true });
    console.warn(`[email-salesblink] action ${actionId} bloquée : variable(s) manquante(s)`);
    return;
  }
  // Variable manquante dans le CORPS : elle ne bloque que si aucune retouche ne remplace le corps (note de
  // concurrence du 02/12). Lecture simple de la retouche, puis blocage CONDITIONNEL (`body_override is null`) :
  // une retouche enregistrée entre les deux n'est jamais suivie d'un blocage pour une variable qu'elle corrige.
  if (missingCorps.length > 0) {
    const lue = await pool.query<{ body_override: string | null }>(
      `select body_override from actions where id = $1 and organization_id = $2`,
      [actionId, job.organizationId],
    );
    if ((lue.rows[0]?.body_override ?? null) === null) {
      const bloquee = await pool.query(SQL_BLOQUER_CORPS_SANS_RETOUCHE, [
        actionId,
        job.organizationId,
        JSON.stringify({ missingVariables: manquantes, objetManquant: false }),
      ]);
      if (bloquee.rows.length > 0) {
        console.warn(`[email-salesblink] action ${actionId} bloquée : variable(s) manquante(s)`);
        return;
      }
      // 0 ligne : une retouche est arrivée, ou l'action a changé d'état, entre la lecture et le blocage. On RELIT
      // avant de dépenser un crédit : statut hors envoyable ou retouche toujours nulle = rien ne part, sans crédit ;
      // sinon (retouche arrivée) on continue vers le crédit et le gel, qui jugent sur ce que le gel rend.
      const relue = await pool.query<{ status: string; body_override: string | null }>(
        `select status::text as status, body_override from actions where id = $1 and organization_id = $2`,
        [actionId, job.organizationId],
      );
      const etat = relue.rows[0];
      if (!etat || (etat.status !== 'scheduled' && etat.status !== 'approved')) {
        console.warn(`[email-salesblink] action ${actionId} laissée telle quelle : plus envoyable avant le crédit`);
        return;
      }
      if (etat.body_override === null) {
        // Statut envoyable, aucune retouche, et pourtant le blocage conditionnel a rendu 0 ligne : l'action est déjà
        // gelée (nouvel essai après un gel, gabarit modifié entre-temps). Plus aucune retouche ne peut arriver sur une
        // action gelée : on bloque sans la condition de gel, sinon elle resterait programmée sans jamais partir.
        // La reprise dégèle (reprendreInscription / rejeu du worker).
        await pool.query(SQL_BLOQUER_CORPS_GELE_SANS_RETOUCHE, [
          actionId,
          job.organizationId,
          JSON.stringify({ missingVariables: manquantes, objetManquant: false }),
        ]);
        console.warn(`[email-salesblink] action ${actionId} bloquée : variable(s) manquante(s), corps déjà gelé sans retouche`);
        return;
      }
    }
  }
  // La garde d'accroche, rejouée ICI et pas seulement au tick : l'email est le seul canal dont
  // le corps et l'objet sont rendus au moment de l'envoi, à partir du gabarit COURANT. Une
  // accroche ajoutée à une campagne qui tourne déjà se retrouve donc dans des actions créées
  // avant elle — et ce qui part nomme alors un post que personne n'a relu. Rien ne « manque »
  // ici : l'adresse d'un post existe dès la création de sa fiche, d'où un motif à part.
  if (await envoiRetenuParUnPost(pool, job.organizationId, ligne.campaign_id, ligne.signal_id)) {
    await bloquerAction(pool, actionId, 'post_a_relire');
    console.warn(`[email-salesblink] action ${actionId} bloquée : le message nomme un post qui n’est pas relu`);
    return;
  }
  // Accroche pas encore écrite : l'action attend (et non `missing_variable`, cul-de-sac). Après le post
  // à relire, comme le tick. L'objet retient toujours ; le corps seulement sans retouche qui le remplace.
  if (accrocheObjet || accrocheCorps) {
    const lue = await pool.query<{ body_override: string | null }>(
      `select body_override from actions where id = $1 and organization_id = $2`,
      [actionId, job.organizationId],
    );
    if (accrocheObjet || (lue.rows[0]?.body_override ?? null) === null) {
      await bloquerAction(pool, actionId, 'accroche_en_attente');
      console.warn(`[email-salesblink] action ${actionId} bloquée : l'accroche n'est pas encore écrite`);
      return;
    }
  }
  // Une personne collectée sur LinkedIn apprend d'où vient la donnée dès le premier
  // message, dans sa langue. Le texte entre dans le corps rendu : il part, et se
  // retrouve dans le fil, exactement comme le destinataire le lit.
  const mention = await mentionOrigineDuMessage(pool, {
    organizationId: job.organizationId,
    enrollmentId: email.enrollmentId,
    locale: email.locale ?? ligne.locale,
  });
  const objet = objetPourSalesBlink(renduObjet.text);

  // 4. Mode d'envoi.
  const precedentes = await pool.query<EnvoiAnterieur>(
    `select payload ->> 'message_id' as message_id, payload ->> 'subject' as subject
       from actions
      where enrollment_id = $1 and channel = 'email' and status in ('dispatched', 'delivered')
      order by created_at asc`,
    [email.enrollmentId],
  );
  const envoisAnterieurs = precedentes.rows.map((r) => ({ messageId: r.message_id, objet: r.subject ?? '' }));

  const actionActuelle = await pool.query<{ mode_force: string | null }>(
    `select payload ->> 'mode_force' as mode_force from actions where id = $1`,
    [actionId],
  );
  const modeForce = actionActuelle.rows[0]?.mode_force ?? null;

  let mode: ModeEnvoi;
  if (modeForce === 'relance_repli') {
    // Posé par la relève des réponses quand une relance en file d'attente a
    // trop vieilli (délai max dépassé) : on force le repli plutôt que de
    // laisser `deciderModeEnvoi` retenter le fil d'origine.
    const premierEnvoi = envoisAnterieurs[0];
    mode = { mode: 'relance_repli', objet: `Re: ${premierEnvoi?.objet ?? objet}` };
  } else {
    mode = deciderModeEnvoi({ envoisAnterieurs });
  }

  // 4.5 Quota de l'expéditeur (I5, revue finale du 11/09) — même contrainte
  // que celle vérifiée au tick (`sequence.ts`), revérifiée ici : tant que les
  // actions partaient dans la minute, le contrôle du tick suffisait, mais le
  // balayage de rejeu peut désormais pousser d'un coup un arriéré accumulé
  // pendant une coupure d'expéditeur, hors du rythme du tick. Épuisé →
  // l'action reste en attente, comme la coupure d'envoi ci-dessus, pas un
  // blocage. `campaigns.daily_cap` gouverne les ENTRÉES en séquence
  // (`enrollContact`), pas les envois : il ne se revérifie pas ici (fix
  // round 2, 11/09 — retiré d'ici où il avait été ajouté par erreur).
  const contraintesSender = await chargerContraintesSender(pool, sender.id, job.organizationId);
  if (contraintesSender && quotaSenderRestant(contraintesSender) <= 0) {
    console.warn(`[email-salesblink] action ${actionId} en attente : quota expéditeur épuisé (${sender.identity})`);
    return;
  }

  // 5. Plafond fournisseur — consommé ici, juste avant l'envoi réel : une
  // étape mal rendue (gabarit manquant, langue manquante, variable non
  // résolue) est bloquée plus haut et ne doit jamais coûter une unité du
  // quota quotidien pour un envoi qui n'aura jamais lieu.
  const plafond = await lirePlafondFournisseur(pool, job.organizationId, SALESBLINK_PROVIDER, PLAFOND_SALESBLINK_ILLIMITE);
  // Le jour est calculé UNE fois et passé à la prise ET au rendu (#198) : `current_date` est stable dans
  // l'instruction, donc `jour` est exactement la ligne de `provider_daily_usage` qui vient d'être incrémentée.
  const credit = await pool.query<{ ok: boolean; jour: string }>(
    `select to_char(current_date, 'YYYY-MM-DD') as jour,
            app.consume_provider_credit($1, $2, $3, $4, to_char(current_date, 'YYYY-MM-DD')::date) as ok`,
    [job.organizationId, SALESBLINK_PROVIDER, plafond, 1],
  );
  if (credit.rows[0]?.ok !== true) {
    console.warn(`[email-salesblink] action ${actionId} en attente : plafond SalesBlink atteint (${plafond}/jour)`);
    return;
  }
  const jourCredit = credit.rows[0]?.jour ?? null;
  // Rend l'unité (#198). Échec journalisé et avalé : rien n'est parti, un compteur ne vaut pas un nouvel essai
  // pg-boss. Chaque sortie l'appelle au plus une fois.
  const rendreCredit = async (): Promise<void> => {
    if (jourCredit === null) return;
    try {
      await pool.query(SQL_RENDRE_CREDIT_EMAIL, [job.organizationId, SALESBLINK_PROVIDER, jourCredit]);
    } catch (err) {
      console.error(`[email-salesblink] action ${actionId} : unité de crédit non rendue (#198)`, err);
    }
  };
  // Vrai dès que l'appel réseau qui peut livrer l'email (`pousserLeads` / `repondreDansLeFil`) est lancé : à partir
  // de là SalesBlink a peut-être reçu, l'unité est gardée (sauf refus net `limite` / `client`).
  let envoiLance = false;

  try {
    // 5 bis. Gel du texte (note de concurrence du 02/12) : juste avant l'appel réseau, en UNE instruction qui pose
    // `body_frozen_at` et lit la retouche. Une retouche de l'app arrivée avant est lue ici ; arrivée après, elle
    // est refusée (« trop tard »). 0 ligne : l'action a changé d'état (écartée, rejetée...), rien ne part ; elle
    // n'est pas touchée, c'est l'option la plus prudente. Le crédit déjà pris est rendu (#198) : rien ne part. La composition du corps vient APRÈS le gel, avec ce que le gel a rendu.
    const gel = await pool.query<{ body_override: string | null }>(SQL_GELER_CORPS_EMAIL, [actionId, job.organizationId]);
    if (gel.rows.length === 0) {
      await rendreCredit();
      console.warn(`[email-salesblink] action ${actionId} laissée telle quelle : plus envoyable au moment du gel du corps`);
      return;
    }
    const retoucheGelee = gel.rows[0]?.body_override ?? null;
    if (retoucheGelee === null && accrocheCorps) {
      // La retouche qui remplaçait le corps a été retirée entre-temps et l'accroche n'est toujours pas écrite.
      await pool.query(
        `update actions set status = 'blocked', block_reason = 'accroche_en_attente'
          where id = $1 and organization_id = $2 and status in ('scheduled', 'approved')`,
        [actionId, job.organizationId],
      );
      await rendreCredit();
      console.warn(`[email-salesblink] action ${actionId} bloquée : accroche en attente après gel (retouche retirée)`);
      return;
    }
    if (retoucheGelee === null && missingCorps.length > 0) {
      // La retouche qui corrigeait la variable manquante a été retirée entre-temps (« Revenir au texte du modèle ») :
      // le corps du modèle ne part jamais avec un trou. Crédit rendu (#198) ; aucun appel SalesBlink.
      await pool.query(
        `update actions set status = 'blocked', block_reason = 'missing_variable',
                payload = coalesce(payload, '{}'::jsonb) || $3::jsonb
          where id = $1 and organization_id = $2 and status in ('scheduled', 'approved')`,
        [actionId, job.organizationId, JSON.stringify({ missingVariables: manquantes, objetManquant: false })],
      );
      await rendreCredit();
      console.warn(`[email-salesblink] action ${actionId} bloquée : variable(s) manquante(s) après gel (retouche retirée)`);
      return;
    }
    const texteBase = retoucheGelee ?? renduCorps.text;
    const texteRendu = mention ? `${texteBase}\n\n${mention}` : texteBase;
    const corps = corpsPourSalesBlink(texteRendu);

    let payloadSucces: Record<string, unknown>;
    if (mode.mode === 'relance') {
      envoiLance = true;
      const { idTache } = await client.repondreDansLeFil(mode.messageId, corps, cle);
      payloadSucces = {
        subject: objet,
        body: corps,
        mode: 'relance',
        reply_task_id: idTache,
        email: ligne.email.toLowerCase(),
      };
    } else {
      const objetEnvoye = mode.mode === 'relance_repli' ? mode.objet : objet;
      const objets = await assurerObjetsEtape(
        pool,
        job.organizationId,
        email.campaignId,
        email.stepId,
        {
          id: sender.id,
          identity: sender.identity,
          providerRef: sender.provider_ref,
          timezone: sender.timezone,
          businessHours: sender.business_hours,
        },
        cle,
        client,
      );
      const lead: LeadSalesBlink = {
        email: ligne.email,
        jr_subject: objetEnvoye,
        jr_body: corps,
        jr_action_id: actionId,
        ...(ligne.first_name ? { first_name: ligne.first_name } : {}),
        ...(ligne.last_name ? { last_name: ligne.last_name } : {}),
        ...(ligne.company_name ? { company_name: ligne.company_name } : {}),
      };
      envoiLance = true;
      await client.pousserLeads(objets.listId, [lead], cle);
      payloadSucces = {
        subject: objetEnvoye,
        body: corps,
        mode: mode.mode,
        sequence_id: objets.sequenceId,
        list_id: objets.listId,
        email: ligne.email.toLowerCase(),
        message_id: null,
      };
    }

    // 7. Succès.
    await pool.query('select app.mark_action_dispatched($1)', [actionId]);
    // Échéance de l'étape suivante posée au DÉPART RÉEL (issue #111), pas à la
    // création de cette action : voir `poserEcheanceApresDepart` (@jay-reach/core).
    // `cloreDepartReel` et non `poserEcheanceApresDepart` : après une pause, `current_step` a été
    // ramené sur l'étape en échec et l'action rejouée est celle de l'étape COURANTE — il faut
    // alors avancer l'inscription en plus de poser l'échéance, sinon elle boucle (issue #160).
    await cloreDepartReel(
      pool,
      {
        enrollmentId: email.enrollmentId,
        campaignId: ligne.campaign_id,
        currentStep: ligne.current_step,
        rangEtapePartie: await rangDeLEtapeDeLAction(pool, actionId),
      },
      new Date(),
    );
    await pool.query(
      `update actions set provider_ref = $2,
              payload = (coalesce(payload, '{}'::jsonb) - 'mode_force') || $3::jsonb
        where id = $1`,
      [actionId, sender.provider_ref, JSON.stringify(payloadSucces)],
    );
    // Fil de discussion (I4, revue finale du 11/09) : le message sortant se
    // pose au moment de l'envoi, avec le corps rendu en texte brut (jamais le
    // HTML transmis à SalesBlink) — sans lui, une réponse relevée plus tard
    // arrive dans un fil qui ne montre que sa moitié. `provider_message_id`
    // reste nul ici ; la relève le pose quand SalesBlink le donne.
    await enregistrerMessageSortant(pool, {
      organizationId: job.organizationId,
      contactId: email.contactId,
      channel: 'email',
      body: texteRendu,
      etat: 'envoye',
      raw: { action_id: actionId, mode: mode.mode, subject: payloadSucces.subject },
    });
    console.log(`[email-salesblink] action ${actionId} envoyée (${mode.mode})`);

    // Journal d'activité (tâche 6) : jamais d'échec du handler pour ça, l'envoi
    // a déjà eu lieu — un journal qui ne s'écrit pas ne doit pas faire échouer
    // pg-boss et retenter un email déjà remis.
    try {
      await ecrireEvenement(pool, {
        organisationId: job.organizationId,
        entityType: 'contact',
        entityId: email.contactId,
        action: 'action_sent',
        // R22 (tour de correction 1) : `campagneId` connu directement, l'envoi
        // porte déjà la campagne de son étape — pas de requête supplémentaire.
        // F13 : « remis », pas « envoyé » — cet événement s'écrit au moment où
        // le worker remet le message à SalesBlink (`dispatched_at`), jamais au
        // départ réel (`delivered_at`, F12) que seule la relève confirme
        // (`releve-salesblink.ts::journaliserActionLivree`, « Email parti. »).
        diff: { libelle: `Email remis : ${libelleModeEnvoi(mode.mode)}.`, campagneId: email.campaignId },
      });
    } catch (err) {
      console.warn('[journal] action_sent', err);
    }
  } catch (err) {
    // 8. Erreur SalesBlink : nouvel essai ou échec définitif selon le code et
    // le nombre d'essais déjà comptés. Toute autre erreur (SQL, bug) remonte
    // telle quelle — pg-boss applique alors son propre backoff sur le job.
    //
    // Unité de crédit (#198) : rendue quand rien n'est parti. Exception quelconque AVANT l'appel réseau qui
    // livre l'email (`envoiLance` faux) : rendue, puis elle remonte. Après (échec du suivi en base d'un email déjà
    // remis) : gardée, l'email est chez SalesBlink. `ErreurSalesBlink` `limite` / `client` : SalesBlink a refusé,
    // rien n'est parti, rendue (un 429 se rejoue et reconsommerait à chaque essai). `serveur` / `reseau` : il a
    // peut-être reçu, gardée.
    if (!(err instanceof ErreurSalesBlink)) {
      if (!envoiLance) await rendreCredit();
      throw err;
    }
    if (err.code === 'limite' || err.code === 'client') await rendreCredit();

    const essaisRes = await pool.query<{ essais: string | null }>(
      `select payload ->> 'essais' as essais from actions where id = $1`,
      [actionId],
    );
    const essais = Number(essaisRes.rows[0]?.essais ?? 0) || 0;
    const sort = sortDErreur(err.code, essais);
    if (sort === 'reessayer') {
      await pool.query(
        `update actions set payload = coalesce(payload, '{}'::jsonb) || jsonb_build_object('essais', $2::int)
          where id = $1`,
        [actionId, essais + 1],
      );
      console.warn(`[email-salesblink] action ${actionId} : nouvel essai après erreur ${err.code}`);
      return;
    }
    // Crédit (#198) : déjà rendu ci-dessus pour `limite` / `client` ; gardé pour `serveur` / `reseau` (l'email a
    // peut-être été reçu), il compte dans le quota du jour.
    await pool.query(`update actions set status = 'failed', error = $2 where id = $1 and status in ('scheduled', 'approved')`, [
      actionId,
      messageErreurGenerique(err),
    ]);
    // Rien n'est parti pour cette étape : l'inscription ne doit pas avancer
    // vers la suivante (le tick l'y avait déjà fait avancer avant l'envoi).
    // Sans cette pause, un email 2 peut partir alors que le mail 1 n'a jamais
    // été envoyé.
    // Après l'appel réseau, sous le verrou de séquence (#219) : rang relu, pas de pause si l'étape a disparu.
    await mettreEnPauseSurEtape(pool, {
      organisationId: job.organizationId,
      campagneId: email.campaignId,
      inscriptionId: email.enrollmentId,
      etapeId: email.stepId,
      motif: 'salesblink_client_error',
    });
    console.error(`[email-salesblink] action ${actionId} en échec définitif (${err.code})`);
  }
}
