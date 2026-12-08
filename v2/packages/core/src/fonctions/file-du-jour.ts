/**
 * Actions d'opérateur sur un envoi précis de la file du jour (tâche 10, lot 2)
 * : reporter, écarter un contact d'une campagne, approuver/rejeter un envoi
 * en attente d'approbation, et relire l'email tel qu'il partira. Même socle
 * que `campagnes.ts` (spec « une fonction, deux façades ») : rôle `operator`
 * pour toute écriture, `viewer` pour la lecture, journal en `try/catch`
 * (un journal qui échoue ne doit jamais faire échouer l'action elle-même).
 */
import { z } from 'zod';
import type { Contexte } from './contexte.js';
import { exiger, valider, ErreurIntrouvable } from './contexte.js';
import { ErreurConflit } from './campagnes.js';
import { ecrireEvenement } from '../journal.js';
import { ecrireEvenementReprise } from './sequence.js';
import { shiftIntoBusinessHours, type BusinessHours } from '../sequencer/scheduling.js';
import { renderTemplate, lireValeursContact } from '../messages/index.js';
import type { EtatEnvoi } from './aujourdhui.js';
import { peutRetoucher } from './retouche-envoi.js';
import { SQL_MENTION_ORIGINE } from '../types.js';
import { dansUneTransaction } from '../transaction.js';
import { verrouillerSequence } from '../sequencer/verrou.js';
import { sqlEtatApresDeblocage } from '../sequencer/approbation.js';
import { lireCanalEtape, sqlRangEtape, type CanalEtapeLu } from './etapes-sql.js';
import type { CodeNomEtape } from './nom-etape.js';

export const schemaActionId = z.object({ actionId: z.string().uuid() });

// ---------------------------------------------------------------------------
// Petits utilitaires locaux (copies volontairement isolées de leurs
// équivalents dans `apps/worker/src/handlers/sequence.ts`, qui reste hors de
// portée de `packages/core` — ce paquet ne dépend pas de `pg`/du worker).
// ---------------------------------------------------------------------------

/** Heures ouvrées d'un expéditeur (`senders.business_hours`), ou le défaut de la spec (9-18, lun-ven). */
function heuresOuvreesDe(brut: unknown): BusinessHours {
  const h = brut as { startHour?: unknown; endHour?: unknown; days?: unknown } | null;
  const start = typeof h?.startHour === 'number' ? h.startHour : 9;
  const end = typeof h?.endHour === 'number' ? h.endHour : 18;
  const days =
    Array.isArray(h?.days) && h.days.length > 0
      ? (h.days as unknown[]).map(Number).filter((d) => d >= 1 && d <= 7)
      : [1, 2, 3, 4, 5];
  return { startHour: start, endHour: end, days };
}

/** Décalage du fuseau d'un expéditeur, en minutes, à l'instant considéré (change avec l'heure d'été). */
function decalageFuseauMinutes(timezone: string | null, instant: Date): number {
  if (!timezone) return 0;
  try {
    const local = new Date(instant.toLocaleString('en-US', { timeZone: timezone }));
    const utc = new Date(instant.toLocaleString('en-US', { timeZone: 'UTC' }));
    return Math.round((local.getTime() - utc.getTime()) / 60000);
  } catch {
    return 0;
  }
}

async function ecrireEvenementEnvoi(
  ctx: Contexte,
  action: 'action_rescheduled' | 'action_skipped' | 'action_approved' | 'action_rejected' | 'action_retried',
  contactId: string | null,
  libelle: string,
  detail?: Record<string, unknown>,
): Promise<void> {
  try {
    await ecrireEvenement(ctx.ex, {
      organisationId: ctx.organisationId,
      entityType: 'contact',
      entityId: contactId,
      action,
      diff: { libelle, ...detail },
      actorId: ctx.utilisateurId,
    });
  } catch (err) {
    console.warn(`[journal] ${action}`, err);
  }
}

// ---------------------------------------------------------------------------
// reporterEnvoi
// ---------------------------------------------------------------------------

export interface LigneEnvoiAReporter {
  id: string;
  scheduled_for: string | null;
  dispatch_after: string | null;
  sender_id: string | null;
  contact_id: string | null;
  channel: string;
}

/** Ligne de `SQL_REPORTER_FILE_PRISE`. */
export interface LigneFilePrise {
  prise: boolean;
}

/** Ligne de `SQL_REPORTER_FENETRE_ENFILAGE`. */
export interface LigneFenetreEnfilage {
  fenetre: boolean;
}

/**
 * Pour LinkedIn, ce qui décide d'un départ est la ligne de `linkedin_action_queue` (son `status`, son
 * `scheduled_for`), pas l'action : `actions.scheduled_for` vaut l'instant du tick et ne gouverne rien (#196).
 * Le report décale donc AUSSI la ligne encore `pending`. `greatest` : une ligne en attente d'acceptation
 * (prochaine vérification lointaine) n'est jamais avancée par un report.
 */
export const SQL_REPORTER_FILE = `update linkedin_action_queue /* jr:reporter_file */
     set scheduled_for = greatest(scheduled_for, $3), updated_at = now()
   where action_id = $1 and organization_id = $2 and status = 'pending'`;

