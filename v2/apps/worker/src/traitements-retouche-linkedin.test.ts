import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Pool } from 'pg';
import type PgBoss from 'pg-boss';

// Le rendu et le chargement de l'inscription sont isolés : seul le choix du corps mis en file est testé.
const rendre = vi.fn();
vi.mock('./handlers/message-values.js', async (importOriginal) => {
  const reel = await importOriginal<Record<string, unknown>>();
  return {
    ...reel,
    chargerLigneInscription: vi.fn(async () => ({})),
    loadSnippets: vi.fn(async () => new Map()),
    rendreCorpsDeLEtape: (...args: unknown[]) => rendre(...args),
  };
});

import { rejouerActionsLinkedInEnAttente, rejouerActionsLinkedInReprises } from './traitements.js';

type Lot = { data: { linkedin: { messageBody: unknown } } }[];
const ORG = 'org-1';
const ACTION = 'action-1';

const CORPS_A_TROU = {
  templateId: 'gabarit-1',
  texte: 'Bonjour , ravi de vous lire',
  variablesManquantes: ['prenom'],
  langueManquante: false,
};

function pool(rows: unknown[]): { pool: Pool; sql: string[]; params: unknown[][] } {
  const sql: string[] = [];
  const params: unknown[][] = [];
  const query = vi.fn(async (s: string, p?: unknown[]) => {
    sql.push(s);
    params.push(p ?? []);
    if (s.includes('jr:linkedin_rejeu_attente */') || s.includes('jr:linkedin_rejeu_reprises */')) {
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 };
  });
  return { pool: { query } as unknown as Pool, sql, params };
}

const attente = (o: Record<string, unknown> = {}): Record<string, unknown> => ({
  action_id: ACTION,
  organization_id: ORG,
  enrollment_id: 'enr-1',
  template_parent_id: 'parent-1',
  channel: 'linkedin_message',
  contact_id: 'c-1',
  signal_id: null,
  campaign_id: 'camp-1',
  linkedin_url: 'https://www.linkedin.com/in/jeanne',
  body_override: null,
  ...o,
});

const reprise = (o: Record<string, unknown> = {}): Record<string, unknown> => ({
  action_id: ACTION,
  queue_id: 'q-1',
  enrollment_id: 'enr-1',
  template_parent_id: 'parent-1',
  organization_id: ORG,
  kind: 'message',
  contact_id: 'c-1',
  signal_id: null,
  campaign_id: 'camp-1',
  signal_inscription: null,
  linkedin_url: 'https://www.linkedin.com/in/jeanne',
  body_override: null,
  ...o,
});

beforeEach(() => {
  rendre.mockReset();
  rendre.mockResolvedValue(CORPS_A_TROU);
});

describe('rejeu des envois en attente : un corps à trou ne part jamais', () => {
  it('retouche présente + variable manquante : pas de blocage, enfilé avec un corps nul', async () => {
    const p = pool([attente({ body_override: 'Texte final de l\'opérateur' })]);
    const insert = vi.fn(async (_lot: Lot) => undefined);
    await rejouerActionsLinkedInEnAttente({ pool: p.pool, boss: { insert } as unknown as PgBoss });
    expect(p.sql.some((s) => s.includes(`status = 'blocked'`))).toBe(false);
    const job = insert.mock.calls[0]![0][0]!;
    expect(job.data.linkedin.messageBody).toBeNull();
  });

  it('retouche nulle + variable manquante : blocage missing_variable, rien enfilé', async () => {
    const p = pool([attente()]);
    const insert = vi.fn(async (_lot: Lot) => undefined);
    await rejouerActionsLinkedInEnAttente({ pool: p.pool, boss: { insert } as unknown as PgBoss });
    const i = p.sql.findIndex((s) => s.includes(`status = 'blocked'`));
    expect(i).toBeGreaterThanOrEqual(0);
    expect(p.params[i]![1]).toBe('missing_variable');
    expect(insert).not.toHaveBeenCalled();
  });

  it('retouche présente + corps complet : le corps rendu est enfilé (non-régression)', async () => {
    rendre.mockResolvedValue({ ...CORPS_A_TROU, texte: 'Bonjour Jeanne', variablesManquantes: [] });
    const p = pool([attente({ body_override: 'Texte final' })]);
    const insert = vi.fn(async (_lot: Lot) => undefined);
    await rejouerActionsLinkedInEnAttente({ pool: p.pool, boss: { insert } as unknown as PgBoss });
    const job = insert.mock.calls[0]![0][0]!;
    expect(job.data.linkedin.messageBody).toBe('Bonjour Jeanne');
  });

  it('invitation sans gabarit : inchangée, corps nul', async () => {
    const p = pool([attente({ template_parent_id: null, channel: 'linkedin_invite' })]);
    const insert = vi.fn(async (_lot: Lot) => undefined);
    await rejouerActionsLinkedInEnAttente({ pool: p.pool, boss: { insert } as unknown as PgBoss });
    expect(rendre).not.toHaveBeenCalled();
    const job = insert.mock.calls[0]![0][0]!;
    expect(job.data.linkedin.messageBody).toBeNull();
  });
});

