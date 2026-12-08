/**
 * Séquence d'une campagne et tiroir d'étape (onglet Séquence, tâche 12, lot 2).
 * Spec « une fonction, deux façades » : l'écran
 * (`apps/web/app/actions/step-message.ts`) et le futur serveur MCP appellent
 * ces mêmes fonctions avec le même `Contexte`.
 *
 * R19 : une étape courrier ou appel n'a pas de canal affichable ici — la
 * séquence ne montre QUE les étapes email et LinkedIn (`CANAUX_AFFICHES`
 * ci-dessous). Le tiroir peut créer/éditer les deux (R48, tour de correction
 * 1 : une séquence réelle alterne déjà email et LinkedIn), avec un objet
 * seulement pour l'email (`canalReelEtape` ci-dessous) — le tiroir ne
 * distingue pas invitation/message LinkedIn, une nuance pilotée côté serveur
 * (lot 4, pas encore livré) : il garde le canal LinkedIn déjà en base pour une
 * étape existante, ou pose `linkedin_message` par défaut à la création.
 *
 * Vocabulaire des étapes (`titreCode`, `codeTitreEtape` ci-dessous) : même convention
 * que `codeNomEtape` (`fonctions/file-du-jour.ts`) pour une étape email —
 * « Premier email » / « Relance » / « Dernier mot » (maquette
 * `campagne-sequence.html`) — avec un vocabulaire propre au canal LinkedIn
 * (constaté en base réelle, R30 : une séquence alterne email et
 * invitations/messages LinkedIn, jamais couvert par la maquette).
 */
import { sqlEtatApresDeblocage } from '../sequencer/approbation.js';
import { z } from 'zod';
import type { Contexte } from './contexte.js';
import { exiger, valider, ErreurIntrouvable, ErreurEntree } from './contexte.js';
import { ecrireEvenement } from '../journal.js';
import {
  renderTemplate,
  lireValeursContact,
  normalizeVariableSyntax,
  validateTemplateVariables,
  normalizeListColumnName,
  utiliseAccroche,
  type CampaignNature,
} from '../messages/index.js';
import { lireListeSourceCampagne, schemaCampagneId, ErreurConflit, type ListeSourceResume } from './campagnes.js';
import { SQL_PROVIDER_ID_AFFICHAGE, TYPES_SOURCES_DE_POST } from './sources.js';
import { dansUneTransaction } from '../transaction.js';
import { CANAUX_ETAPE_AFFICHES } from './etapes-sql.js';
import type { CodeNomEtape } from './nom-etape.js';
import { actionIdempotencyKey } from '../sequencer/actions.js';
import { echeanceEtapeSuivante } from '../sequencer/scheduling.js';
import { verrouillerSequence } from '../sequencer/verrou.js';

// ---------------------------------------------------------------------------
// lireSequence
// ---------------------------------------------------------------------------

/** Canaux affichés dans l'onglet (R19) : courrier et appel n'y figurent jamais. */
const CANAUX_AFFICHES = CANAUX_ETAPE_AFFICHES;

/**
 * Critère UNIQUE de « ordre figé » (lu par `lireSequence`, appliqué par `deplacerEtape`) : la campagne est
 * `active`, OU elle a déjà été lancée une fois (`activated_at`, posé par `lancerCampagne` et jamais effacé), OU une
 * de ses inscriptions porte au moins une action réelle (`idempotency_key` hors `test:%`, tout statut d'action).
 * Brouillon jamais lancé : réordonnable même avec des inscrits, car le worker ne crée ni n'expédie d'action que
 * pour une campagne `active` (personne n'est déplacé). Le lancement est un UPDATE de la ligne `campaigns`,
 * sérialisé avec le FOR UPDATE de `deplacerEtape`. `activated_at` ferme la course d'une campagne lancée puis mise
 * en pause avant sa première action : un tick qui l'a lue `active` juste avant la pause peut encore créer une
 * action APRÈS un réordonnancement, avec une étape choisie selon l'ancien ordre. `status = 'active'` reste pour
 * une campagne active sans `activated_at`. `$1` = l'id de la campagne.
 */
const SQL_ORDRE_FIGE = `(
  exists (select 1 from campaigns c where c.id = $1 and (c.status = 'active' or c.activated_at is not null))
  or exists (
    select 1 from actions a join enrollments en on en.id = a.enrollment_id
     where en.campaign_id = $1 and a.idempotency_key not like 'test:%'
  )
)`;
type CanalAffiche = 'email' | 'linkedin';
/**
 * Le canal tel qu'il est en base. `canal` le collapse en « linkedin » pour l'icône et le
 * libellé — mais invitation et message n'obéissent pas aux mêmes règles d'envoi (un message
 * n'atteint qu'une relation de 1er degré), et l'écran doit pouvoir les distinguer. Le `where`
 * de la requête borne déjà les valeurs à `CANAUX_AFFICHES`.
 */
export type CanalEtape = (typeof CANAUX_AFFICHES)[number];

function canalAffiche(channel: string): CanalAffiche {
  return channel.startsWith('linkedin') ? 'linkedin' : 'email';
}

export interface EtapeVue {
  readonly id: string;
  /**
   * Le RANG de l'étape dans la séquence, 1-based : « Étape 1 » est la première affichée, quelle que soit sa
   * `sequence_steps.position` en base (voir `sqlRangEtape`, `etapes-sql.ts`). Jamais `position + 1`.
   */
  readonly position: number;
  readonly canal: CanalAffiche;
  /** Le canal non collapsé : seul moyen de distinguer une invitation d'un message. */
  readonly canalDetaille: CanalEtape;
  /** Le titre de l'étape, en CODE : l'écran le traduit (`campagne.sequence.nomEtape.<code>`), jamais du français ici (#181). */
  readonly titreCode: CodeNomEtape;
  /** `null` pour un canal sans objet (LinkedIn) ou une étape sans message écrit. */
  readonly sujet: string | null;
  readonly corps: string;
  readonly delaiHeures: number;
  /** Contacts dont une action de cette étape a été réellement envoyée (`dispatched`/`delivered`). */
  readonly passes: number;
  readonly repondusIci: { readonly total: number; readonly contacts: { readonly nom: string; readonly photoUrl: string | null }[] };
}

export interface VueSequence {
  /** `providerId` peut être `null` (R70, tour de correction 4) : aucun des trois repères de fournisseur n'a de valeur. */
  readonly sources: { readonly providerId: string | null }[];
  readonly qualifies: number;
  readonly etapes: EtapeVue[];
  /**
   * Personnes (pas inscriptions) allées au bout de la séquence sans répondre. Une personne réinscrite puis
   * terminée deux fois compte pour une, et une personne qui a fini puis répondu n'est plus « sans réponse ».
   */
  readonly finDeSequence: { readonly termines: number };
  /**
   * Liste qui alimente la campagne (point 2, issue #120 ; revue F5, constat
   * bloquant 1) — `null` pour une campagne à sources. Même résolution et même
   * forme que `VueDEnsemble.listeSource` (`campagnes.ts`, `lireListeSourceCampagne`,
   * réutilisée ici) : le nœud Sources de l'onglet Séquence montrait encore
   * « 0 source alimente cette campagne, 0 contact qualifié » pour une
   * campagne à liste avant ce correctif.
   */
  readonly listeSource: ListeSourceResume | null;
  /**
   * L'ordre des étapes ne bouge plus : la campagne est active, a déjà été lancée ou a une action réelle
   * (hors envoi de test). Le worker repère l'étape d'une personne par son rang, réordonner décalerait les contacts en cours.
   */
  readonly ordreFige: boolean;
}

interface LigneEtapeBrute {
  id: string;
  position: number;
  channel: string;
  delay_hours: number;
  template_parent_id: string | null;
}

interface LigneGabaritFamille {
  family_id: string;
  subject: string | null;
  body: string;
}

/** Nombre maximum d'avatars renvoyés par étape pour la pile « Ont répondu ici » (le reste compte dans `total`). */
const MAX_AVATARS_REPONDUS = 5;

function nomComplet(prenom: string | null, nom: string | null): string {
  return `${prenom ?? ''} ${nom ?? ''}`.trim() || '—';
}

/**
 * Même vocabulaire que `codeNomEtape` (`file-du-jour.ts`) pour les étapes email —
 * étendu ici à « dernier_mot » pour la dernière étape d'une séquence à
 * plusieurs étapes — mais propre au canal LinkedIn (constaté en base, R30 :
 * une séquence réelle alterne email et invitations/messages LinkedIn ;
 * « Premier email » sur une invitation LinkedIn aurait été trompeur). Un CODE,
 * traduit à l'écran (#181).
 */
function codeTitreEtape(channel: string, indexAffiche: number, nbEtapesAffichees: number): CodeNomEtape {
  const derniere = nbEtapesAffichees > 1 && indexAffiche === nbEtapesAffichees - 1;
  if (channel === 'linkedin_invite') return 'invitation_linkedin';
  if (channel === 'linkedin_message') {
    if (derniere) return 'dernier_message_linkedin';
    return indexAffiche === 0 ? 'premier_message_linkedin' : 'relance_linkedin';
  }
  if (indexAffiche === 0) return 'premier_email';
  if (derniere) return 'dernier_mot';
  return 'relance';
}

