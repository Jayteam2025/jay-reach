import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';

vi.mock('./credentials.js', () => ({ resolveProviderCredentials: vi.fn() }));
vi.mock('./email-verification.js', () => ({
  PLAFOND_REOON_PAR_DEFAUT: 20,
  verifyDeliverability: vi.fn(),
}));

import { resolveProviderCredentials } from './credentials.js';
import { verifyDeliverability, type VerificationResult } from './email-verification.js';
import {
  balayerVerificationsEmail,
  CLE_VERROU_VERIFICATION_EMAILS,
  SQL_CONTACTS_A_VERIFIER,
  SQL_ECRIRE_VERDICT,
  VERIFICATIONS_PAR_PASSAGE,
} from './verification-emails.js';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';

interface Ligne { id: string; organization_id: string; adresse: string }
interface Requete { sql: string; params: unknown[]; connexion: 'pool' | 'client' }

const creds = vi.mocked(resolveProviderCredentials);
const verif = vi.mocked(verifyDeliverability);

function resultat(status: VerificationResult['status'], source: VerificationResult['source'] = 'reoon'): VerificationResult {
  return { status, confidence: 0.5, source };
}

/** Pool factice : enregistre les requêtes. Il ne prouve pas le SQL, seulement la logique d'appel. */
function montage(options: { lignes?: Ligne[]; verrou?: boolean; echecEcriture?: boolean; echecSelection?: boolean } = {}) {
  const requetes: Requete[] = [];
  let released = 0;
  let selections = 0;
  const lignes = options.lignes ?? [];
  const repondre = (connexion: Requete['connexion']) => async (sql: string, params: unknown[] = []) => {
    requetes.push({ sql, params, connexion });
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ ok: options.verrou ?? true }], rowCount: 1 };
    if (sql.includes('pg_advisory_unlock')) return { rows: [{}], rowCount: 1 };
    if (sql === SQL_CONTACTS_A_VERIFIER) {
      if (options.echecSelection) throw new Error('postgres://secret@hote/base');
      selections += 1;
      const orgsEcartees = params[1] as string[];
      const traites = params[2] as string[];
      const rows = lignes
        .filter((l) => !orgsEcartees.includes(l.organization_id) && !traites.includes(l.id))
        .slice(0, params[0] as number);
      return { rows, rowCount: rows.length };
    }
    if (sql === SQL_ECRIRE_VERDICT) {
      if (options.echecEcriture) throw new Error('boom');
      return { rows: [], rowCount: 1 };
    }
    throw new Error('SQL inattendu');
  };
  const pool = {
    query: repondre('pool'),
    connect: async () => ({ query: repondre('client'), release: () => { released += 1; } }),
  } as unknown as Pool;
  return {
    pool,
    requetes,
    ecritures: () => requetes.filter((r) => r.sql === SQL_ECRIRE_VERDICT),
    libere: () => released,
    selections: () => selections,
  };
}

const ligne = (n: number, org = ORG_A): Ligne => ({ id: `c-${org.slice(0, 2)}-${n}`, organization_id: org, adresse: `p${n}@exemple.fr` });

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  creds.mockResolvedValue({ api_key: 'cle-reoon' });
});