describe('rejeu des reprises : un corps à trou ne part jamais', () => {
  const insertionFile = (p: ReturnType<typeof pool>): unknown[] | undefined => {
    const i = p.sql.findIndex((s) => s.includes('insert into linkedin_action_queue'));
    return i >= 0 ? p.params[i] : undefined;
  };

  function poolReprise(rows: unknown[]): ReturnType<typeof pool> {
    const sql: string[] = [];
    const params: unknown[][] = [];
    const query = vi.fn(async (s: string, ps?: unknown[]) => {
      sql.push(s);
      params.push(ps ?? []);
      if (s.includes('jr:linkedin_rejeu_reprises */')) return { rows, rowCount: rows.length };
      if (s.includes('insert into linkedin_action_queue')) return { rows: [{ id: 'nouvelle-ligne' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    return { pool: { query } as unknown as Pool, sql, params };
  }

  it('retouche présente + variable manquante : pas de blocage, file avec corps nul, payload épargné', async () => {
    const p = poolReprise([reprise({ body_override: 'Texte final' })]);
    await rejouerActionsLinkedInReprises({ pool: p.pool });
    expect(p.sql.some((s) => s.includes(`status = 'blocked'`))).toBe(false);
    const ins = insertionFile(p);
    expect(ins).toBeDefined();
    expect(ins![5]).toBeNull(); // message_body
    const i = p.sql.findIndex((s) => s.includes('jr:linkedin_rejeu_corps'));
    expect(p.params[i]![1]).toBeNull(); // le corps à trou n'est pas écrit dans le payload
  });

  it('la sélection accepte une inscription terminée (dernière étape relancée, #197)', async () => {
    const p = poolReprise([]);
    await rejouerActionsLinkedInReprises({ pool: p.pool });
    const sel = p.sql.find((s) => s.includes('jr:linkedin_rejeu_reprises */')) ?? '';
    expect(sel).toMatch(/e\.status in \('active', 'completed'\)/);
  });

  it('retouche nulle + variable manquante : blocage missing_variable, rien enfilé', async () => {
    const p = poolReprise([reprise()]);
    await rejouerActionsLinkedInReprises({ pool: p.pool });
    const i = p.sql.findIndex((s) => s.includes(`status = 'blocked'`));
    expect(p.params[i]![1]).toBe('missing_variable');
    expect(insertionFile(p)).toBeUndefined();
  });

  it('retouche présente + corps complet : le corps rendu est enfilé', async () => {
    rendre.mockResolvedValue({ ...CORPS_A_TROU, texte: 'Bonjour Jeanne', variablesManquantes: [] });
    const p = poolReprise([reprise({ body_override: 'Texte final' })]);
    await rejouerActionsLinkedInReprises({ pool: p.pool });
    expect(insertionFile(p)![5]).toBe('Bonjour Jeanne');
  });
});