export async function lireSequence(ctx: Contexte, entree: unknown): Promise<VueSequence> {
  exiger(ctx, 'viewer');
  const { campagneId } = valider(schemaCampagneId, entree);

  const campRes = await ctx.ex.query<{ id: string }>(
    `select id from campaigns /* jr:sequence_campagne */ where id = $1 and organization_id = $2`,
    [campagneId, ctx.organisationId],
  );
  if (!campRes.rows[0]) throw new ErreurIntrouvable('Campagne');

  // Résolu avant le reste (revue F5, constat bloquant 1) : une campagne à liste n'a ni
  // `campaign_sources` ni signal — `sourcesRes`/`qualifiesRes` y restent vides à raison,
  // `listeSource` porte alors l'information réelle pour le nœud Sources du flux.
  const { listeSource } = await lireListeSourceCampagne(ctx, campagneId);

  const [sourcesRes, qualifiesRes, etapesRes, finRes, figeRes] = await Promise.all([
    ctx.ex.query<{ provider_id: string | null }>(
      `select distinct ${SQL_PROVIDER_ID_AFFICHAGE} as provider_id /* jr:sequence_sources */
         from campaign_sources cs join sources so on so.id = cs.source_id
        where cs.campaign_id = $1`,
      [campagneId],
    ),
    ctx.ex.query<{ n: number }>(
      `select count(*)::int as n /* jr:sequence_qualifies */
         from signals s join campaign_sources cs on cs.source_id = s.source_id
        where cs.campaign_id = $1 and s.status in ('qualified', 'enrolled')`,
      [campagneId],
    ),
    ctx.ex.query<LigneEtapeBrute>(
      `select id, position, channel, delay_hours, template_parent_id /* jr:sequence_etapes */
         from sequence_steps
        where campaign_id = $1 and channel::text = any($2::text[])
        order by position asc`,
      [campagneId, [...CANAUX_AFFICHES]],
    ),
    ctx.ex.query<{ n: number }>(
      // Des PERSONNES : « 3 contacts sont allés au bout » s'affichait pour une campagne de 2 personnes, parce
      // que la même personne, réinscrite (9 et 12/10), comptait pour deux inscriptions terminées. Et celle qui
      // a fini PUIS répondu n'est plus « sans répondre » : `exclureApresReponse` l'a sortie de la campagne.
      `select count(distinct e.contact_id)::int as n /* jr:sequence_fin */
         from enrollments e
        where e.campaign_id = $1 and e.status = 'completed'
          and not exists (
            select 1 from enrollments r
             where r.campaign_id = e.campaign_id and r.contact_id = e.contact_id and r.status = 'replied'
          )`,
      [campagneId],
    ),
    ctx.ex.query<{ fige: boolean }>(
      `select ${SQL_ORDRE_FIGE} as fige /* jr:sequence_ordre_fige */`,
      [campagneId],
    ),
  ]);

  const etapesBrutes = etapesRes.rows;
  const stepIds = etapesBrutes.map((e) => e.id);
  const familyIds = [...new Set(etapesBrutes.map((e) => e.template_parent_id).filter((x): x is string => x !== null))];

  const [gabaritsRes, passesRes, repondusRes] = await Promise.all([
    familyIds.length === 0
      ? Promise.resolve({ rows: [] as LigneGabaritFamille[] })
      : ctx.ex.query<LigneGabaritFamille>(
          `select coalesce(parent_id, id) as family_id, subject, body /* jr:sequence_gabarits */
             from message_templates
            where organization_id = $1 and is_active and coalesce(parent_id, id) = any($2::uuid[])`,
          [ctx.organisationId, familyIds],
        ),
    stepIds.length === 0
      ? Promise.resolve({ rows: [] as { step_id: string; n: number }[] })
      : ctx.ex.query<{ step_id: string; n: number }>(
          `select step_id, count(*)::int as n /* jr:sequence_passes */
             from actions
            where organization_id = $1 and step_id = any($2::uuid[]) and status in ('dispatched', 'delivered')
            group by step_id`,
          [ctx.organisationId, stepIds],
        ),
    stepIds.length === 0
      ? Promise.resolve({ rows: [] as { step_id: string; first_name: string | null; last_name: string | null; photo_url: string | null }[] })
      : ctx.ex.query<{ step_id: string; first_name: string | null; last_name: string | null; photo_url: string | null }>(
          `select st.id as step_id, c.first_name, c.last_name, c.photo_url /* jr:sequence_repondus */
             from outcomes o
             join actions a on a.id = o.action_id and a.organization_id = $1
             join sequence_steps st on st.id = a.step_id
             join enrollments e on e.id = a.enrollment_id
             join contacts c on c.id = e.contact_id
            where st.id = any($2::uuid[]) and o.type = 'replied'
            order by o.occurred_at asc`,
          [ctx.organisationId, stepIds],
        ),
  ]);

  const gabaritParFamille = new Map(gabaritsRes.rows.map((g) => [g.family_id, g]));
  const passesParEtape = new Map(passesRes.rows.map((p) => [p.step_id, p.n]));
  const repondusParEtape = new Map<string, { nom: string; photoUrl: string | null }[]>();
  for (const r of repondusRes.rows) {
    const liste = repondusParEtape.get(r.step_id) ?? [];
    liste.push({ nom: nomComplet(r.first_name, r.last_name), photoUrl: r.photo_url });
    repondusParEtape.set(r.step_id, liste);
  }

  const etapes: EtapeVue[] = etapesBrutes.map((e, index) => {
    const gabarit = e.template_parent_id ? gabaritParFamille.get(e.template_parent_id) : undefined;
    const repondus = repondusParEtape.get(e.id) ?? [];
    return {
      id: e.id,
      position: index + 1,
      canal: canalAffiche(e.channel),
      canalDetaille: e.channel as CanalEtape,
      titreCode: codeTitreEtape(e.channel, index, etapesBrutes.length),
      sujet: gabarit?.subject ?? null,
      corps: gabarit?.body ?? '',
      delaiHeures: e.delay_hours,
      passes: passesParEtape.get(e.id) ?? 0,
      repondusIci: { total: repondus.length, contacts: repondus.slice(0, MAX_AVATARS_REPONDUS) },
    };
  });

  return {
    sources: sourcesRes.rows.map((r) => ({ providerId: r.provider_id })),
    qualifies: qualifiesRes.rows[0]?.n ?? 0,
    etapes,
    finDeSequence: { termines: finRes.rows[0]?.n ?? 0 },
    listeSource,
    ordreFige: figeRes.rows[0]?.fige === true,
  };
}

// ---------------------------------------------------------------------------
// enregistrerVersionModele — versionnage partagé (étape ET bibliothèque)
// ---------------------------------------------------------------------------

/**
 * Canal porté par un `message_templates` — mêmes valeurs que `channel_kind`
 * en base (`supabase/migrations/20260817120000_init_schema.sql`).
 */
export type CanalModele = 'email' | 'linkedin_invite' | 'linkedin_message' | 'letter' | 'call';

export const schemaEnregistrerVersionModele = z.object({
  familyId: z.string().uuid().nullable().optional(),
  nom: z.string().min(1),
  canal: z.enum(['email', 'linkedin_invite', 'linkedin_message', 'letter', 'call']),
  locale: z.string().min(1),
  sujet: z.string().nullable().optional(),
  corps: z.string().min(1),
  nature: z.enum(['signal', 'list']),
  origin: z.enum(['library', 'step']).default('library'),
});

/**
 * Valide les variables du corps (C5 : refus à l'enregistrement d'une variable
 * inconnue), sinon lève `ErreurEntree` avec le détail au format `flatten()`
 * attendu par les façades (`formErrors`), pour qu'un message de validation
 * s'affiche comme n'importe quelle autre entrée invalide.
 */
/**
 * Refus codé `accroche_courrier` : une lettre n'a pas d'accroche écrite par le modèle (ni plafond de
 * longueur, ni garde adaptés au papier). `code` laisse l'écran traduire sans relire le texte.
 */
function refuserAccrocheCourrier(corps: string, canal: CanalModele): void {
  if (canal === 'letter' && utiliseAccroche(corps)) {
    throw new ErreurEntree({
      formErrors: ['L’accroche IA n’est pas disponible pour un courrier.'],
      fieldErrors: { corps: ['L’accroche IA n’est pas disponible pour un courrier.'] },
      code: 'accroche_courrier',
    });
  }
}

/**
 * Refus codé `accroche_test` : l'envoi de test inscrit l'adresse de l'opérateur (un contact « Test » sans poste ni
 * entreprise). L'accroche est écrite pour chaque personne : rien de réel à lui montrer, et l'inscrire ferait créer
 * une ligne d'accroche, voire payer un appel au modèle. L'aperçu montre où elle s'insère.
 */
async function refuserAccrocheTest(ctx: Contexte, etapeId: string): Promise<void> {
  const res = await ctx.ex.query<{ body: string; subject: string | null; name: string }>(
    `select t.body, t.subject, t.name /* jr:sequence_test_accroche */
       from sequence_steps st
       join message_templates t on t.organization_id = $2 and (t.id = st.template_parent_id or t.parent_id = st.template_parent_id)
      where st.id = $1 and t.is_active`,
    [etapeId, ctx.organisationId],
  );
  // L'objet d'un email se replie sur le nom du gabarit quand il est nul (comme à l'envoi).
  if (res.rows.some((t) => utiliseAccroche(t.body) || utiliseAccroche(t.subject ?? t.name))) {
    throw new ErreurEntree({
      formErrors: ['Le test ne peut pas montrer l’accroche IA : elle est écrite pour chaque personne.'],
      fieldErrors: {},
      code: 'accroche_test',
    });
  }
}

async function validerVariables(ctx: Contexte, corps: string, nature: CampaignNature): Promise<string> {
  const corpsNormalise = normalizeVariableSyntax(corps);
  const extraitsRes = await ctx.ex.query<{ name: string }>(
    `select name from message_snippets /* jr:sequence_extraits */ where organization_id = $1`,
    [ctx.organisationId],
  );
  const noms = extraitsRes.rows.map((r) => r.name);
  const problemes = validateTemplateVariables(corpsNormalise, nature, noms);
  if (problemes.length > 0) {
    throw new ErreurEntree({ formErrors: problemes.map((p) => p.message), fieldErrors: {} });
  }
  return corpsNormalise;
}

/**
 * Insère une nouvelle version d'un modèle (nouvelle lignée si `familyId` est
 * absent, sinon version suivante de la lignée pour cette langue — l'ancienne
 * version active est désactivée avant l'insertion, comme le faisait la RPC
 * `save_message_template_version`). N'ouvre PAS de transaction : l'appelant
 * l'entoure d'un `begin`/`commit` si son propre appel doit rester atomique
 * avec d'autres écritures (`enregistrerEtape`) ; `enregistrerVersionModele`
 * (export ci-dessous) le fait pour un appel autonome.
 */