describe('balayerVerificationsEmail', () => {
  it('écrit le verdict non unknown, avec la garde sur id, adresse et statut', async () => {
    const m = montage({ lignes: [ligne(1)] });
    verif.mockResolvedValue(resultat('valid'));
    const bilan = await balayerVerificationsEmail(m.pool, 'k');
    expect(bilan.verifies).toBe(1);
    expect(bilan.ecrits).toEqual({ valid: 1 });
    expect(m.ecritures()[0]?.params).toEqual(['valid', 0.5, 'c-11-1', 'p1@exemple.fr']);
    expect(SQL_ECRIRE_VERDICT).toContain("email_status = 'unknown'");
    expect(SQL_ECRIRE_VERDICT).not.toContain('enriched_at');
  });

  it("n'écrit rien quand le verdict est unknown", async () => {
    const m = montage({ lignes: [ligne(1), ligne(2)] });
    verif.mockResolvedValue(resultat('unknown'));
    const bilan = await balayerVerificationsEmail(m.pool, 'k');
    expect(m.ecritures()).toHaveLength(0);
    expect(bilan.inconnus).toBe(2);
    expect(bilan.ecrits).toEqual({});
  });

  it("s'arrête pour l'organisation sur cap_reached mais continue pour les autres", async () => {
    const m = montage({ lignes: [ligne(1), ligne(2), ligne(3), ligne(1, ORG_B)] });
    verif.mockImplementation(async (_p, org) => (org === ORG_A ? resultat('unknown', 'cap_reached') : resultat('invalid')));
    const bilan = await balayerVerificationsEmail(m.pool, 'k');
    expect(verif.mock.calls.filter((c) => c[1] === ORG_A)).toHaveLength(1);
    expect(verif.mock.calls.filter((c) => c[1] === ORG_B)).toHaveLength(1);
    expect(bilan.ecrits).toEqual({ invalid: 1 });
    expect(bilan.sautes).toBeGreaterThanOrEqual(1);
  });

  it("saute une organisation sans clé : aucun appel, un seul avertissement", async () => {
    const m = montage({ lignes: [ligne(1), ligne(2), ligne(1, ORG_B)] });
    creds.mockImplementation(async (_p, org) => (org === ORG_A ? null : { api_key: 'k', daily_cap: '50' }));
    verif.mockResolvedValue(resultat('valid'));
    const bilan = await balayerVerificationsEmail(m.pool, 'k');
    expect(verif.mock.calls.every((c) => c[1] === ORG_B)).toBe(true);
    expect(verif.mock.calls[0]?.[4]).toBe(50);
    expect(creds.mock.calls.filter((c) => c[1] === ORG_A)).toHaveLength(1);
    expect(vi.mocked(console.warn).mock.calls.filter((c) => String(c[0]).includes(ORG_A))).toHaveLength(1);
    expect(bilan.sautes).toBeGreaterThanOrEqual(1);
  });

  it('ne dépasse pas la limite par passage', async () => {
    const lignes = Array.from({ length: VERIFICATIONS_PAR_PASSAGE + 10 }, (_, i) => ligne(i));
    const m = montage({ lignes });
    verif.mockResolvedValue(resultat('valid'));
    const bilan = await balayerVerificationsEmail(m.pool, 'k');
    expect(bilan.verifies).toBe(VERIFICATIONS_PAR_PASSAGE);
  });

  it('ne lève pas et relâche le verrou quand la sélection échoue, sans fuite dans le journal', async () => {
    const m = montage({ echecSelection: true });
    const bilan = await balayerVerificationsEmail(m.pool, 'k');
    expect(bilan.erreurs).toBe(1);
    expect(m.requetes.some((r) => r.sql.includes('pg_advisory_unlock') && r.connexion === 'client')).toBe(true);
    expect(m.libere()).toBe(1);
    const journal = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(journal).not.toContain('secret');
  });

  it("absorbe une exception de la vérification ou de l'écriture et continue", async () => {
    const m = montage({ lignes: [ligne(1), ligne(2)], echecEcriture: true });
    verif.mockResolvedValueOnce(resultat('valid')).mockRejectedValueOnce(new Error('p2@exemple.fr'));
    const bilan = await balayerVerificationsEmail(m.pool, 'k');
    expect(bilan.erreurs).toBe(2);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('exemple.fr');
    expect(m.libere()).toBe(1);
  });

  it('prend et relâche le verrou sur la même connexion', async () => {
    const m = montage({ lignes: [ligne(1)] });
    verif.mockResolvedValue(resultat('valid'));
    await balayerVerificationsEmail(m.pool, 'k');
    const verrous = m.requetes.filter((r) => r.sql.includes('advisory'));
    expect(verrous.map((r) => r.connexion)).toEqual(['client', 'client']);
    expect(verrous[0]?.params).toEqual([CLE_VERROU_VERIFICATION_EMAILS]);
    expect(m.libere()).toBe(1);
  });

  it('ne fait rien si un autre worker tient le verrou', async () => {
    const m = montage({ lignes: [ligne(1)], verrou: false });
    const bilan = await balayerVerificationsEmail(m.pool, 'k');
    expect(bilan.ignore).toBe('verrou_pris');
    expect(m.selections()).toBe(0);
    expect(verif).not.toHaveBeenCalled();
    expect(m.requetes.some((r) => r.sql.includes('pg_advisory_unlock'))).toBe(false);
    expect(m.libere()).toBe(1);
  });

  it("refuse un second passage simultané dans le même process, puis accepte le suivant", async () => {
    const m = montage({ lignes: [ligne(1)] });
    let debloquer: () => void = () => undefined;
    verif.mockImplementation(() => new Promise<VerificationResult>((ok) => { debloquer = () => ok(resultat('valid')); }));
    const premier = balayerVerificationsEmail(m.pool, 'k');
    await vi.waitFor(() => expect(verif).toHaveBeenCalled());
    const second = await balayerVerificationsEmail(m.pool, 'k');
    expect(second.ignore).toBe('deja_en_cours');
    debloquer();
    expect((await premier).ecrits).toEqual({ valid: 1 });
    verif.mockResolvedValue(resultat('valid'));
    expect((await balayerVerificationsEmail(montage().pool, 'k')).ignore).toBeNull();
  });

  it('ne lève pas si la connexion est impossible', async () => {
    const pool = { connect: async () => { throw new Error('refusée'); } } as unknown as Pool;
    const bilan = await balayerVerificationsEmail(pool, 'k');
    expect(bilan.ignore).toBe('connexion_impossible');
  });
});