/**
 * Le message est-il déjà pris (réclamé, parti, ou résultat indéterminé) ? Lu APRÈS le `update` de la file,
 * donc sur un nouvel instantané : une réclamation committée entre-temps y est visible (décision 3 du 02/12 :
 * « Trop tard »). Même prédicat que le filet de `retoucherEnvoi`.
 */
export const SQL_REPORTER_FILE_PRISE = `select exists (
     select 1 from linkedin_action_queue q /* jr:reporter_file_prise */
      where q.action_id = $1 and q.organization_id = $2
        and (q.status in ('processing', 'sent') or (q.status = 'failed' and q.error_code = 'resultat_indetermine'))) as prise`;

/**
 * Une ligne `pending` plus ancienne que le nouvel instant APRÈS l'écriture de l'action : un enfilage a lu
 * l'ancienne heure avant la transaction (`SQL_ENFILER_ACTION_LINKEDIN` lit l'action `for share`). Il n'y a
 * pas de second `update` de la file ici : il inverserait l'ordre des verrous (file puis action).
 */
export const SQL_REPORTER_FENETRE_ENFILAGE = `select exists (
     select 1 from linkedin_action_queue q /* jr:reporter_fenetre_enfilage */
      where q.action_id = $1 and q.organization_id = $2 and q.status = 'pending' and q.scheduled_for < $3) as fenetre`;

const CANAUX_LINKEDIN = ['linkedin_invite', 'linkedin_message'];

/**
 * Reporte un envoi programmé d'un jour, recalé dans la prochaine fenêtre
 * d'envoi de son expéditeur (heures ouvrées + fuseau, `sequencer/scheduling.ts`).
 * `dispatch_after` conserve son écart avec `scheduled_for` (le lead time du
 * canal, posé au tick — `LEAD_TIME_HEURES`, `sequence.ts`).
 *
 * #196 : le report part de `max(heure prévue, maintenant)`, sinon une heure déjà passée (ligne retenue par
 * les plafonds depuis hier) redonnait un « report » dans le passé. Pour LinkedIn il décale aussi la ligne de
 * file, dans la même transaction, AVANT l'action (ordre des verrous : file puis action, comme la réclamation
 * et `enregistrerResultat`).
 */
export async function reporterEnvoi(ctx: Contexte, entree: unknown): Promise<void> {
  exiger(ctx, 'operator');
  const { actionId } = valider(schemaActionId, entree);

  const contactId = await dansUneTransaction(ctx.ex, async (tx) => {
    const res = await tx.query<LigneEnvoiAReporter>(
      `select a.id, a.scheduled_for, a.dispatch_after, a.sender_id, e.contact_id, a.channel::text as channel
         from actions a /* jr:reporter_lire */
         join enrollments e on e.id = a.enrollment_id
        where a.id = $1 and a.organization_id = $2 and a.status in ('scheduled', 'approved', 'pending_approval')`,
      [actionId, ctx.organisationId],
    );
    const ligne = res.rows[0];
    if (!ligne) throw new ErreurIntrouvable('Envoi');

    let sender: { timezone: string | null; business_hours: unknown } | undefined;
    if (ligne.sender_id) {
      const senderRes = await tx.query<{ timezone: string | null; business_hours: unknown }>(
        `select timezone, business_hours from senders /* jr:reporter_expediteur */ where id = $1`,
        [ligne.sender_id],
      );
      sender = senderRes.rows[0];
    }

    const maintenant = new Date();
    const prevu = new Date(ligne.scheduled_for ?? ligne.dispatch_after ?? maintenant.toISOString());
    const base = Math.max(prevu.getTime(), maintenant.getTime());
    const plusUnJour = base + 24 * 3600_000;
    const decale = shiftIntoBusinessHours(
      plusUnJour,
      heuresOuvreesDe(sender?.business_hours),
      decalageFuseauMinutes(sender?.timezone ?? null, maintenant),
    );
    const nouvelInstant = new Date(decale).toISOString();
    const estLinkedin = CANAUX_LINKEDIN.includes(ligne.channel);

    if (estLinkedin) {
      await tx.query(SQL_REPORTER_FILE, [actionId, ctx.organisationId, nouvelInstant]);
      const prise = await tx.query<LigneFilePrise>(SQL_REPORTER_FILE_PRISE, [actionId, ctx.organisationId]);
      if (prise.rows[0]?.prise === true) throw new ErreurConflit('Trop tard : ce message part déjà.');
    }

    // `dispatch_after` recule (ou avance) du même écart que `scheduled_for` par
    // rapport à sa valeur d'origine — le lead time du canal (`applyLeadTime`,
    // `scheduling.ts`) ne doit pas changer de sens à cause d'un report.
    const ecartMs =
      ligne.dispatch_after && ligne.scheduled_for
        ? new Date(ligne.dispatch_after).getTime() - new Date(ligne.scheduled_for).getTime()
        : 0;

    // Filtre d'organisation ET de statut repris ici (pas seulement à la lecture,
    // `jr:reporter_lire`) : sans lui, un `id` deviné d'une autre organisation, ou
    // une action qui aurait changé d'état entre la lecture et l'écriture, serait
    // modifiée quand même (tour de correction 1, A1).
    const ecriture = await tx.query(
      `update actions /* jr:reporter_ecrire */
          set scheduled_for = $2, dispatch_after = $3
        where id = $1 and organization_id = $4 and status in ('scheduled', 'approved', 'pending_approval')`,
      [actionId, nouvelInstant, new Date(decale + ecartMs).toISOString(), ctx.organisationId],
    );
    if (ecriture.rowCount === 0) throw new ErreurIntrouvable('Envoi');

    if (estLinkedin) {
      const fenetre = await tx.query<LigneFenetreEnfilage>(SQL_REPORTER_FENETRE_ENFILAGE, [actionId, ctx.organisationId, nouvelInstant]);
      if (fenetre.rows[0]?.fenetre === true) throw new ErreurConflit('Envoi en cours de mise en file : réessayez.');
    }
    return ligne.contact_id;
  });

  await ecrireEvenementEnvoi(ctx, 'action_rescheduled', contactId, 'Envoi reporté d’un jour par l’opérateur.');
}