async function inserVersionModele(
  ctx: Contexte,
  e: {
    familyId: string | null;
    nom: string;
    canal: CanalModele;
    locale: string;
    sujet: string | null;
    corps: string;
    origin: 'library' | 'step';
  },
): Promise<string> {
  if (!e.familyId) {
    const ins = await ctx.ex.query<{ id: string }>(
      `insert into message_templates /* jr:sequence_modele_creer */
         (organization_id, name, channel, locale, version, subject, body, is_active, origin, created_by)
       values ($1, $2, $3, $4, 1, $5, $6, true, $7, $8)
       returning id`,
      [ctx.organisationId, e.nom, e.canal, e.locale, e.sujet, e.corps, e.origin, ctx.utilisateurId],
    );
    return ins.rows[0]!.id;
  }

  const verRes = await ctx.ex.query<{ next: number }>(
    `select coalesce(max(version), 0) + 1 as next /* jr:sequence_modele_prochaine_version */
       from message_templates
      where coalesce(parent_id, id) = $1 and locale = $2 and organization_id = $3`,
    [e.familyId, e.locale, ctx.organisationId],
  );
  const prochaineVersion = verRes.rows[0]!.next;

  await ctx.ex.query(
    `update message_templates /* jr:sequence_modele_desactiver */
        set is_active = false
      where coalesce(parent_id, id) = $1 and locale = $2 and organization_id = $3 and is_active`,
    [e.familyId, e.locale, ctx.organisationId],
  );

  const ins = await ctx.ex.query<{ id: string }>(
    `insert into message_templates /* jr:sequence_modele_versionner */
       (organization_id, parent_id, name, channel, locale, version, subject, body, is_active, origin, created_by)
     values ($1, $2, $3, $4, $5, $6, $7, $8, true, $9, $10)
     returning id`,
    [ctx.organisationId, e.familyId, e.nom, e.canal, e.locale, prochaineVersion, e.sujet, e.corps, e.origin, ctx.utilisateurId],
  );
  return ins.rows[0]!.id;
}

/**
 * Façade autonome (bibliothèque, `templates.ts`, ET étape isolée,
 * `step-message.ts`) : mêmes garanties que la RPC `save_message_template_version`
 * qu'elle remplace (atomique, jamais un état sans version active entre deux
 * écritures), mais portée par `Contexte`/`pg` plutôt que par une fonction
 * SECURITY DEFINER dépendante de `auth.uid()` — indisponible hors d'une
 * requête Supabase authentifiée (donc jamais depuis le futur serveur MCP).
 */
export async function enregistrerVersionModele(ctx: Contexte, entree: unknown): Promise<{ id: string }> {
  exiger(ctx, 'admin');
  const e = valider(schemaEnregistrerVersionModele, entree);
  refuserAccrocheCourrier(e.corps, e.canal);
  const corpsNormalise = await validerVariables(ctx, e.corps, e.nature);

  // M10 (Mineur, revue finale du 14/09) : `inserVersionModele` filtre bien
  // par organisation pour le numéro de version et la désactivation (la
  // version créée reste chez nous), mais un `familyId` d'une autre
  // organisation n'était jamais rejeté — son `parent_id` traversait quand
  // même la frontière. Vérifié avant d'ouvrir la transaction.
  if (e.familyId) {
    const lignee = await ctx.ex.query<{ id: string }>(
      `select id from message_templates /* jr:sequence_modele_lignee */
        where id = $1 and organization_id = $2`,
      [e.familyId, ctx.organisationId],
    );
    if (lignee.rowCount === 0) throw new ErreurIntrouvable('Modèle');
  }

  const id = await dansUneTransaction(ctx.ex, (tx) =>
    inserVersionModele(
      { ...ctx, ex: tx },
      {
        familyId: e.familyId ?? null,
        nom: e.nom,
        canal: e.canal,
        locale: e.locale,
        sujet: e.canal === 'email' ? (e.sujet?.trim() ?? null) : null,
        corps: corpsNormalise,
        origin: e.origin,
      },
    ),
  );
  return { id };
}

// ---------------------------------------------------------------------------
// verserDansBibliotheque — retour 9.3 (promoteStepMessage)
// ---------------------------------------------------------------------------

export const schemaVerserDansBibliotheque = z.object({
  campagneId: z.string().uuid(),
  templateParentId: z.string().uuid(),
  nom: z.string().min(1),
});

/** Fait passer toute la lignée d'un message écrit dans une étape dans la bibliothèque (origin `step` -> `library`). */
export async function verserDansBibliotheque(ctx: Contexte, entree: unknown): Promise<void> {
  exiger(ctx, 'admin');
  const { templateParentId, nom } = valider(schemaVerserDansBibliotheque, entree);

  const res = await ctx.ex.query(
    `update message_templates /* jr:sequence_verser_bibliotheque */
        set origin = 'library', name = $1
      where organization_id = $2 and (id = $3 or parent_id = $3)`,
    [nom.trim(), ctx.organisationId, templateParentId],
  );
  if (res.rowCount === 0) throw new ErreurIntrouvable('Modèle');
}

// ---------------------------------------------------------------------------
// enregistrerEtape / supprimerEtape
// ---------------------------------------------------------------------------

export const schemaEnregistrerEtape = z
  .object({
    campagneId: z.string().uuid(),
    etapeId: z.string().uuid().optional(),
    /**
     * LinkedIn n'a pas d'objet (`sujet` facultatif) — un email en a toujours besoin, voir
     * `superRefine`. `linkedin` est la forme héritée des écrans d'avant l'ouverture de
     * l'invitation : elle vaut « message », et reste acceptée pour qu'un écran plus ancien que
     * le serveur ne se fasse pas refuser.
     */
    canal: z.enum(['email', 'linkedin', 'linkedin_invite', 'linkedin_message']).default('email'),
    sujet: z.string().max(200).optional(),
    /** Vide pour une invitation, qui part sans note — exigé partout ailleurs, voir `superRefine`. */
    corps: z.string().default(''),
    delaiHeures: z.number().int().min(0),
    position: z.number().int().min(1).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.canal === 'email' && !v.sujet?.trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sujet'], message: 'Un email a besoin d’un objet.' });
    }
    // Une note d'invitation ne serait pas transmise par l'envoi serveur : la refuser ici plutôt
    // que l'écrire pour la jeter plus tard, en silence, au moment du départ.
    if (v.canal === 'linkedin_invite' && v.corps.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['corps'],
        message: 'Une invitation part sans note : l’envoi serveur ne sait pas encore en transmettre une.',
      });
    }
    // `linkedin` seul ne dit pas s'il s'agit d'une invitation : son corps se juge dans
    // `enregistrerEtape`, une fois le canal réel connu.
    if (v.canal !== 'linkedin_invite' && v.canal !== 'linkedin' && !v.corps.trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['corps'], message: 'Le message ne peut pas être vide.' });
    }
  });

/**
 * Canal `channel_kind` réel d'une étape à écrire (R48). Les écrans distinguent désormais
 * l'invitation du message, et disent donc le canal en toutes lettres.
 *
 * `linkedin` est la forme héritée, émise par les écrans d'avant cette ouverture : elle ne sait pas
 * ce qu'elle veut, donc elle garde le canal déjà en base pour cette étape s'il y en a un, et vaut
 * « message » à la création. La garder évite qu'un écran resté en cache écrase une invitation
 * existante en message.
 */
function canalReelEtape(
  canalFormulaire: 'email' | 'linkedin' | 'linkedin_invite' | 'linkedin_message',
  canalExistant: string | undefined,
): CanalModele {
  if (canalFormulaire === 'email') return 'email';
  if (canalFormulaire === 'linkedin_invite' || canalFormulaire === 'linkedin_message') return canalFormulaire;
  if (canalExistant === 'linkedin_invite' || canalExistant === 'linkedin_message') return canalExistant;
  return 'linkedin_message';
}

interface LigneCampagneEtape {
  name: string;
  source_id: string | null;
  locale: string | null;
}

/**
 * Exportée pour `apps/web/app/actions/step-message.ts` (façade fine : le nom
 * du modèle reprend celui de la campagne).
 *
 * `campaigns` n'a PAS de colonne `locale` (tour de correction 2, R61 —
 * `column "locale" does not exist` en recette, transaction annulée avant la
 * moindre écriture) : seules `message_templates`/`accounts`/`contacts` en ont
 * une. La locale d'un message vient du réglage de l'organisation
 * (`organizations.default_locale`, `text not null default 'fr'`).
 */
export async function lireCampagnePourEtape(ctx: Contexte, campagneId: string): Promise<LigneCampagneEtape> {
  const res = await ctx.ex.query<LigneCampagneEtape>(
    `select c.name, c.source_id, o.default_locale as locale
       from campaigns c /* jr:sequence_etape_campagne_lire */
       join organizations o on o.id = c.organization_id
      where c.id = $1 and c.organization_id = $2`,
    [campagneId, ctx.organisationId],
  );
  const ligne = res.rows[0];
  if (!ligne) throw new ErreurIntrouvable('Campagne');
  return ligne;
}

/**
 * Crée (sans `etapeId`) ou réécrit (avec) une étape de la séquence, email ou
 * LinkedIn (R48 : la campagne réelle alterne les deux). Message et étape
 * s'écrivent dans une seule transaction : un message versionné sans son étape
 * à jour (ou l'inverse) laisserait la séquence dans un état incohérent
 * qu'aucun écran ne rattraperait.
 */
