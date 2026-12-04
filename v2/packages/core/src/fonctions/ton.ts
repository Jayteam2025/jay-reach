/**
 * Écran « Ton des messages » : les exemples de ton (ceux de l'opérateur et ceux appris des accroches
 * qui ont obtenu une réponse), les règles de style, et la mesure par famille et par angle.
 * Lecture : `viewer`. Écriture : `admin` (même politique que la table `ton_exemples`).
 */
import { z } from 'zod';
import type { Contexte } from './contexte.js';
import { ErreurIntrouvable, exiger, valider } from './contexte.js';
import type { CompteAngle } from '../accroche/apprentissage.js';
import type { Angle } from '../accroche/types.js';
import { lireComptesAngles } from './accroches.js';
import { CLE_TON_REGLES } from './plafonds.js';

/** Même borne que la colonne `ton_exemples.body`. */
export const EXEMPLE_MAX = 1000;

export interface ExempleTon {
  id: string;
  body: string;
  origin: 'operator' | 'learned';
  active: boolean;
  createdAt: string;
  /** L'angle de l'accroche d'où vient un exemple appris ; `null` pour un exemple de l'opérateur (ou si l'accroche a disparu). */
  angle: Angle | null;
}

export interface TonLu {
  exemples: ExempleTon[];
  regles: string;
  comptes: CompteAngle[];
}

const schemaCorps = z.object({ body: z.string().trim().min(1).max(EXEMPLE_MAX) }).strict();
const schemaId = z.string().uuid();
const schemaActive = z.boolean();

interface LigneExemple {
  id: string;
  body: string;
  origin: 'operator' | 'learned';
  active: boolean;
  created_at: string;
  angle?: Angle | null;
}

const versExemple = (r: LigneExemple): ExempleTon => ({
  id: r.id,
  body: r.body,
  origin: r.origin,
  active: r.active,
  createdAt: r.created_at,
  angle: r.angle ?? null,
});

/** Ce que l'écran affiche : tous les exemples (actifs ou non), les règles, et les comptes mesurés. Rien d'autre. */
export async function lireTon(ctx: Contexte): Promise<TonLu> {
  exiger(ctx, 'viewer');
  const [exemples, regles, comptes] = await Promise.all([
    ctx.ex.query<LigneExemple>(
      `select e.id, e.body, e.origin, e.active, e.created_at, a.angle
         from ton_exemples e
         left join accroches a on a.id = e.accroche_id and a.organization_id = e.organization_id
        where e.organization_id = $1
        order by e.created_at asc, e.id asc`,
      [ctx.organisationId],
    ),
    ctx.ex.query<{ value: unknown }>(
      `select value from organization_settings where organization_id = $1 and key = $2`,
      [ctx.organisationId, CLE_TON_REGLES],
    ),
    lireComptesAngles(ctx.ex, ctx.organisationId),
  ]);
  const brut = regles.rows[0]?.value;
  return { exemples: exemples.rows.map(versExemple), regles: typeof brut === 'string' ? brut : '', comptes };
}

/** Ajoute un exemple de l'opérateur (actif d'emblée). */
export async function ajouterExemple(ctx: Contexte, entree: unknown): Promise<ExempleTon> {
  exiger(ctx, 'admin');
  const { body } = valider(schemaCorps, entree);
  const res = await ctx.ex.query<LigneExemple>(
    `insert into ton_exemples (organization_id, body, origin) values ($1, $2, 'operator')
     returning id, body, origin, active, created_at`,
    [ctx.organisationId, body],
  );
  return versExemple(res.rows[0]!);
}

/** Réécrit le texte d'un exemple de l'opérateur : un exemple appris se désactive seulement, il ne se réécrit pas. */
export async function modifierExemple(ctx: Contexte, id: unknown, entree: unknown): Promise<ExempleTon> {
  exiger(ctx, 'admin');
  const idValide = valider(schemaId, id);
  const { body } = valider(schemaCorps, entree);
  const res = await ctx.ex.query<LigneExemple>(
    `update ton_exemples set body = $3, updated_at = now()
      where id = $2 and organization_id = $1 and origin = 'operator'
      returning id, body, origin, active, created_at`,
    [ctx.organisationId, idValide, body],
  );
  const ligne = res.rows[0];
  if (!ligne) throw new ErreurIntrouvable('Exemple');
  return versExemple(ligne);
}

/** Active ou désactive un exemple : un exemple inactif n'entre plus dans la consigne. */
export async function basculerExemple(ctx: Contexte, id: unknown, active: unknown): Promise<ExempleTon> {
  exiger(ctx, 'admin');
  const idValide = valider(schemaId, id);
  const etat = valider(schemaActive, active);
  const res = await ctx.ex.query<LigneExemple>(
    `update ton_exemples set active = $3, updated_at = now()
      where id = $2 and organization_id = $1
      returning id, body, origin, active, created_at`,
    [ctx.organisationId, idValide, etat],
  );
  const ligne = res.rows[0];
  if (!ligne) throw new ErreurIntrouvable('Exemple');
  return versExemple(ligne);
}