// ---------------------------------------------------------------------------
// ecarterDuneCampagne
// ---------------------------------------------------------------------------

export const schemaEcarterDuneCampagne = z.object({
  contactId: z.string().uuid(),
  campagneId: z.string().uuid(),
});

/**
 * Écarte un contact d'une campagne : marque « discarded » le signal d'origine
 * qui le rattache à cette campagne (cas d'un contact jamais encore inscrit —
 * `a_contacter`/`sans_email`), arrête toute inscription active/en pause
 * (`stopped`) et annule les envois pas encore partis (`scheduled`/
 * `pending_approval` → `skipped`). Idempotent : rejouable sans effet de bord
 * si le contact est déjà écarté.
 */
export async function ecarterDuneCampagne(ctx: Contexte, entree: unknown): Promise<void> {
  exiger(ctx, 'operator');
  const { contactId, campagneId } = valider(schemaEcarterDuneCampagne, entree);

  const campagneRes = await ctx.ex.query<{ id: string }>(
    `select id from campaigns /* jr:ecarter_campagne */ where id = $1 and organization_id = $2`,
    [campagneId, ctx.organisationId],
  );
  if (campagneRes.rowCount === 0) throw new ErreurIntrouvable('Campagne');

  // Signal d'origine du contact : écarté seulement s'il nourrit bien cette campagne
  // (une de ses sources reliées) — un contact peut avoir un signal d'origine
  // rattaché à une autre campagne, jamais touché ici.
  await ctx.ex.query(
    `update signals /* jr:ecarter_signal */
        set status = 'discarded', discard_reason = coalesce(discard_reason, 'operator_skip')
      where organization_id = $3
        and id = (select source_signal_id from contacts where id = $1 and organization_id = $3)
        and status <> 'discarded'
        and exists (select 1 from campaign_sources cs where cs.campaign_id = $2 and cs.source_id = signals.source_id)`,
    [contactId, campagneId, ctx.organisationId],
  );

  const inscriptionsRes = await ctx.ex.query<{ id: string }>(
    `update enrollments /* jr:ecarter_inscriptions */
        set status = 'stopped', ended_at = coalesce(ended_at, now()),
            -- Une inscription déjà arrêtée faute de coordonnée ('not_sendable') est reprise automatiquement
            -- quand la coordonnée arrive : écartée, elle change de motif, et la reprise ne la voit plus (#179).
            stop_reason = case when status = 'stopped' then 'operator_skip' else coalesce(stop_reason, 'operator_skip') end
      where organization_id = $3 and contact_id = $1 and campaign_id = $2
        and (status in ('active', 'paused', 'paused_absence') or (status = 'stopped' and stop_reason = 'not_sendable'))
      returning id`,
    [contactId, campagneId, ctx.organisationId],
  );
  const idsInscriptions = inscriptionsRes.rows.map((r) => r.id);
  if (idsInscriptions.length > 0) {
    // `organization_id` repris ici aussi (A2, tour de correction 1) : les
    // `id` d'inscriptions viennent de la requête précédente, déjà filtrée par
    // organisation, mais jamais d'`update`/`delete` sur `actions` ou
    // `enrollments` sans ce filtre direct (règle A3 du même tour).
    await ctx.ex.query(
      `update actions /* jr:ecarter_actions */
          set status = 'skipped', error = coalesce(error, 'operator_skip')
        where enrollment_id = any($1::uuid[]) and organization_id = $2 and status in ('scheduled', 'approved', 'pending_approval')`,
      [idsInscriptions, ctx.organisationId],
    );
  }

  // Les lignes LinkedIn encore EN FILE de cette personne pour cette campagne. Une ligne qui attend
  // l'acceptation d'une invitation vit jusqu'à N jours : écartée, elle ne doit plus jamais partir. Hors du
  // bloc ci-dessus : une inscription `completed` (message en dernière étape) n'est pas arrêtée ici, sa ligne
  // l'est quand même. Seules les lignes `pending` : une ligne `processing` est en train de partir. La garde
  // de la réclamation (`reclamerProchaineAction`, 6 ter) reste le filet des chemins qui n'annulent pas.
  await ctx.ex.query(
    `with annulees as (
       update linkedin_action_queue q /* jr:ecarter_file_linkedin */
          set status = 'cancelled', error_code = 'operator_skip', updated_at = now()
        where q.organization_id = $3 and q.status = 'pending' and q.origine = 'sequence'
          and q.action_id in (select a.id from actions a
                                join enrollments e on e.id = a.enrollment_id and e.organization_id = a.organization_id
                               where a.organization_id = $3 and e.contact_id = $1 and e.campaign_id = $2)
       returning q.action_id)
     update actions set status = 'skipped', error = coalesce(error, 'operator_skip')
      where organization_id = $3 and id in (select action_id from annulees)
        and status in ('scheduled', 'approved', 'pending_approval')`,
    [contactId, campagneId, ctx.organisationId],
  );

  await ecrireEvenementEnvoi(ctx, 'action_skipped', contactId, 'Contact écarté de la campagne.', { campagneId });
}