export async function enregistrerEtape(ctx: Contexte, entree: unknown): Promise<{ etapeId: string }> {
  exiger(ctx, 'admin');
  const e = valider(schemaEnregistrerEtape, entree);
  const campagne = await lireCampagnePourEtape(ctx, e.campagneId);
  const nature: CampaignNature = campagne.source_id ? 'signal' : 'list';
  const locale = campagne.locale ?? 'fr';

  let templateParentId: string | null = null;
  let canalExistant: string | undefined;
  if (e.etapeId) {
    const etapeRes = await ctx.ex.query<{ template_parent_id: string | null; channel: string }>(
      `select template_parent_id, channel from sequence_steps /* jr:sequence_etape_existante */
        where id = $1 and campaign_id = $2`,
      [e.etapeId, e.campagneId],
    );
    const etape = etapeRes.rows[0];
    if (!etape) throw new ErreurIntrouvable('Étape');
    templateParentId = etape.template_parent_id;
    canalExistant = etape.channel;
  }

  const canalReel = canalReelEtape(e.canal, canalExistant);
  // Une invitation part sans note : elle n'a aucun message, donc aucun modèle. Le `null` compte
  // autant que l'absence d'écriture — une étape qui passe de message à invitation DOIT perdre son
  // modèle, sinon l'ancien corps resterait accroché et la campagne refuserait de se lancer.
  const estInvitation = canalReel === 'linkedin_invite';
  // Le canal réel n'est connu qu'ici : le formulaire peut dire `linkedin` (forme héritée) sur une
  // étape qui est déjà une invitation. Sans ce contrôle, le corps saisi serait jeté en silence,
  // exactement ce que le rendu de la note corrigeait.
  if (estInvitation && e.corps.trim()) {
    throw new ErreurEntree({
      formErrors: [],
      fieldErrors: { corps: ['Une invitation part sans note : l’envoi serveur ne sait pas encore en transmettre une.'] },
    });
  }
  if (!estInvitation && !e.corps.trim()) {
    throw new ErreurEntree({ formErrors: [], fieldErrors: { corps: ['Le message ne peut pas être vide.'] } });
  }
  refuserAccrocheCourrier(e.corps, canalReel);
  const corpsNormalise = estInvitation ? '' : await validerVariables(ctx, e.corps, nature);

  const etapeId = await dansUneTransaction(ctx.ex, async (tx) => {
    const ctxTx = { ...ctx, ex: tx };
    const nouveauTemplateId = estInvitation
      ? null
      : await inserVersionModele(ctxTx, {
          familyId: templateParentId,
          nom: campagne.name,
          canal: canalReel,
          locale,
          sujet: e.canal === 'email' ? e.sujet!.trim() : null,
          corps: corpsNormalise,
          origin: 'step',
        });
    const templateFamilyId = estInvitation ? null : (templateParentId ?? nouveauTemplateId);

    if (e.etapeId) {
      // `e.position` ne s'applique qu'à la création (ordre d'insertion) : ce
      // tiroir n'a pas de réorganisation des étapes existantes (aucune flèche
      // haut/bas dans la maquette), une étape réécrite garde sa position.
      const upd = await tx.query<{ id: string }>(
        `update sequence_steps /* jr:sequence_etape_maj */
            set template_parent_id = $1, delay_hours = $2, channel = $3
          where id = $4 and campaign_id = $5
          returning id`,
        [templateFamilyId, e.delaiHeures, canalReel, e.etapeId, e.campagneId],
      );
      if (!upd.rows[0]) throw new ErreurIntrouvable('Étape');
      return upd.rows[0].id;
    }

    const posRes = await tx.query<{ n: number }>(
      `select coalesce(max(position), -1) + 1 as n /* jr:sequence_etape_position */
         from sequence_steps where campaign_id = $1`,
      [e.campagneId],
    );
    const positionSuivante = e.position !== undefined ? e.position - 1 : posRes.rows[0]!.n;
    const ins = await tx.query<{ id: string }>(
      `insert into sequence_steps /* jr:sequence_etape_creer */
         (campaign_id, position, channel, delay_hours, template_parent_id)
       values ($1, $2, $3, $4, $5)
       returning id`,
      [e.campagneId, positionSuivante, canalReel, e.delaiHeures, templateFamilyId],
    );
    return ins.rows[0]!.id;
  });

  await ecrireEvenementEtape(
    ctx,
    'step.saved',
    e.campagneId,
    e.etapeId ? 'Étape de séquence modifiée.' : 'Étape de séquence ajoutée.',
  );
  return { etapeId };
}

export const schemaSupprimerEtape = z.object({ campagneId: z.string().uuid(), etapeId: z.string().uuid() });

export const MSG_INVITATION_AVANT_MESSAGE =
  "Supprimez d'abord le message LinkedIn qui suit cette invitation : un message ne part jamais sans invitation.";

/**
 * Vrai si l'étape est une invitation LinkedIn suivie (plus loin dans la séquence) d'un message LinkedIn. Pur : l'écran
 * s'en sert pour désactiver le bouton « Supprimer », `supprimerEtape` applique la même règle en base.
 */
export function invitationSuivieDUnMessage(
  etapes: readonly { id: string; position: number; canalDetaille: CanalEtape }[],
  etapeId: string,
): boolean {
  const etape = etapes.find((e) => e.id === etapeId);
  if (!etape || etape.canalDetaille !== 'linkedin_invite') return false;
  return etapes.some((e) => e.canalDetaille === 'linkedin_message' && e.position > etape.position);
}

// Suppression d'une étape (#219). Chaque instruction est une constante exportée : le harnais pg-verify exécute celle
// de la production. Ordre des verrous : campagne, étape, inscriptions, actions de l'étape, file, actions.
export const SQL_SUPPRIMER_CAMPAGNE = `select id from campaigns /* jr:supprimer_etape_campagne */
  where id = $1 and organization_id = $2 for update`;
export const SQL_SUPPRIMER_ETAPE_LIRE = `select s.position, s.channel::text as channel,
       (select count(*)::int from sequence_steps o where o.campaign_id = s.campaign_id and o.position < s.position) as rang
  from sequence_steps s /* jr:supprimer_etape_lire */
 where s.id = $1 and s.campaign_id = $2 for update`;
export const SQL_SUPPRIMER_REGLE_INVITATION = `select ${SQL_ORDRE_FIGE} as fige,
       exists (select 1 from sequence_steps m where m.campaign_id = $1 and m.channel = 'linkedin_message' and m.position > $2) as message_apres
       /* jr:supprimer_etape_regle */`;
export const SQL_SUPPRIMER_VERROU_INSCRIPTIONS = `select id from enrollments /* jr:supprimer_etape_verrou_inscriptions */
  where campaign_id = $1 and organization_id = $2 order by id for no key update`;
/** 4 bis (§7.A) : verrou des actions de l'étape, instruction à part, pour que 5 et 6 prennent un instantané neuf. */
export const SQL_SUPPRIMER_VERROU_ACTIONS = `select id from actions /* jr:supprimer_etape_verrou_actions */
  where step_id = $1 and organization_id = $2 order by id for no key update`;
export const SQL_SUPPRIMER_FILE = `update linkedin_action_queue q set status = 'cancelled', error_code = 'etape_supprimee', updated_at = now()
  from actions a /* jr:supprimer_etape_file */
 where a.step_id = $1 and a.organization_id = $2 and q.action_id = a.id and q.organization_id = a.organization_id
   and q.status = 'pending'`;
export const SQL_SUPPRIMER_ANNULER_ACTIONS = `update actions a set status = 'cancelled', error = 'etape_supprimee' /* jr:supprimer_etape_actions */
 where a.step_id = $1 and a.organization_id = $2
   and a.status in ('scheduled', 'approved', 'pending_approval', 'blocked') and a.dispatched_at is null
   and case when a.channel in ('linkedin_invite', 'linkedin_message') then
         not exists (select 1 from linkedin_action_queue q where q.action_id = a.id and q.organization_id = a.organization_id
                      and (q.status in ('processing', 'sent') or (q.status = 'failed' and q.error_code = 'resultat_indetermine')))
         and (a.body_frozen_at is null
              or not exists (select 1 from linkedin_action_queue q where q.action_id = a.id
                              and q.organization_id = a.organization_id and q.status = 'pending'))
       else a.body_frozen_at is null end
 returning a.enrollment_id, a.idempotency_key, a.scheduled_for::text as quand`;
export const SQL_SUPPRIMER_DECALER = `update enrollments set current_step = current_step - 1 /* jr:supprimer_etape_decaler */
  where campaign_id = $1 and organization_id = $2 and current_step > $3`;
export const SQL_SUPPRIMER_REVEILLER = `update enrollments e set next_action_at = coalesce(v.quand, now()) /* jr:supprimer_etape_reveiller */
  from (select distinct on (id) id, quand from unnest($1::uuid[], $2::timestamptz[]) as t(id, quand) order by id, quand) v
 where e.id = v.id and e.organization_id = $3 and e.status = 'active' and e.next_action_at is null`;
export const SQL_SUPPRIMER_EN_VOL = `select e.id, max(a.dispatched_at) as dispatched_at
  from enrollments e join actions a on a.enrollment_id = e.id and a.organization_id = e.organization_id /* jr:supprimer_etape_en_vol */
 where e.campaign_id = $1 and e.organization_id = $2 and e.status = 'active' and e.next_action_at is null
   and e.current_step = $3 and a.step_id = $4 and a.status <> 'cancelled' and a.idempotency_key not like 'test:%'
   and not exists (select 1 from actions b where b.enrollment_id = e.id and b.organization_id = e.organization_id
                      and b.idempotency_key not like 'test:%'
                      and b.step_id = (select id from sequence_steps where campaign_id = $1 order by position offset $3 + 1 limit 1))
 group by e.id`;
export const SQL_SUPPRIMER_ETAPE_SUPPRIMER = `delete from sequence_steps /* jr:supprimer_etape_supprimer */ where id = $1 and campaign_id = $2`;
export const SQL_SUPPRIMER_DELAI_RANG = `select delay_hours from sequence_steps /* jr:supprimer_etape_delai */
  where campaign_id = $1 order by position asc offset $2 limit 1`;
export const SQL_SUPPRIMER_ECHEANCE_EN_VOL = `update enrollments set next_action_at = $3 /* jr:supprimer_etape_echeance */
  where id = $1 and organization_id = $2 and status = 'active' and next_action_at is null`;

/**
 * Supprime une étape SANS déplacer les contacts en cours (#219) : une transaction, FOR UPDATE sur la campagne (c'est ce
 * verrou qui bloque le tick, les pauses, les reprises). Les inscriptions au-delà de l'étape reculent d'un rang ; celles
 * dont la prochaine étape était la supprimée passent à la suivante, au créneau prévu pour la supprimée, et leur action
 * pas encore partie est annulée. Un 40P01 remonte tel quel (rien n'est écrit : la transaction est annulée).
 */
