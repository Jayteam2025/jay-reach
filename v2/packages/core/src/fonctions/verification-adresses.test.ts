import { describe, expect, it, vi } from 'vitest';
import { ForbiddenError } from '../roles.js';
import type { Executeur } from '../executeur.js';
import type { Contexte } from './contexte.js';
import {
  CLE_VERIFICATION_ADRESSES,
  delaiVerificationJours,
  ecrireVerificationAdresses,
  lireVerificationAdresses,
  resoudreVerificationAdresses,
} from './verification-adresses.js';

const MESSAGE = 'Ajoutez une clé Reoon pour faire vérifier les adresses, ou décochez la vérification.';

interface Etat {
  reglage?: unknown;
  cle?: { daily_cap: string | null; status?: string };
}

/** Exécuteur factice qui répond selon le tag `jr:` de la requête ; les écritures sont conservées dans `appels`. */
function faux(etat: Etat, role: Contexte['role'] = 'operator') {
  const appels: Array<[string, unknown[] | undefined]> = [];
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    appels.push([sql, values]);
    if (sql.includes('jr:verif_adresses_reglage')) {
      const rows = 'reglage' in etat ? [{ value: etat.reglage }] : [];
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('jr:verif_adresses_cle')) {
      // Le faux applique le filtre de statut de la requête : une ligne `unconfigured` n'est pas une clé.
      const filtre = /status\s*=\s*'configured'/.test(sql);
      const visible = etat.cle && (!filtre || (etat.cle.status ?? 'configured') === 'configured');
      const rows = visible ? [{ daily_cap: etat.cle!.daily_cap }] : [];
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 };
  }) as unknown as Executeur['query'];
  const ctx: Contexte = { ex: { query }, organisationId: 'org-1', utilisateurId: 'user-1', role };
  return { ctx, appels };
}

const CLE = { daily_cap: null };

describe('resoudreVerificationAdresses', () => {
  it('sans demande ni réglage : false', async () => {
    const { ctx } = faux({ cle: CLE });
    await expect(resoudreVerificationAdresses(ctx.ex, 'org-1', undefined)).resolves.toBe(false);
  });

  it('sans demande, réglage actif et clé : true', async () => {
    const { ctx } = faux({ reglage: true, cle: CLE });
    await expect(resoudreVerificationAdresses(ctx.ex, 'org-1', undefined)).resolves.toBe(true);
  });

  it('une valeur stockée en chaîne « true » compte comme vraie', async () => {
    const { ctx } = faux({ reglage: 'true', cle: CLE });
    await expect(resoudreVerificationAdresses(ctx.ex, 'org-1', undefined)).resolves.toBe(true);
  });

  it('une valeur stockée qui n\'est pas « vrai » vaut false', async () => {
    const { ctx } = faux({ reglage: 'oui', cle: CLE });
    await expect(resoudreVerificationAdresses(ctx.ex, 'org-1', undefined)).resolves.toBe(false);
  });

  it('demande false l\'emporte sur le réglage actif', async () => {
    const { ctx } = faux({ reglage: true, cle: CLE });
    await expect(resoudreVerificationAdresses(ctx.ex, 'org-1', false)).resolves.toBe(false);
  });

  it('demande true sans réglage, avec clé : true', async () => {
    const { ctx } = faux({ cle: CLE });
    await expect(resoudreVerificationAdresses(ctx.ex, 'org-1', true)).resolves.toBe(true);
  });

  it('demande true sans clé Reoon : refus avec le message exact', async () => {
    const { ctx } = faux({});
    await expect(resoudreVerificationAdresses(ctx.ex, 'org-1', true)).rejects.toMatchObject({
      name: 'ErreurEntree',
      details: { formErrors: [MESSAGE] },
    });
  });

  it('réglage actif dont la clé Reoon a été supprimée : refus, pas d\'adresses unknown à vie', async () => {
    const { ctx } = faux({ reglage: true });
    await expect(resoudreVerificationAdresses(ctx.ex, 'org-1', undefined)).rejects.toMatchObject({
      details: { formErrors: [MESSAGE] },
    });
  });

  it('demande false sans clé : accepté (rien à vérifier)', async () => {
    const { ctx } = faux({ reglage: true });
    await expect(resoudreVerificationAdresses(ctx.ex, 'org-1', false)).resolves.toBe(false);
  });
});