// ---------------------------------------------------------------------------
// relancerEnvoi (R34, tour de correction 1)
// ---------------------------------------------------------------------------

/**
 * Relance un envoi échoué : ne s'applique qu'à une action `failed` de
 * l'organisation, la repasse `scheduled` (reprise par le prochain passage du
 * moteur), efface l'ancienne erreur et reprogramme `scheduled_for` à
 * maintenant.
 *
 * M3 (Mineur, revue finale du 14/09) : exclut une action qui porte déjà une
 * preuve d'envoi (`payload->>'message_id'`, posée par la relève une fois
 * SalesBlink confirmé) — la rejouer doublerait le message (issue #114). Si
 * l'action existe mais porte cette preuve, `ErreurConflit` plutôt
 * qu'`ErreurIntrouvable`, pour ne pas dire à tort qu'il n'y a rien à
 * relancer.
 *
 * LinkedIn (#197) : voir `relancerEnvoiLinkedin`. Repasser l'action `scheduled` ne suffisait pas : un
 * LinkedIn `failed` vient toujours de `arreterSequenceDeLaLigne` (ligne de file `failed` sans `reprise_le`,
 * inscription en pause), et au tick suivant `mettreEnPauseActionsLinkedInOrphelines` la retrouvait et la
 * remettait `failed`.
 */
export async function relancerEnvoi(ctx: Contexte, entree: unknown): Promise<void> {
  exiger(ctx, 'operator');
  const { actionId } = valider(schemaActionId, entree);

  const canal = await ctx.ex.query<{ channel: string }>(
    `select channel::text as channel from actions /* jr:relancer_canal */ where id = $1 and organization_id = $2`,
    [actionId, ctx.organisationId],
  );
  if (canal.rows[0] !== undefined && CANAUX_LINKEDIN.includes(canal.rows[0].channel)) {
    await relancerEnvoiLinkedin(ctx, actionId);
    return;
  }

  const res = await ctx.ex.query<{ contact_id: string | null }>(
    `update actions a /* jr:relancer_envoi */
        set status = 'scheduled', scheduled_for = now(), error = null, body_frozen_at = null
       from enrollments e
      where a.id = $1 and a.organization_id = $2 and a.enrollment_id = e.id and a.status = 'failed'
        and (a.payload ->> 'message_id') is null
      returning e.contact_id`,
    [actionId, ctx.organisationId],
  );
  const ligne = res.rows[0];
  if (!ligne) {
    const dejaParti = await ctx.ex.query<{ id: string }>(
      `select id from actions /* jr:relancer_deja_parti */
        where id = $1 and organization_id = $2 and status = 'failed' and (payload ->> 'message_id') is not null`,
      [actionId, ctx.organisationId],
    );
    if ((dejaParti.rowCount ?? 0) > 0) throw new ErreurConflit('Cet envoi est déjà parti.');
    throw new ErreurIntrouvable('Envoi en échec');
  }

  await ecrireEvenementEnvoi(ctx, 'action_retried', ligne.contact_id, 'Envoi relancé.');
}

/** Ligne de `SQL_RELANCER_FILE_LIRE`. */
export interface LigneFileRelance {
  id: string;
  status: string;
  error_code: string | null;
}

/** Ligne de `SQL_RELANCER_INSCRIPTION_LIRE`. */
export interface LigneInscriptionRelance {
  id: string;
  status: string;
  stop_reason: string | null;
  current_step: number;
  rang: number | null;
}

/** Ligne de `SQL_RELANCER_ACTION_LINKEDIN`. */
export interface LigneActionRelancee {
  contact_id: string | null;
}

/** Ligne de `SQL_RELANCER_INSCRIPTION_REACTIVER`. */
export interface LigneInscriptionReactivee {
  contact_id: string | null;
  campaign_id: string;
}

/** La campagne de l'action (lue sans verrou : ne sert qu'à viser le verrou de séquence). */
export const SQL_RELANCER_CAMPAGNE = `select e.campaign_id from actions a /* jr:relancer_campagne */
     join enrollments e on e.id = a.enrollment_id and e.organization_id = a.organization_id
    where a.id = $1 and a.organization_id = $2`;

/** Les lignes de file de l'action, la plus récente en tête, VERROUILLÉES (file d'abord : ordre file, action, inscription). */
export const SQL_RELANCER_FILE_LIRE = `select q.id, q.status::text as status, q.error_code
     from linkedin_action_queue q /* jr:relancer_file_lire */
    where q.action_id = $1 and q.organization_id = $2
    order by q.created_at desc, q.id desc
      for update`;