export async function supprimerEtape(ctx: Contexte, entree: unknown): Promise<void> {
  exiger(ctx, 'admin');
  const { campagneId, etapeId } = valider(schemaSupprimerEtape, entree);

  await dansUneTransaction(ctx.ex, async (tx) => {
    const org = ctx.organisationId;
    const camp = await tx.query<{ id: string }>(SQL_SUPPRIMER_CAMPAGNE, [campagneId, org]);
    if (!camp.rows[0]) throw new ErreurIntrouvable('Campagne');

    const lue = await tx.query<{ position: number; channel: string; rang: number }>(SQL_SUPPRIMER_ETAPE_LIRE, [etapeId, campagneId]);
    const etape = lue.rows[0];
    if (!etape) throw new ErreurIntrouvable('Étape');
    const k = etape.rang;

    const regle = await tx.query<{ fige: boolean; message_apres: boolean }>(SQL_SUPPRIMER_REGLE_INVITATION, [campagneId, etape.position]);
    if (regle.rows[0]?.fige && etape.channel === 'linkedin_invite' && regle.rows[0].message_apres) {
      throw new ErreurConflit(MSG_INVITATION_AVANT_MESSAGE);
    }

    await tx.query(SQL_SUPPRIMER_VERROU_INSCRIPTIONS, [campagneId, org]);
    await tx.query(SQL_SUPPRIMER_VERROU_ACTIONS, [etapeId, org]);
    await tx.query(SQL_SUPPRIMER_FILE, [etapeId, org]);
    const annulees = await tx.query<{ enrollment_id: string; idempotency_key: string; quand: string | null }>(
      SQL_SUPPRIMER_ANNULER_ACTIONS,
      [etapeId, org],
    );
    // Passe 2 : lignes enfilées pendant 5-6.
    await tx.query(SQL_SUPPRIMER_FILE, [etapeId, org]);

    await tx.query(SQL_SUPPRIMER_DECALER, [campagneId, org, k]);

    const reveil = annulees.rows.filter((r) => !r.idempotency_key.startsWith('test:'));
    if (reveil.length > 0) {
      await tx.query(SQL_SUPPRIMER_REVEILLER, [reveil.map((r) => r.enrollment_id), reveil.map((r) => r.quand), org]);
    }

    const enVol = await tx.query<{ id: string; dispatched_at: Date | null }>(SQL_SUPPRIMER_EN_VOL, [campagneId, org, k, etapeId]);

    const del = await tx.query(SQL_SUPPRIMER_ETAPE_SUPPRIMER, [etapeId, campagneId]);
    if (del.rowCount === 0) throw new ErreurIntrouvable('Étape');

    if (enVol.rows.length > 0) {
      const suivante = await tx.query<{ delay_hours: number | null }>(SQL_SUPPRIMER_DELAI_RANG, [campagneId, k]);
      const delai = suivante.rows[0] ? (suivante.rows[0].delay_hours ?? 0) : null;
      const maintenant = Date.now();
      for (const ligne of enVol.rows) {
        const depart = ligne.dispatched_at ? new Date(ligne.dispatched_at).getTime() : maintenant;
        const echeance = echeanceEtapeSuivante(depart, ligne.id, delai) ?? maintenant;
        await tx.query(SQL_SUPPRIMER_ECHEANCE_EN_VOL, [ligne.id, org, new Date(echeance).toISOString()]);
      }
    }
  });

  await ecrireEvenementEtape(ctx, 'step.deleted', campagneId, 'Étape de séquence supprimée.');
}

export const schemaDeplacerEtape = z.object({
  campagneId: z.string().uuid(),
  etapeId: z.string().uuid(),
  sens: z.enum(['haut', 'bas']),
});

/**
 * Monte ou descend une étape en l'échangeant avec sa voisine (par rang : les `position` peuvent avoir des
 * trous). Seul l'échange de `position` voyage : délai, canal et message restent attachés à leur étape.
 *
 * Refus porté ICI, pas seulement par l'écran : dès que la campagne est active, a été lancée ou a une action réelle, le
 * worker repère l'étape d'une personne par son rang (`order by position offset current_step`), donc
 * réordonner déplacerait les contacts en cours (voir `SQL_ORDRE_FIGE`). Le verrou de la campagne sérialise deux déplacements entre eux ; ce qui ferme la course avec
 * les producteurs d'inscriptions (import CSV, ajout de liste, envoi de test, tick du worker), qui ne prennent pas
 * ce verrou, est la clé étrangère `enrollments.campaign_id -> campaigns` : son contrôle prend un FOR KEY SHARE sur
 * la campagne, en conflit avec ce FOR UPDATE. Ne jamais le remplacer par FOR NO KEY UPDATE, sinon la course rouvre.
 * Contrainte unique `(campaign_id, position)` non déférable : échange par position temporaire (-1),
 * comme `app.move_sequence_step`.
 */
export async function deplacerEtape(ctx: Contexte, entree: unknown): Promise<void> {
  exiger(ctx, 'admin');
  const { campagneId, etapeId, sens } = valider(schemaDeplacerEtape, entree);

  const deplacee = await dansUneTransaction(ctx.ex, async (tx) => {
    const camp = await tx.query<{ id: string }>(
      `select id from campaigns /* jr:sequence_deplacer_verrou */
        where id = $1 and organization_id = $2 for update`,
      [campagneId, ctx.organisationId],
    );
    if (!camp.rows[0]) throw new ErreurIntrouvable('Campagne');

    const figee = await tx.query<{ fige: boolean }>(
      `select ${SQL_ORDRE_FIGE} as fige /* jr:sequence_deplacer_inscrits */`,
      [campagneId],
    );
    if (figee.rows[0]?.fige) {
      throw new ErreurConflit("L'ordre de la séquence est figé : la campagne a commencé.");
    }

    const etapeRes = await tx.query<{ position: number; channel: string }>(
      `select position, channel from sequence_steps /* jr:sequence_deplacer_etape */
        where id = $1 and campaign_id = $2 and channel::text = any($3::text[])`,
      [etapeId, campagneId, [...CANAUX_AFFICHES]],
    );
    const etape = etapeRes.rows[0];
    if (!etape) throw new ErreurIntrouvable('Étape');

    const voisineRes = await tx.query<{ id: string; position: number; channel: string }>(
      sens === 'haut'
        ? `select id, position, channel from sequence_steps /* jr:sequence_deplacer_voisine_haut */
            where campaign_id = $1 and position < $2 and channel::text = any($3::text[])
            order by position desc limit 1`
        : `select id, position, channel from sequence_steps /* jr:sequence_deplacer_voisine_bas */
            where campaign_id = $1 and position > $2 and channel::text = any($3::text[])
            order by position asc limit 1`,
      [campagneId, etape.position, [...CANAUX_AFFICHES]],
    );
    const voisine = voisineRes.rows[0];
    if (!voisine) return false; // déjà en bout de séquence

    // Une invitation LinkedIn précède toujours le message qui la suit : après l'échange, un message
    // LinkedIn ne doit pas se retrouver juste devant une invitation.
    const [avant, apres] = sens === 'haut' ? [etape, voisine] : [voisine, etape];
    if (avant.channel === 'linkedin_message' && apres.channel === 'linkedin_invite') {
      throw new ErreurConflit("Un message LinkedIn ne peut pas passer avant l'invitation qui le précède.");
    }

    await tx.query(`update sequence_steps /* jr:sequence_deplacer_temp */ set position = -1 where id = $1`, [etapeId]);
    await tx.query(`update sequence_steps /* jr:sequence_deplacer_voisine */ set position = $2 where id = $1`, [
      voisine.id,
      etape.position,
    ]);
    await tx.query(`update sequence_steps /* jr:sequence_deplacer_etape_pos */ set position = $2 where id = $1`, [
      etapeId,
      voisine.position,
    ]);
    return true;
  });

  if (deplacee) await ecrireEvenementEtape(ctx, 'step.moved', campagneId, 'Étape de séquence déplacée.');
}

async function ecrireEvenementEtape(
  ctx: Contexte,
  action: 'step.saved' | 'step.deleted' | 'step.moved' | 'step.test_sent',
  campagneId: string,
  libelle: string,
): Promise<void> {
  try {
    await ecrireEvenement(ctx.ex, {
      organisationId: ctx.organisationId,
      entityType: 'campaign',
      entityId: campagneId,
      action,
      diff: { libelle, campagneId },
      actorId: ctx.utilisateurId,
    });
  } catch (err) {
    console.warn(`[journal] ${action}`, err);
  }
}

// ---------------------------------------------------------------------------
// colonnesDeListeCampagne (T29, partie A)
// ---------------------------------------------------------------------------

export const schemaColonnesDeListeCampagne = z.object({ campagneId: z.string().uuid() });

interface LigneRawRowListe {
  readonly raw_row: Record<string, unknown> | null;
}

/** Échantillon maximum de `list_members` lu pour découvrir les colonnes disponibles — les plus récentes d'abord. */
const MAX_LIGNES_ECHANTILLON_LISTE = 200;

/**
 * Noms de variables `liste_<colonne>` (déjà préfixées) disponibles pour une
 * campagne — celles que le tiroir d'étape (`TiroirEtape.tsx`) propose à
 * l'insertion, et que l'aperçu fictif (`apercuEtape`) sait rendre en espace
 * réservé plutôt qu'en variable manquante.
 *
 * Source : un échantillon (au plus `MAX_LIGNES_ECHANTILLON_LISTE`, les plus
 * récentes) des `list_members.raw_row` des listes reliées à la campagne —
 * celle de chaque inscription (`enrollments.list_id`) ET celle de la
 * campagne elle-même (`campaigns.list_id`, campagne alimentée directement par
 * une liste). Clés normalisées par `normalizeListColumnName` (même règle que
 * `construireValeursContact`/`validateTemplateVariables`), clés qui
 * normalisent vers une chaîne vide ignorées, dédoublonnées, dans l'ordre de
 * première apparition. Sans liste reliée : `[]`.
 *
 * `c.organization_id = $2` (tour de correction 1, Bloquant de la relecture) :
 * ce pool n'a pas de RLS (rôle service, `apps/web/lib/contexte.ts`) — sans ce
 * garde, une campagne d'une autre organisation aurait rendu les noms de
 * colonnes de SA liste importée. Même modèle qu'`apercuEtape`/`lireSequence`.
 * Posé comme un `exists` PUR (rien d'autre n'en dépend) : une campagne hors
 * organisation, ou inexistante, rend simplement `[]` — acceptable pour une
 * fonction de suggestions (le seul appelant écran, `sequence/page.tsx`, tourne
 * de toute façon en parallèle de `lireSequence`, qui rejette déjà pour ce cas ;
 * un futur appel MCP direct reçoit une liste vide plutôt qu'une exception qui
 * confirmerait l'existence d'une campagne hors de sa portée).
 */
