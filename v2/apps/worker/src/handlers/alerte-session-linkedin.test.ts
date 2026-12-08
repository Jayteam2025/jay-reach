import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { alerterSessionLinkedInBloquee, type DependancesAlerteSession } from './alerte-session-linkedin.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const T0 = new Date('2026-12-08T10:00:00Z');
const H = 3_600_000;

interface Etat {
  session: { status: string; blocked_reason: string | null; blocked_at: Date | null } | null;
  alertes: Date[];
  membres: { user_id: string; email: string; desactive: boolean }[];
  insertions: { user_id: string; sent_at: Date }[];
  credentials: Record<string, string> | null;
  boite: string | null;
}

function etatInitial(): Etat {
  return {
    session: { status: 'bloquee', blocked_reason: 'defi', blocked_at: T0 },
    alertes: [],
    membres: [
      { user_id: 'u1', email: 'a@exemple.fr', desactive: false },
      { user_id: 'u2', email: 'b@exemple.fr', desactive: false },
    ],
    insertions: [],
    credentials: { tenant_id: 't', client_id: 'c', client_secret: 's' },
    boite: 'boite@exemple.fr',
  };
}

function poolFactice(etat: Etat): Pool {
  const requete = async (sql: string, params: unknown[] = []) => {
    const s = sql.replace(/\s+/g, ' ');
    if (/^(begin|commit|rollback)/i.test(s) || s.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 0 };
    if (s.includes('from linkedin_server_sessions')) {
      const bloquee = etat.session && etat.session.status === 'bloquee' && etat.session.blocked_reason !== 'revoquee';
      return { rows: bloquee ? [{ organization_id: ORG, ...etat.session }] : [], rowCount: bloquee ? 1 : 0 };
    }
    if (s.includes('max(sent_at)')) {
      const max = etat.alertes.length ? new Date(Math.max(...etat.alertes.map((d) => d.getTime()))) : null;
      return { rows: [{ derniere: max }], rowCount: 1 };
    }
    if (s.includes('from memberships')) {
      const rows = etat.membres.filter((m) => !m.desactive).map((m) => ({ user_id: m.user_id, email: m.email }));
      return { rows, rowCount: rows.length };
    }
    if (s.includes('from senders')) return { rows: etat.boite ? [{ identity: etat.boite }] : [], rowCount: etat.boite ? 1 : 0 };
    if (s.includes('insert into notifications')) {
      const sentAt = params[2] as Date;
      for (const u of params[1] as string[]) etat.insertions.push({ user_id: u, sent_at: sentAt });
      etat.alertes.push(sentAt);
      return { rows: [], rowCount: (params[1] as string[]).length };
    }
    throw new Error(`SQL inattendu : ${s}`);
  };
  return { query: requete, connect: async () => ({ query: requete, release: () => undefined }) } as unknown as Pool;
}

function montage(etat: Etat, maintenant: { t: Date }) {
  const envoyer = vi.fn(async () => undefined);
  const avertir = vi.fn();
  const deps: DependancesAlerteSession = {
    pool: poolFactice(etat),
    envoyer,
    maintenant: () => maintenant.t,
    resoudreCredentials: async () => etat.credentials,
    avertir,
  };
  return { deps, envoyer, avertir };
}