/**
 * L'action repart dans l'état où une action débloquée retourne (`sqlEtatApresDeblocage`) : si la politique
 * exige l'accord d'un humain, elle retourne dans la file d'approbation, comme les trois autres chemins de
 * déblocage. Même garde `message_id` que la relance email.
 */
export const SQL_RELANCER_ACTION_LINKEDIN = `update actions a /* jr:relancer_envoi_linkedin */
        set status = ${sqlEtatApresDeblocage('a', 'camp')}, scheduled_for = now(), error = null, body_frozen_at = null
       from enrollments e
       join campaigns camp on camp.id = e.campaign_id
      where a.id = $1 and a.organization_id = $2 and a.enrollment_id = e.id and a.status = 'failed'
        and (a.payload ->> 'message_id') is null
      returning e.contact_id`;

/**
 * L'inscription, verrouillée (`for update`), avec le RANG de l'étape de l'action : même formule que
 * `rangDeLEtape` du worker. `rang` est nul quand l'étape a été supprimée (rang illisible : on refuse) ; sans le `case`, le `count(*)` d'une
 * étape absente rendrait 0 et validerait à tort une inscription sur sa première étape.
 */
export const SQL_RELANCER_INSCRIPTION_LIRE = `select e.id, e.status::text as status, e.stop_reason, e.current_step,
          case when s.id is null then null else (select count(*)::int from sequence_steps o
            where o.campaign_id = s.campaign_id and o.position < s.position) end as rang
     from actions a /* jr:relancer_inscription_lire */
     join enrollments e on e.id = a.enrollment_id and e.organization_id = a.organization_id
     left join sequence_steps s on s.id = a.step_id
    where a.id = $1 and a.organization_id = $2
      for update of e`;

/**
 * Réactive l'inscription mise en pause par l'échec (`linkedin_refus:<code>`) ; `next_action_at` nul comme
 * `reprendreInscription` quand un rejeu est attendu : le départ réel posera l'échéance (`cloreDepartReel`).
 */
export const SQL_RELANCER_INSCRIPTION_REACTIVER = `update enrollments /* jr:relancer_inscription_reactiver */
        set status = 'active', stop_reason = null, resume_at = null, ended_at = null, next_action_at = null
      where id = $1 and organization_id = $2 and status = 'paused' and stop_reason like 'linkedin_refus:%'
  returning contact_id, campaign_id`;

/**
 * Marque la ligne refusée comme REPRISE par un humain : seule une ligne marquée est réenfilée par
 * `rejouerActionsLinkedInReprises`, et `mettreEnPauseActionsLinkedInOrphelines` l'exclut (sans la marque il
 * remettait aussitôt l'action `failed`). Seuls `reprendreInscription` et ce geste posent `reprise_le`.
 */
export const SQL_RELANCER_MARQUE_FILE = `update linkedin_action_queue /* jr:relancer_marque_file */
        set reprise_le = now(), updated_at = now()
      where id = $1 and organization_id = $2 and status = 'failed' and error_code is distinct from 'resultat_indetermine'
        and reprise_le is null`;

/**
 * Relance d'un LinkedIn `failed` (#197), dans UNE transaction, verrous dans l'ordre file, action, inscription.
 * Refus (`ErreurConflit`, tout est annulé) : un message peut être déjà parti (ligne `pending`, `processing`,
 * `sent`, ou `failed` `resultat_indetermine`, ou ligne la plus récente qui n'est pas un échec définitif), ou
 * la séquence ne peut plus repartir. Garde de rang (relecture du 03/12) : l'inscription doit être en pause
 * `linkedin_refus:%` SUR l'étape de l'action (`current_step = rang`), ou `completed` sur sa dernière étape
 * (`rang = current_step - 1`, laissée telle quelle). Une pause d'absence, un autre motif, une autre étape, une
 * réponse ou un arrêt ne repartent pas : relancer ferait partir un message hors séquence.
 */