export async function colonnesDeListeCampagne(ctx: Contexte, entree: unknown): Promise<string[]> {
  exiger(ctx, 'viewer');
  const { campagneId } = valider(schemaColonnesDeListeCampagne, entree);

  const res = await ctx.ex.query<LigneRawRowListe>(
    `select lm.raw_row /* jr:sequence_colonnes_liste */
       from list_members lm
      where exists (
              select 1 from campaigns c where c.id = $1 and c.organization_id = $2
            )
        and lm.list_id in (
          select distinct list_id from (
            select list_id from enrollments where campaign_id = $1 and list_id is not null
            union
            select list_id from campaigns where id = $1 and list_id is not null
          ) x
        )
      order by lm.added_at desc
      limit ${MAX_LIGNES_ECHANTILLON_LISTE}`,
    [campagneId, ctx.organisationId],
  );

  const vues = new Set<string>();
  const colonnes: string[] = [];
  for (const ligne of res.rows) {
    if (!ligne.raw_row) continue;
    for (const cle of Object.keys(ligne.raw_row)) {
      const colonne = normalizeListColumnName(cle);
      if (!colonne) continue;
      const variable = `liste_${colonne}`;
      if (vues.has(variable)) continue;
      vues.add(variable);
      colonnes.push(variable);
    }
  }
  return colonnes;
}

// ---------------------------------------------------------------------------
// variablesDeLaCampagne : ce que le sélecteur de variables a besoin de savoir
// ---------------------------------------------------------------------------

export const schemaVariablesDeLaCampagne = z.object({ campagneId: z.string().uuid() });

export interface VariablesDeLaCampagne {
  /** Même règle que `enregistrerEtape` : une campagne reliée à une source est de signal, sinon de liste. */
  readonly nature: CampaignNature;
  /** Au moins une source dont les signaux portent une fiche de post : les variables `post_*` ont alors un sens. */
  readonly aSourceDePost: boolean;
}

/**
 * Nature de la campagne et présence d'une source de post, pour que `TiroirEtape` et le reste du
 * sélecteur ne proposent que ce que l'enregistrement acceptera, et les variables de post que
 * lorsqu'elles se résoudront. Campagne hors organisation ou inconnue : `ErreurIntrouvable`.
 */
export async function variablesDeLaCampagne(ctx: Contexte, entree: unknown): Promise<VariablesDeLaCampagne> {
  exiger(ctx, 'viewer');
  const { campagneId } = valider(schemaVariablesDeLaCampagne, entree);
  const campagne = await lireCampagnePourEtape(ctx, campagneId);
  const res = await ctx.ex.query<{ present: boolean }>(
    `select exists (
              select 1 from campaign_sources cs join sources so on so.id = cs.source_id /* jr:sequence_source_de_post */
               where cs.campaign_id = $1 and so.organization_id = $2
                 and so.config->>'sourceType' = any($3::text[])
            ) as present`,
    [campagneId, ctx.organisationId, TYPES_SOURCES_DE_POST],
  );
  return { nature: campagne.source_id ? 'signal' : 'list', aSourceDePost: res.rows[0]?.present === true };
}

// ---------------------------------------------------------------------------
// apercuEtape
// ---------------------------------------------------------------------------

export const schemaApercuEtape = z.object({
  etapeId: z.string().uuid(),
  contactId: z.string().uuid().optional(),
  /** Libellé (traduit par l'écran) affiché à la place de `{{accroche_ia}}`, qui n'existe pas avant l'écriture. */
  libelleAccroche: z.string().max(200).optional(),
});

/**
 * Contact fictif de rendu (aucune personne réelle) utilisé quand aucun
 * `contactId` réel n'est fourni — l'écran n'a aujourd'hui aucun sélecteur de
 * contact, donc c'est le cas normal de l'aperçu du tiroir.
 */
const VALEURS_CONTACT_FICTIF: Readonly<Record<string, string>> = {
  prenom: 'Claire',
  salutation: 'Bonjour Claire',
  nom: 'Moreau',
  poste: 'Directrice commerciale',
  entreprise: 'Néolia',
  ville: 'Nantes',
  effectif: '48',
  persona_angle: 'directeur commercial',
  signal_titre: 'Recrute un responsable grands comptes',
  signal_zone: 'Pays de la Loire',
  lien_offre: 'https://exemple.fr/offres/12345',
  contexte: 'Fait partie de la liste « Prospects qualifiés ».',
  site: 'neolia.example',
  departement: '44',
  pays: 'France',
  signal_date: '12 septembre 2026',
  signal_mois: 'septembre',
  post_auteur: 'Ana Test',
  post_sujet: 'le recrutement des commerciaux',
  post_url: 'https://exemple.fr/posts/12345',
  post_date: '8 octobre 2026',
};

export interface ApercuEtape {
  readonly sujet: string;
  readonly corps: string;
  /** `renderTemplate(...).missing` de l'objet et du corps, dédoublonnées — même mécanique qu'`apercuEnvoi` (`file-du-jour.ts`, C5). */
  readonly variablesManquantes: string[];
}

export async function apercuEtape(ctx: Contexte, entree: unknown): Promise<ApercuEtape> {
  exiger(ctx, 'viewer');
  const { etapeId, contactId, libelleAccroche } = valider(schemaApercuEtape, entree);

  const etapeRes = await ctx.ex.query<{ campaign_id: string; template_parent_id: string | null }>(
    `select st.campaign_id, st.template_parent_id /* jr:sequence_apercu_etape */
       from sequence_steps st join campaigns c on c.id = st.campaign_id
      where st.id = $1 and c.organization_id = $2`,
    [etapeId, ctx.organisationId],
  );
  const etape = etapeRes.rows[0];
  if (!etape) throw new ErreurIntrouvable('Étape');

  if (!etape.template_parent_id) return { sujet: '', corps: '', variablesManquantes: [] };

  const gabaritRes = await ctx.ex.query<{ subject: string | null; body: string }>(
    `select subject, body from message_templates /* jr:sequence_apercu_gabarit */
      where (id = $1 or parent_id = $1) and is_active
      order by version desc
      limit 1`,
    [etape.template_parent_id],
  );
  const gabarit = gabaritRes.rows[0];
  if (!gabarit) return { sujet: '', corps: '', variablesManquantes: [] };

  let valeurs: Record<string, string | undefined> = VALEURS_CONTACT_FICTIF;
  if (contactId) {
    const contact = await lireValeursContact(ctx.ex, ctx.organisationId, contactId, etape.campaign_id);
    valeurs = contact?.valeurs ?? {};
  } else {
    // Le contact fictif ne connaît aucune colonne de liste importée. Une
    // variable liste_<colonne> QUE LA CAMPAGNE POSSÈDE s'affiche en espace
    // réservé (`{{liste_poste}}` → `[poste]`) plutôt que manquante — sinon
    // l'opérateur croirait la variable cassée alors qu'elle se résoudra pour
    // un contact réel (`lireValeursContact` fait alors le vrai travail).
    // Une variable liste_ que la campagne ne possède PAS reste manquante.
    const colonnesListe = await colonnesDeListeCampagne(ctx, { campagneId: etape.campaign_id });
    if (colonnesListe.length > 0) {
      const placeholders = Object.fromEntries(
        colonnesListe.map((variable) => [variable, `[${variable.slice('liste_'.length)}]`]),
      );
      valeurs = { ...VALEURS_CONTACT_FICTIF, ...placeholders };
    }
  }

  // L'accroche n'existe qu'une fois écrite : l'aperçu montre le libellé fourni par l'écran, sauf si
  // le contact réel en porte déjà une.
  if (libelleAccroche && !valeurs.accroche_ia) valeurs = { ...valeurs, accroche_ia: libelleAccroche };

  const renduObjet = renderTemplate(gabarit.subject ?? '', valeurs);
  const renduCorps = renderTemplate(gabarit.body, valeurs);

  return {
    sujet: renduObjet.text,
    corps: renduCorps.text,
    variablesManquantes: [...new Set([...renduObjet.missing, ...renduCorps.missing])],
  };
}

// ---------------------------------------------------------------------------
// envoyerTest
// ---------------------------------------------------------------------------

export const schemaEtapeId = z.object({ etapeId: z.string().uuid() });

interface LigneEtapePourTest {
  campaign_id: string;
  entry_rules: unknown;
}

function boiteIdsDeEntryRules(entryRules: unknown): string[] | undefined {
  const v = (entryRules as { boiteIds?: unknown } | null)?.boiteIds;
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;
}

/**
 * Inscrit le contact de test de l'ORGANISATION (un seul, partagé entre
 * campagnes — adresse de l'opérateur, `auth.users.email`) à cette étape et
 * crée une action `scheduled` immédiate : le worker l'envoie par le chemin
 * normal (`rejouerActionsEmailEnAttente`, `apps/worker/src/traitements.ts`),
 * cette fonction n'appelle jamais SalesBlink elle-même.
 *
 * Une seule inscription « vivante » par contact est permise en base
 * (`enrollments_one_active_uidx`) : si le contact de test est déjà inscrit
 * ailleurs, cette inscription est arrêtée avant d'en (re)créer une pour CETTE
 * campagne — le contact de test change de campagne à chaque nouveau test,
 * jamais engagé dans deux à la fois.
 */