describe('alerterSessionLinkedInBloquee', () => {
  it("envoie un courriel à la première détection et écrit la mémoire d'envoi", async () => {
    const etat = etatInitial();
    const h = { t: new Date(T0.getTime() + 30_000) };
    const { deps, envoyer } = montage(etat, h);
    await alerterSessionLinkedInBloquee(deps);
    expect(envoyer).toHaveBeenCalledTimes(1);
    const args = envoyer.mock.calls[0] as unknown as [unknown, string, string[], string, string];
    expect(args[1]).toBe('boite@exemple.fr');
    expect(args[2]).toEqual(['a@exemple.fr', 'b@exemple.fr']);
    expect(args[3]).toBe('Jay Reach : la connexion LinkedIn est coupée');
    expect(args[4]).toContain('Réglages &gt; LinkedIn &gt; Reconnecter');
    expect(args[4]).toContain('vérification');
    expect(args[4]).not.toMatch(/rappel/i);
    expect(etat.insertions.map((i) => i.user_id)).toEqual(['u1', 'u2']);
  });

  it('un second passage immédiat ne renvoie rien, deux heures plus tard un rappel part', async () => {
    const etat = etatInitial();
    const h = { t: new Date(T0.getTime() + 30_000) };
    const { deps, envoyer } = montage(etat, h);
    await alerterSessionLinkedInBloquee(deps);
    h.t = new Date(h.t.getTime() + 60_000);
    await alerterSessionLinkedInBloquee(deps);
    expect(envoyer).toHaveBeenCalledTimes(1);
    h.t = new Date(T0.getTime() + 30_000 + 2 * H + 1000);
    await alerterSessionLinkedInBloquee(deps);
    expect(envoyer).toHaveBeenCalledTimes(2);
    expect((envoyer.mock.calls[1] as unknown as string[])[4]).toMatch(/rappel, coupée depuis 2 h/i);
  });

  it("une alerte antérieure au blocage actuel ne compte pas", async () => {
    const etat = etatInitial();
    etat.alertes = [new Date(T0.getTime() - 10 * 60_000)];
    const { deps, envoyer } = montage(etat, { t: new Date(T0.getTime() + 30_000) });
    await alerterSessionLinkedInBloquee(deps);
    expect(envoyer).toHaveBeenCalledTimes(1);
  });

  it('session active ou révoquée : rien', async () => {
    for (const session of [
      { status: 'active', blocked_reason: null, blocked_at: null },
      { status: 'bloquee', blocked_reason: 'revoquee', blocked_at: T0 },
    ]) {
      const etat = etatInitial();
      etat.session = session;
      const { deps, envoyer } = montage(etat, { t: new Date(T0.getTime() + 30_000) });
      await alerterSessionLinkedInBloquee(deps);
      expect(envoyer).not.toHaveBeenCalled();
      expect(etat.insertions).toHaveLength(0);
    }
  });

  it("échec d'envoi : rien d'écrit, retenté au passage suivant", async () => {
    const etat = etatInitial();
    const { deps, envoyer } = montage(etat, { t: new Date(T0.getTime() + 30_000) });
    envoyer.mockRejectedValueOnce(new Error('graph_http'));
    await expect(alerterSessionLinkedInBloquee(deps)).resolves.toBeUndefined();
    expect(etat.insertions).toHaveLength(0);
    await alerterSessionLinkedInBloquee(deps);
    expect(envoyer).toHaveBeenCalledTimes(2);
    expect(etat.insertions).toHaveLength(2);
  });

  it("un membre qui a désactivé l'événement est exclu (la requête filtre)", async () => {
    const etat = etatInitial();
    etat.membres[1]!.desactive = true;
    const { deps, envoyer } = montage(etat, { t: new Date(T0.getTime() + 30_000) });
    await alerterSessionLinkedInBloquee(deps);
    expect((envoyer.mock.calls[0] as unknown as string[][])[2]).toEqual(['a@exemple.fr']);
  });

  it('sans credentials Graph, sans boîte ou sans destinataire : avertissement, rien écrit, pas d exception', async () => {
    for (const mod of [
      (e: Etat) => { e.credentials = null; },
      (e: Etat) => { e.boite = null; },
      (e: Etat) => { e.membres = []; },
    ]) {
      const etat = etatInitial();
      mod(etat);
      const { deps, envoyer, avertir } = montage(etat, { t: new Date(T0.getTime() + 30_000) });
      await expect(alerterSessionLinkedInBloquee(deps)).resolves.toBeUndefined();
      expect(envoyer).not.toHaveBeenCalled();
      expect(avertir).toHaveBeenCalledTimes(1);
      expect(etat.insertions).toHaveLength(0);
    }
  });
});