async function relancerEnvoiLinkedin(ctx: Contexte, actionId: string): Promise<void> {
  const { contactId, reprise } = await dansUneTransaction(ctx.ex, async (tx) => {
    // Verrou de séquence (#219), PREMIER verrou de la transaction (avant la file) : le rang de l'étape et
    // `current_step` sont relus plus bas, sous lui, donc jamais décalés par une suppression d'étape concurrente.
    const campagne = await tx.query<{ campaign_id: string }>(SQL_RELANCER_CAMPAGNE, [actionId, ctx.organisationId]);
    const campagneId = campagne.rows[0]?.campaign_id;
    if (!campagneId) throw new ErreurIntrouvable('Envoi en échec');
    if (!(await verrouillerSequence(tx, campagneId, ctx.organisationId))) throw new ErreurIntrouvable('Envoi en échec');

    const lignes = await tx.query<LigneFileRelance>(SQL_RELANCER_FILE_LIRE, [
      actionId,
      ctx.organisationId,
    ]);
    const prise = lignes.rows.some(
      (l) =>
        l.status === 'pending' || l.status === 'processing' || l.status === 'sent' ||
        (l.status === 'failed' && l.error_code === 'resultat_indetermine'),
    );
    const recente = lignes.rows[0];
    if (!prise && recente?.status === 'cancelled') {
      throw new ErreurConflit('Cet envoi a été annulé : il ne peut pas être relancé.');
    }
    if (prise || (recente !== undefined && recente.status !== 'failed')) {
      throw new ErreurConflit('Cet envoi est peut-être déjà parti : il ne peut pas être relancé.');
    }

    const res = await tx.query<LigneActionRelancee>(SQL_RELANCER_ACTION_LINKEDIN, [actionId, ctx.organisationId]);
    const ligne = res.rows[0];
    if (!ligne) {
      const dejaParti = await tx.query<{ id: string }>(
        `select id from actions /* jr:relancer_deja_parti */
          where id = $1 and organization_id = $2 and status = 'failed' and (payload ->> 'message_id') is not null`,
        [actionId, ctx.organisationId],
      );
      if ((dejaParti.rowCount ?? 0) > 0) throw new ErreurConflit('Cet envoi est déjà parti.');
      throw new ErreurIntrouvable('Envoi en échec');
    }

    const insc = await tx.query<LigneInscriptionRelance>(
      SQL_RELANCER_INSCRIPTION_LIRE,
      [actionId, ctx.organisationId],
    );
    const i = insc.rows[0];
    const refuse = (): never => {
      throw new ErreurConflit('La séquence de ce contact est arrêtée : l’envoi ne peut pas repartir.');
    };
    if (!i || i.rang === null) return refuse();
    let reprise: { contactId: string | null; campagneId: string } | undefined;
    const motifRefus = (i.stop_reason ?? '').startsWith('linkedin_refus:');
    if (i.status === 'paused_absence' || (i.status === 'paused' && !motifRefus)) {
      throw new ErreurConflit('La séquence de ce contact est en pause : reprenez-la depuis sa fiche.');
    }
    if (i.status === 'paused' && i.current_step === i.rang) {
      const reactivee = await tx.query<LigneInscriptionReactivee>(SQL_RELANCER_INSCRIPTION_REACTIVER, [i.id, ctx.organisationId]);
      const r = reactivee.rows[0];
      if (!r) return refuse();
      reprise = { contactId: r.contact_id, campagneId: r.campaign_id };
    } else if (!(i.status === 'completed' && i.rang === i.current_step - 1)) {
      return refuse();
    }

    // Aucune ligne de file : rien à marquer, le rejeu des attentes la reprend.
    if (recente) await tx.query(SQL_RELANCER_MARQUE_FILE, [recente.id, ctx.organisationId]);
    return { contactId: ligne.contact_id, reprise };
  });

  await ecrireEvenementEnvoi(ctx, 'action_retried', contactId, 'Envoi relancé.');
  if (reprise) await ecrireEvenementReprise(ctx, reprise.contactId, reprise.campagneId);
}

// ---------------------------------------------------------------------------
// approuverEnvoi / rejeterEnvoi
// ---------------------------------------------------------------------------

/**
 * Valide un envoi en attente d'approbation (`pending_approval` → `approved`,
 * partira au prochain passage du moteur). Réutilisé par la façade historique
 * `apps/web/app/actions/approvals.ts` (`setActionApproval`), qui appelait
 * jusqu'ici Supabase directement.
 */
export async function approuverEnvoi(ctx: Contexte, entree: unknown): Promise<void> {
  exiger(ctx, 'operator');
  const { actionId } = valider(schemaActionId, entree);

  const res = await ctx.ex.query<{ contact_id: string | null }>(
    `update actions a /* jr:approuver_envoi */
        set status = 'approved', approved_at = now(), approved_by = $3
       from enrollments e
      where a.id = $1 and a.organization_id = $2 and a.enrollment_id = e.id and a.status = 'pending_approval'
      returning e.contact_id`,
    [actionId, ctx.organisationId, ctx.utilisateurId],
  );
  const ligne = res.rows[0];
  if (!ligne) throw new ErreurIntrouvable('Envoi en attente d’approbation');

  await ecrireEvenementEnvoi(ctx, 'action_approved', ligne.contact_id, 'Envoi validé par l’opérateur.');
}

/** Rejette un envoi en attente d'approbation (`pending_approval` → `cancelled`, ne partira jamais). */
export async function rejeterEnvoi(ctx: Contexte, entree: unknown): Promise<void> {
  exiger(ctx, 'operator');
  const { actionId } = valider(schemaActionId, entree);

  const res = await ctx.ex.query<{ contact_id: string | null }>(
    `update actions a /* jr:rejeter_envoi */
        set status = 'cancelled'
       from enrollments e
      where a.id = $1 and a.organization_id = $2 and a.enrollment_id = e.id and a.status = 'pending_approval'
      returning e.contact_id`,
    [actionId, ctx.organisationId],
  );
  const ligne = res.rows[0];
  if (!ligne) throw new ErreurIntrouvable('Envoi en attente d’approbation');

  await ecrireEvenementEnvoi(ctx, 'action_rejected', ligne.contact_id, 'Envoi rejeté par l’opérateur.');
}

// ---------------------------------------------------------------------------
// apercuEnvoi
// ---------------------------------------------------------------------------

/**
 * `pourquoi` : signal d'origine de l'inscription (`signals.title`/
 * `score_reason`) — `null` pour une inscription sans signal (R36).
 */