export async function envoyerTest(ctx: Contexte, entree: unknown): Promise<void> {
  exiger(ctx, 'operator');
  const { etapeId } = valider(schemaEtapeId, entree);
  if (!ctx.utilisateurId) throw new ErreurIntrouvable('Utilisateur');

  const etapeRes = await ctx.ex.query<LigneEtapePourTest>(
    `select st.campaign_id, c.entry_rules /* jr:sequence_test_etape */
       from sequence_steps st join campaigns c on c.id = st.campaign_id
      where st.id = $1 and c.organization_id = $2 and st.channel = 'email'`,
    [etapeId, ctx.organisationId],
  );
  const etape = etapeRes.rows[0];
  if (!etape) throw new ErreurIntrouvable('Étape email');
  await refuserAccrocheTest(ctx, etapeId);

  const userRes = await ctx.ex.query<{ email: string | null }>(
    `select email from auth.users /* jr:sequence_test_utilisateur */ where id = $1`,
    [ctx.utilisateurId],
  );
  const email = userRes.rows[0]?.email;
  if (!email) throw new ErreurIntrouvable('Adresse de l’opérateur');

  const boiteIds = boiteIdsDeEntryRules(etape.entry_rules);
  const senderRes = await ctx.ex.query<{ id: string }>(
    `select id from senders /* jr:sequence_test_expediteur */
      where organization_id = $1 and kind = 'email' and is_active
        and ($2::uuid[] is null or id = any($2::uuid[]))
      order by identity
      limit 1`,
    [ctx.organisationId, boiteIds ?? null],
  );
  const senderId = senderRes.rows[0]?.id;
  if (!senderId) throw new ErreurIntrouvable('Expéditeur actif');

  // Contact de test : créé au besoin, `do_not_contact` levé pour lui seul —
  // c'est l'adresse de l'opérateur, jamais une adresse à protéger d'un envoi.
  const contactRes = await ctx.ex.query<{ id: string }>(
    `insert into contacts (organization_id, email, first_name, status) /* jr:sequence_test_contact */
     values ($1, $2, 'Test', 'active')
     on conflict (organization_id, lower(email)) do update set status = 'active'
     returning id`,
    [ctx.organisationId, email],
  );
  const contactId = contactRes.rows[0]!.id;

  // Arrête toute autre inscription vivante de ce contact (une seule autorisée en base).
  await ctx.ex.query(
    `update enrollments /* jr:sequence_test_arreter_ailleurs */
        set status = 'stopped', stop_reason = 'test_contact_reassigned', ended_at = now()
      where contact_id = $1 and campaign_id <> $2 and status in ('active', 'paused', 'paused_absence')`,
    [contactId, etape.campaign_id],
  );

  const enrollmentExistant = await ctx.ex.query<{ id: string }>(
    `select id from enrollments /* jr:sequence_test_inscription_existante */
      where campaign_id = $1 and contact_id = $2
      order by started_at desc
      limit 1`,
    [etape.campaign_id, contactId],
  );
  let enrollmentId: string;
  if (enrollmentExistant.rows[0]) {
    enrollmentId = enrollmentExistant.rows[0].id;
    await ctx.ex.query(
      `update enrollments /* jr:sequence_test_reactiver */
          set status = 'active', ended_at = null, stop_reason = null, resume_at = null
        where id = $1`,
      [enrollmentId],
    );
  } else {
    const ins = await ctx.ex.query<{ id: string }>(
      `insert into enrollments (organization_id, campaign_id, contact_id, status, current_step, started_at) /* jr:sequence_test_inscrire */
       values ($1, $2, $3, 'active', 0, now())
       returning id`,
      [ctx.organisationId, etape.campaign_id, contactId],
    );
    enrollmentId = ins.rows[0]!.id;
  }

  await ctx.ex.query(
    `insert into actions /* jr:sequence_test_action */
       (organization_id, enrollment_id, step_id, channel, status, sender_id, scheduled_for, dispatch_after, payload, idempotency_key)
     values ($1, $2, $3, 'email', 'scheduled', $4, now(), now(), $5::jsonb, $6)`,
    [
      ctx.organisationId,
      enrollmentId,
      etapeId,
      senderId,
      JSON.stringify({ email }),
      `test:${etapeId}:${contactId}:${Date.now()}`,
    ],
  );

  await ecrireEvenementEtape(ctx, 'step.test_sent', etape.campaign_id, 'Test envoyé pour une étape de séquence.');
}

// ---------------------------------------------------------------------------
// reprendreInscription (T29, partie B — R93)
// ---------------------------------------------------------------------------

export const schemaReprendreInscription = z.object({ inscriptionId: z.string().uuid() });

interface LigneInscriptionAvant {
  contact_id: string | null;
  campaign_id: string;
  current_step: number;
  status: string;
}

interface LigneInscriptionReprise {
  contact_id: string | null;
  campaign_id: string;
}

export async function ecrireEvenementReprise(
  ctx: Contexte,
  contactId: string | null,
  campagneId: string,
  libelle: string = 'Inscription reprise.',
): Promise<void> {
  try {
    await ecrireEvenement(ctx.ex, {
      organisationId: ctx.organisationId,
      entityType: 'contact',
      entityId: contactId,
      action: 'enrollment_resumed',
      diff: { libelle, campagneId },
      actorId: ctx.utilisateurId,
    });
  } catch (err) {
    console.warn('[journal] enrollment_resumed', err);
  }
}

/**
 * Reprend une inscription en pause (`paused`/`paused_absence`, R93) : remet
 * l'inscription `active` et, si une action bloquée existe pour l'étape
 * courante, la REJOUE VRAIMENT — `mettreInscriptionEnPause` (worker) a ramené
 * `current_step` sur elle, mais l'action de cette étape existe déjà
 * (`blocked`/`failed`, clé d'idempotence `actionIdempotencyKey(enrollmentId,
 * stepId)`) : sans la remettre `scheduled` explicitement, le tick ne
 * réinsérerait jamais une action dont la clé est déjà prise (`on conflict
 * (idempotency_key) do nothing`), et l'inscription n'avancerait plus jamais.
 * Étendu à `block_reason` (une action peut aussi être `blocked`, pas
 * seulement `failed`) ; le balayage `rejouerActionsEmailEnAttente` (worker)
 * reprend ensuite l'action `scheduled`. Le gestionnaire d'envoi
 * (`apps/worker/src/handlers/email-salesblink.ts`) revérifie lui-même la
 * délivrabilité avant de pousser — une action `email_gate` remise `scheduled`
 * ici ne part donc pas forcément si l'adresse est toujours invalide.
 *
 * Étape courante par RANG ORDINAL, pas par égalité de `position` (tour de
 * correction 1, Important de la relecture) : partout ailleurs, `current_step`
 * est traité comme un INDEX de tableau — `composeTick`
 * (`packages/core/src/sequencer/tick.ts`) fait `steps[currentStep]` sur un
 * tableau construit par `order by position asc`. Les deux ne coïncident que
 * si les `position` d'une campagne sont contiguës 0..N-1, ce que
 * `supprimerEtape` (plus haut dans ce fichier) ne garantit pas — elle ne
 * renumérote jamais les étapes restantes. `order by position asc offset $2
 * limit 1` reproduit exactement `rows[current_step]` après le même tri,
 * quelle que soit la contiguïté des `position`.
 *
 * **L'échéance de l'inscription (`next_action_at`) et le rejeu de l'action ne
 * visent JAMAIS la même étape** (revue transversale, lot 2 — le défaut le
 * plus grave qu'elle ait trouvé) : avant ce correctif, les deux s'appliquaient
 * systématiquement, sans savoir si un rejeu allait réellement avoir lieu.
 * Conséquence : au départ réel de l'action rejouée, `poserEcheanceApresDepart`
 * (`sequencer/echeance.ts`, appelé par le gestionnaire d'envoi) refuse
 * d'écrire l'échéance suivante — sa garde exige `next_action_at is null`,
 * déjà pris par la pose d'ici — et le tick suivant, en tentant de recomposer
 * la MÊME étape, bute sur la clé d'idempotence déjà prise et n'avance plus
 * jamais l'inscription : elle revient en boucle, sans qu'aucune trace ne le
 * signale. Décidé donc AVANT d'écrire quoi que ce soit (`ligneBloquee`) :
 * - une action bloquée/en échec existe pour cette étape, sans preuve d'envoi
 *   → elle est rejouée, `next_action_at` reste `null` (le départ réel de
 *   cette action posera lui-même l'échéance suivante) ;
 * - sinon (cas normal, ou l'action bloquée porte déjà une preuve d'envoi —
 *   garde M3, aucun rejeu) → l'échéance se pose ici, comme avant, rien
 *   d'autre n'ira jamais la poser pour cette inscription.
 *
 * L'INSTANT lui-même (posé sur `next_action_at` OU sur `scheduled_for` du
 * rejeu, jamais les deux) distingue les deux motifs de pause (F10) : `paused`
 * (blocage : gate, expéditeur indisponible, échec d'envoi...) reprend `now()`,
 * l'opérateur qui clique « Reprendre » attend un redémarrage immédiat, c'est
 * précisément le geste qu'il vient de faire ; `paused_absence` (réponse
 * d'absence automatique) reprend `now() + le délai de l'étape` — action
 * bloquée ou non, RIEN ne part le jour même (revue transversale, défaut 2 :
 * remettre l'action bloquée à `scheduled_for = now()` contredisait cette
 * règle produit) : le délai entre deux mails ne court pas pendant l'absence,
 * il repart entièrement au retour, jamais « tout de suite » (le pire moment,
 * une boîte pleine le jour du retour de vacances). Même calcul que le départ
 * réel d'un envoi (`echeanceEtapeSuivante`, partagée avec
 * `poserEcheanceApresDepart`, `sequencer/echeance.ts`), ici depuis l'instant
 * de la reprise plutôt qu'un `dispatched_at`. Le traitement automatique d'une
 * absence échue applique la même règle depuis `resume_at` plutôt que `now`
 * (`reprendreAbsencesEchues`, `apps/worker/src/handlers/sequence.ts`).
 */