describe('ligne Reoon présente mais unconfigured (config seule, sans clé)', () => {
  const SANS_CLE = { daily_cap: '100', status: 'unconfigured' };

  it('resoudre avec demande true : refus', async () => {
    const { ctx } = faux({ cle: SANS_CLE });
    await expect(resoudreVerificationAdresses(ctx.ex, 'org-1', true)).rejects.toMatchObject({
      details: { formErrors: [MESSAGE] },
    });
  });

  it('lire : cleReoon false et plafond par défaut', async () => {
    const { ctx } = faux({ cle: SANS_CLE }, 'viewer');
    await expect(lireVerificationAdresses(ctx)).resolves.toMatchObject({ cleReoon: false, plafondJour: 20 });
  });

  it('ecrire active : refus', async () => {
    const { ctx } = faux({ cle: SANS_CLE });
    await expect(ecrireVerificationAdresses(ctx, { active: true })).rejects.toMatchObject({ name: 'ErreurEntree' });
  });
});

describe('ecrireVerificationAdresses', () => {
  it('refuse un viewer', async () => {
    const { ctx, appels } = faux({ cle: CLE }, 'viewer');
    await expect(ecrireVerificationAdresses(ctx, { active: true })).rejects.toThrow(ForbiddenError);
    expect(appels).toHaveLength(0);
  });

  it('operator + active + clé : un upsert sur la clé du réglage', async () => {
    const { ctx, appels } = faux({ cle: CLE });
    await ecrireVerificationAdresses(ctx, { active: true });
    const upserts = appels.filter(([sql]) => /insert into organization_settings/i.test(sql));
    expect(upserts).toHaveLength(1);
    expect(upserts[0]![1]).toEqual(['org-1', CLE_VERIFICATION_ADRESSES, 'true', 'user-1']);
    expect(CLE_VERIFICATION_ADRESSES).toBe('verification_adresses_saisies');
  });

  it('active sans clé Reoon : refus, rien écrit', async () => {
    const { ctx, appels } = faux({});
    await expect(ecrireVerificationAdresses(ctx, { active: true })).rejects.toMatchObject({
      details: { formErrors: [MESSAGE] },
    });
    expect(appels.some(([sql]) => /insert into/i.test(sql))).toBe(false);
  });

  it('désactiver sans clé est accepté', async () => {
    const { ctx, appels } = faux({});
    await ecrireVerificationAdresses(ctx, { active: false });
    const up = appels.find(([sql]) => /insert into organization_settings/i.test(sql));
    expect(up![1]![2]).toBe('false');
  });

  it('entrée invalide : ErreurEntree', async () => {
    const { ctx } = faux({ cle: CLE });
    await expect(ecrireVerificationAdresses(ctx, { active: 'oui' })).rejects.toMatchObject({
      name: 'ErreurEntree',
    });
  });
});

describe('lireVerificationAdresses', () => {
  it('refuse sans rôle', async () => {
    const { ctx } = faux({}, null);
    await expect(lireVerificationAdresses(ctx)).rejects.toThrow(ForbiddenError);
  });

  it('défaut : inactif, sans clé, plafond 20', async () => {
    const { ctx } = faux({}, 'viewer');
    await expect(lireVerificationAdresses(ctx)).resolves.toEqual({ active: false, cleReoon: false, plafondJour: 20 });
  });

  it('plafond relevé par la config du provider', async () => {
    const { ctx } = faux({ reglage: true, cle: { daily_cap: '500' } }, 'viewer');
    await expect(lireVerificationAdresses(ctx)).resolves.toEqual({ active: true, cleReoon: true, plafondJour: 500 });
  });

  it('plafond invalide ou nul : repli sur 20', async () => {
    for (const daily_cap of ['abc', '0', '-5', null]) {
      const { ctx } = faux({ cle: { daily_cap } }, 'viewer');
      expect((await lireVerificationAdresses(ctx)).plafondJour).toBe(20);
    }
  });
});

describe('delaiVerificationJours', () => {
  it('null quand tout passe dans la journée', () => {
    expect(delaiVerificationJours(20, 20)).toBeNull();
  });
  it('arrondit au jour supérieur', () => {
    expect(delaiVerificationJours(1000, 20)).toBe(50);
    expect(delaiVerificationJours(21, 20)).toBe(2);
  });
});