export interface ApercuEnvoi {
  readonly objet: string;
  readonly corps: string;
  readonly expediteur: string | null;
  /** Adresse complète du destinataire — jamais masquée dans un écran de relecture (R38). */
  readonly destinataire: string | null;
  /** Variables non résolues (C5) : `renderTemplate(...).missing` de l'objet et du corps, dédoublonnées. Non vide → l'envoi sera bloqué tant qu'elles manquent. */
  readonly variablesManquantes: string[];
  readonly contactNom: string;
  readonly contactPoste: string | null;
  readonly contactEntreprise: string | null;
  readonly score: number | null;
  readonly pourquoi: { titre: string; detail: string | null } | null;
  /** Le RANG de l'étape, 1-based (`sqlRangEtape`) — jamais `sequence_steps.position + 1`. */
  readonly etapePosition: number;
  /** Le nom de l'étape, en CODE : l'écran le traduit (`campagne.sequence.nomEtape.<code>`), jamais du français ici (#181). */
  readonly etapeCode: CodeNomEtape;
  /** Le canal réel de l'action : le tiroir ne peut pas dire « email » d'une invitation LinkedIn. */
  readonly canal: CanalEtapeLu;
  /** ISO de `actions.scheduled_for` — `null` si jamais programmé. */
  readonly heurePrevue: string | null;
  /** Statut réel de l'action (`actions.status`), pour que le tiroir n'affiche les boutons d'action que sur un envoi pas encore parti (R39). */
  readonly statut: EtatEnvoi;
  /** Une retouche de l'opérateur remplace le texte du modèle (`actions.body_override`). */
  readonly texteModifie: boolean;
  /** Même prédicat que l'écriture, informatif : la garantie est le `where` de `retoucherEnvoi`. */
  readonly retouchable: boolean;
  /** `actions.body_override_version`, à renvoyer tel quel à `retoucherEnvoi` (contrôle entre deux opérateurs). */
  readonly version: number;
  /** Non nul seulement pour un email qui portera la mention d'origine (même condition que le worker, `SQL_MENTION_ORIGINE`) : l'écran rend `mentionOrigine.engageurLinkedin` dans cette langue. */
  readonly mentionOrigine: { locale: string | null } | null;
}

interface LigneActionApercu {
  id: string;
  enrollment_id: string;
  status: EtatEnvoi;
  scheduled_for: string | null;
  contact_id: string;
  campaign_id: string;
  channel: string;
  template_parent_id: string | null;
  /** RANG 0-based de l'étape (`sqlRangEtape`), `null` si l'étape a été supprimée. */
  rang: number | null;
  locale: string | null;
  first_name: string | null;
  last_name: string | null;
  job_title: string | null;
  entreprise: string | null;
  expediteur: string | null;
  score: number | null;
  signal_titre: string | null;
  score_reason: string | null;
  body_override: string | null;
  body_override_version: number;
  body_frozen_at: Date | null;
  /** Une ligne de file LinkedIn déjà prise par le worker (même filet que le SQL d'écriture de la retouche). */
  file_prise?: boolean;
  block_reason?: string | null;
  /** Une accroche `refused`, `guard_failed` ou `failed` : la seule cause d'un `missing_variable` retouchable. */
  accroche_sans_texte?: boolean;
  /** `payload.messageBody` : le message LinkedIn déjà rendu au tick. */
  message_body: string | null;
}

interface LigneGabarit {
  body: string;
  subject: string | null;
  name: string;
}

function nomComplet(prenom: string | null, nom: string | null): string {
  return `${prenom ?? ''} ${nom ?? ''}`.trim() || '—';
}

/**
 * Le nom d'une étape selon son rang (0-based) ET son canal, en CODE (#181) : « premier_email » / « relance » pour
 * un email (vocabulaire de la maquette, comme `codeTitreEtape` de `sequence.ts`), « invitation_linkedin » pour une
 * invitation. Quel que soit le canal, la première étape s'appelait « Premier email » : l'aperçu d'une invitation
 * LinkedIn l'annonçait comme un email.
 */
function codeNomEtape(rang: number, canal: CanalEtapeLu): CodeNomEtape {
  if (canal === 'linkedin_invite') return 'invitation_linkedin';
  if (canal === 'linkedin_message') return rang === 0 ? 'premier_message_linkedin' : 'relance_linkedin';
  if (canal === 'letter') return 'courrier';
  if (canal === 'call') return 'appel';
  if (canal === 'autre') return 'etape';
  return rang === 0 ? 'premier_email' : 'relance';
}

/**
 * Rend l'email tel qu'il partira, pour la relecture avant envoi (tiroir
 * « Relire avant envoi »). Même construction des valeurs que le worker
 * (`lireValeursContact`, R32) : jamais un aperçu qui diverge de l'envoi réel.
 * Résolution de gabarit volontairement simplifiée par rapport au worker
 * (`resolveTemplate`, `apps/worker/src/handlers/message-values.ts`) : la
 * dernière version active pour la langue du contact, sans reproduire le
 * blocage `missing_locale` — un aperçu qui affiche un gabarit par défaut
 * reste préférable à un aperçu vide (les variables non résolues restent
 * signalées, `variablesManquantes`, C5).
 */