export async function reprendreInscription(ctx: Contexte, entree: unknown): Promise<void> {
  exiger(ctx, 'operator');
  const { inscriptionId } = valider(schemaReprendreInscription, entree);

  // Verrou de séquence (#219) : `current_step` et l'étape courante sont lus SOUS le verrou, dans une transaction,
  // pour qu'une suppression d'étape concurrente ne puisse pas décaler le rang entre la lecture et l'écriture.
  const { ligne, libelle } = await dansUneTransaction(ctx.ex, async (tx) => {
    const campagne = await tx.query<{ campaign_id: string }>(
      `select campaign_id from enrollments /* jr:reprendre_campagne */ where id = $1 and organization_id = $2`,
      [inscriptionId, ctx.organisationId],
    );
    const campagneId = campagne.rows[0]?.campaign_id;
    if (!campagneId) throw new ErreurIntrouvable('Inscription en pause');
    if (!(await verrouillerSequence(tx, campagneId, ctx.organisationId))) throw new ErreurIntrouvable('Inscription en pause');

    const avant = await tx.query<LigneInscriptionAvant>(
      `select contact_id, campaign_id, current_step, status from enrollments /* jr:reprendre_lecture */
        where id = $1 and organization_id = $2 and status in ('paused', 'paused_absence')`,
      [inscriptionId, ctx.organisationId],
    );
    const ligneAvant = avant.rows[0];
    if (!ligneAvant) throw new ErreurIntrouvable('Inscription en pause');

    // Étape EN ATTENTE : le rang stocké par une inscription en pause, qu'elle
    // soit bloquée sur l'action de cette étape (`paused`) ou qu'elle n'ait
    // encore rien émis pour elle (`paused_absence`, l'étape précédente est déjà
    // partie). Même requête, réutilisée plus bas pour rejouer l'action bloquée
    // ET pour le délai d'une reprise d'absence.
    const etapeRes = await tx.query<{ id: string; delay_hours: number | null }>(
      `select id, delay_hours from sequence_steps /* jr:reprendre_etape */
        where campaign_id = $1
        order by position asc
        offset $2
        limit 1`,
      [ligneAvant.campaign_id, ligneAvant.current_step],
    );
    const etape = etapeRes.rows[0];
    const etapeId = etape?.id;

    // Instant de reprise de CETTE étape — repli sur `Date.now()` si l'étape
    // n'existe plus (séquence modifiée pendant l'absence) : jamais laisser
    // `next_action_at` sans valeur, une inscription `active` sans échéance ne
    // serait plus jamais reprise par le tick. Sert aux DEUX issues possibles
    // ci-dessous (poser l'échéance de l'inscription, ou le `scheduled_for` du
    // rejeu) : même formule, seule sa cible change (voir docstring).
    const instantDeReprise =
      ligneAvant.status === 'paused_absence'
        ? (echeanceEtapeSuivante(Date.now(), inscriptionId, etape?.delay_hours ?? null) ?? Date.now())
        : Date.now();

    // Une action bloquée/en échec existe-t-elle pour cette étape ? Décidé ICI,
    // avant d'écrire quoi que ce soit (voir docstring, « L'échéance… et le
    // rejeu… ne visent JAMAIS la même étape »).
    let ligneBloquee: { id: string; deja_envoyee: boolean } | undefined;
    if (etapeId) {
      const bloquee = await tx.query<{ id: string; deja_envoyee: boolean }>(
        `select id,
                ((payload ->> 'message_id') is not null
                 or exists (
                   select 1 from linkedin_action_queue q
                    where q.action_id = actions.id and q.organization_id = actions.organization_id
                      and (q.status = 'sent' or (q.status = 'failed' and q.error_code = 'resultat_indetermine'))
                 )) as deja_envoyee /* jr:reprendre_verif_envoi */
           from actions
          where idempotency_key = $1 and organization_id = $2 and status in ('blocked', 'failed')`,
        [actionIdempotencyKey(inscriptionId, etapeId), ctx.organisationId],
      );
      ligneBloquee = bloquee.rows[0];
    }

    // M3 (Mineur, revue finale du 14/09) : ne pas rejouer une action qui porte
    // déjà une preuve d'envoi (`payload->>'message_id'`, posée par la relève une
    // fois SalesBlink confirmé) — un envoi accepté par le transport mais dont la
    // réponse HTTP se serait perdue avant que l'action soit marquée
    // `failed`/`blocked` doublerait sinon le message. L'inscription est quand
    // même réactivée, avec l'échéance normale (rien n'est rejoué pour elle) ;
    // seul le journal le dit, et on sort avant le rejeu plus bas.
    if (ligneBloquee?.deja_envoyee) {
      const res = await tx.query<LigneInscriptionReprise>(
        `update enrollments /* jr:reprendre_inscription */
            set status = 'active', stop_reason = null, resume_at = null, ended_at = null, next_action_at = $3
          where id = $1 and organization_id = $2 and status in ('paused', 'paused_absence')
          returning contact_id, campaign_id`,
        [inscriptionId, ctx.organisationId, new Date(instantDeReprise).toISOString()],
      );
      const ligne = res.rows[0];
      if (!ligne) throw new ErreurIntrouvable('Inscription en pause');
      return { ligne, libelle: 'Inscription reprise sans rejouer un envoi déjà parti.' };
    }

    // Rejeu attendu (une action bloquée/en échec existe, sans preuve d'envoi) :
    // l'échéance de l'inscription reste `null`, volontairement — son départ réel
    // la posera lui-même (`poserEcheanceApresDepart`). Sinon (cas normal, aucune
    // action à rejouer) : l'échéance se pose ici, comme avant.
    const rejoueAttendu = ligneBloquee !== undefined;
    const res = await tx.query<LigneInscriptionReprise>(
      `update enrollments /* jr:reprendre_inscription */
          set status = 'active', stop_reason = null, resume_at = null, ended_at = null, next_action_at = $3
        where id = $1 and organization_id = $2 and status in ('paused', 'paused_absence')
        returning contact_id, campaign_id`,
      [inscriptionId, ctx.organisationId, rejoueAttendu ? null : new Date(instantDeReprise).toISOString()],
    );
    const ligne = res.rows[0];
    if (!ligne) throw new ErreurIntrouvable('Inscription en pause');

    if (etapeId) {
      // Rejeu de l'étape bloquée : `scheduled_for` porte le MÊME instant que
      // l'échéance aurait porté (`instantDeReprise`) — jamais `now()` pour une
      // absence (F10, la règle produit gagne : action bloquée ou non, rien ne
      // part le jour du retour) ; `now()` reste correct pour une pause
      // manuelle, c'est le redémarrage que l'opérateur vient de demander.
      // Toujours tentée (aucun cas particulier à coder) : sans ligne bloquée à
      // rejouer, elle ne matche simplement aucune ligne côté vraie base.
        // L'état de retour N'EST PAS toujours `scheduled` : une action bloquée alors que l'accord
        // d'un humain était exigé doit retourner dans la FILE, pas en partance. Le tick écrit
        // `requiresApproval` dans le payload au moment du blocage `post_a_relire`
        // (`apps/worker/src/handlers/sequence.ts`), et les trois chemins qui débloquent une action
        // lisent le même drapeau — celui-ci, la relance de `validerPost`, et le retour d'absence.
        // Pour tout autre motif il est absent du payload, donc rien ne change : c'est ce qui rend
        // cette lecture sûre.
      const rejeu = await tx.query(
        `update actions a /* jr:reprendre_action */
        -- Le drapeau dit ce qui était exigé AU MOMENT DU BLOCAGE : c'est un MINIMUM, pas la
        -- vérité du jour. Une politique passée à all depuis, ou un canal letter, exigent
        -- l'accord maintenant. On pose donc pending_approval dès que l'un des trois le dit :
        -- ça ne peut que durcir, jamais laisser partir davantage.
        -- (relecturePremiersEnvoisRequise n'est pas rejouée : elle compte les envois déjà
        -- partis, hors de portée d'une mise à jour en masse.)
            set status = ${sqlEtatApresDeblocage('a', 'camp')},
                scheduled_for = $3, error = null, block_reason = null, body_frozen_at = null
           from enrollments e
           join campaigns camp on camp.id = e.campaign_id
          where a.enrollment_id = e.id
            and a.idempotency_key = $1 and a.organization_id = $2 and a.status in ('blocked', 'failed')`,
        [actionIdempotencyKey(inscriptionId, etapeId), ctx.organisationId, new Date(instantDeReprise).toISOString()],
      );
      // Repli (#219) : le rejeu attendu ne touche aucune ligne (l'action a changé d'état, ou la suppression d'une
      // étape l'a retirée) : sans lui l'inscription resterait `active` avec `next_action_at` nul, et ne repartirait
      // jamais (le départ réel qui devait poser l'échéance n'aura pas lieu). Même instant que le rejeu aurait porté.
      if (rejoueAttendu && (rejeu.rowCount ?? 0) === 0) {
        await tx.query(
          `update enrollments /* jr:reprendre_repli_echeance */
              set next_action_at = $3
            where id = $1 and organization_id = $2 and status = 'active' and next_action_at is null`,
          [inscriptionId, ctx.organisationId, new Date(instantDeReprise).toISOString()],
        );
      }
      // LinkedIn : marque la ligne de file refusée comme REPRISE par un humain. Seule une ligne
      // marquée est réenfilée par le balayage du worker (`rejouerActionsLinkedInReprises`) ; rien
      // n'est effacé. `resultat_indetermine` n'est jamais marquée (voir le refus plus haut : « l'envoi
      // est peut-être parti »). Sans ligne de file (email), ne touche aucune ligne.
      await tx.query(
        `update linkedin_action_queue q /* jr:reprendre_marque_file */
            set reprise_le = now(), updated_at = now()
           from actions a
          where a.idempotency_key = $1 and a.organization_id = $2
            and q.action_id = a.id and q.organization_id = a.organization_id
            and q.status = 'failed' and q.error_code is distinct from 'resultat_indetermine'
            and q.reprise_le is null`,
        [actionIdempotencyKey(inscriptionId, etapeId), ctx.organisationId],
      );
    }

    return { ligne, libelle: undefined };
  });

  await ecrireEvenementReprise(ctx, ligne.contact_id, ligne.campaign_id, libelle);
}