export async function apercuEnvoi(ctx: Contexte, entree: unknown): Promise<ApercuEnvoi> {
  exiger(ctx, 'viewer');
  const { actionId } = valider(schemaActionId, entree);

  const res = await ctx.ex.query<LigneActionApercu>(
    `select a.id, a.enrollment_id, a.status, a.channel, a.scheduled_for, e.contact_id, e.campaign_id, st.template_parent_id, ${sqlRangEtape('st')} as rang,
            c.locale, c.first_name, c.last_name, c.job_title,
            coalesce(ac.name, sig.company_hint) as entreprise,
            s.identity as expediteur,
            sig.score, sig.title as signal_titre, sig.score_reason,
            a.body_override, a.body_override_version, a.body_frozen_at, a.payload ->> 'messageBody' as message_body,
            a.block_reason,
            exists (select 1 from accroches ac where ac.enrollment_id = a.enrollment_id and ac.organization_id = a.organization_id
                      and ac.status in ('refused', 'guard_failed', 'failed'))
                       and not coalesce((a.payload ->> 'objetManquant')::boolean, false) as accroche_sans_texte,
            exists (select 1 from linkedin_action_queue q where q.action_id = a.id and q.organization_id = a.organization_id
                      and (q.status in ('processing','sent') or (q.status = 'failed' and q.error_code = 'resultat_indetermine'))) as file_prise
       from actions a /* jr:apercu_lire */
       join enrollments e on e.id = a.enrollment_id
       left join sequence_steps st on st.id = a.step_id
       left join contacts c on c.id = e.contact_id
       left join senders s on s.id = a.sender_id
       left join signals sig on sig.id = e.signal_id
       left join accounts ac on ac.id = coalesce(sig.account_id, c.account_id)
      where a.id = $1 and a.organization_id = $2`,
    [actionId, ctx.organisationId],
  );
  const ligne = res.rows[0];
  if (!ligne) throw new ErreurIntrouvable('Envoi');

  const contact = await lireValeursContact(ctx.ex, ctx.organisationId, ligne.contact_id, ligne.campaign_id);

  let gabarit: LigneGabarit | undefined;
  if (ligne.template_parent_id) {
    const gabaritRes = await ctx.ex.query<LigneGabarit>(
      // Préfère la version active de la langue du contact ; à défaut, repli sur
      // la version active la plus récente, toute langue confondue (`ORDER BY`,
      // pas un filtre `WHERE` — un filtre exclurait ce repli).
      `select body, subject, name from message_templates /* jr:apercu_gabarit */
        where (id = $1 or parent_id = $1) and is_active
        order by (locale = $2) desc, version desc
        limit 1`,
      [ligne.template_parent_id, ligne.locale ?? contact?.locale ?? null],
    );
    gabarit = gabaritRes.rows[0];
  }

  const valeurs = contact?.valeurs ?? {};
  const renduObjet = gabarit ? renderTemplate(gabarit.subject ?? gabarit.name, valeurs) : { text: '', missing: [] };
  const renduCorps = gabarit ? renderTemplate(gabarit.body, valeurs) : { text: '', missing: [] };
  const variablesManquantes = [...new Set([...renduObjet.missing, ...renduCorps.missing])];

  const rang = ligne.rang ?? 0;
  const canal = lireCanalEtape(ligne.channel);

  // Pré-remplissage = ce qui partira : la retouche, sinon (LinkedIn) le message déjà rendu au tick, sinon le modèle.
  const corps =
    ligne.body_override ?? (ligne.channel === 'linkedin_message' ? ligne.message_body : null) ?? renduCorps.text;

  let mentionOrigine: { locale: string | null } | null = null;
  if (ligne.channel === 'email') {
    const m = await ctx.ex.query<{ locale: string | null; ne_de_l_engageur: boolean | null; premier_email: boolean }>(
      SQL_MENTION_ORIGINE,
      [ctx.organisationId, ligne.enrollment_id],
    );
    const lm = m.rows[0];
    if (lm && lm.premier_email && lm.ne_de_l_engageur === true) {
      mentionOrigine = { locale: ligne.locale ?? contact?.locale ?? lm.locale };
    }
  }

  return {
    objet: renduObjet.text,
    corps,
    expediteur: ligne.expediteur,
    destinataire: contact?.email ?? null,
    variablesManquantes,
    contactNom: nomComplet(ligne.first_name, ligne.last_name),
    contactPoste: ligne.job_title,
    contactEntreprise: ligne.entreprise,
    score: ligne.score,
    pourquoi: ligne.signal_titre ? { titre: ligne.signal_titre, detail: ligne.score_reason } : null,
    etapePosition: rang + 1,
    etapeCode: codeNomEtape(rang, canal),
    canal,
    heurePrevue: ligne.scheduled_for,
    statut: ligne.status,
    texteModifie: ligne.body_override !== null,
    retouchable: peutRetoucher({
      statut: ligne.status,
      canal: ligne.channel,
      figeLe: ligne.body_frozen_at,
      motifBlocage: ligne.block_reason,
      accrocheSansTexte: ligne.accroche_sans_texte,
    }) && ligne.file_prise !== true,
    version: ligne.body_override_version,
    mentionOrigine,
  };
}
